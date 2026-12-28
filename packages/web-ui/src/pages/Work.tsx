import { useState, useEffect, useCallback, useMemo, useRef, memo, type DragEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { api, wsClient, ApiError, invalidateApiCache, type ProjectInfo, type TaskInfo, type AgentInfo, type TaskLogEntry, type TaskComment, type RequirementComment, type RequirementInfo, type HumanUserInfo, type RoundSummary, type AuthUser, type ActivityRecord, type StatusTransitionInfo, type WorkflowInfo, type WorkflowRunInfo, type WorkflowTemplateInfo, type MilestoneInfo } from '../api.ts';
import { L1_PANEL } from '../lib/l1Panel.ts';
import { resolveActorName } from '../lib/actorName.ts';
import { isTerminal as isTerminalStatus, TERMINAL_REQUIREMENT_STATUSES } from '../lib/taskStatus.ts';
import { BLOCKED_TONE, taskStatusLabel, taskStatusChip } from '../lib/stateVocabulary.ts';
import { deriveReviewSessions, activeReviewSession, hasLiveReview, type ReviewSession } from '../lib/taskReview.ts';
import { TONE, taskTone, requirementTone } from '../lib/tone.ts';
import { ConfirmModal } from '../components/ConfirmModal.tsx';
import { buildActivityTimeline } from '../lib/activityTimeline.ts';
import { matchReviewActivities, isWithinReviewWindow } from '../lib/reviewActivities.ts';
import { roundIconKind } from '../lib/roundIcon.ts';
import { taskIsLive, type WorkUnitLivenessRow } from '../lib/workUnitLiveness.ts';
import { SendToChatButton, SendToChatModal as SharedSendToChatModal, resolveDefaultChatTarget, shortForChip } from '../components/SendToChat.tsx';
import { PageLoading } from '../components/AsyncState.tsx';
import { MilestonePanel } from '../components/MilestonePanel.tsx';
import { MILESTONE_ALL, MILESTONE_NONE, resolveMilestoneScope, requirementInScope, taskInScope } from '../lib/milestoneScope.ts';
import { resolveDetailSlots, type RightDetailMode } from '../lib/workDetailLayout.ts';
import { TaskScheduleFields } from '../components/TaskScheduleFields.tsx';
import {
  type ScheduleDraft,
  defaultScheduleDraft,
  draftToScheduleConfig,
  draftFromScheduleConfig,
} from '../lib/taskSchedule.ts';
import { ThinkingDots, StreamingText, filterCompletedStarts, streamEntryToExecEntry, FullExecutionLog, CompactExecutionCard, type ExecEntry, type ExecutionStreamEntryUI } from '../components/ExecutionTimeline.tsx';
import { formatCompactTokens } from '../components/SessionCacheBadge.tsx';
import { formatSessionDuration, formatTokensPerSecond, formatExactTokens } from '../components/SessionUsageFooter.tsx';
import { ProcessTimeline } from './ChatComponents.tsx';
import { taskLogToStreamEntry, activityLogToStreamEntry, type AgentActivityLogEntry } from '../api.ts';
import { MarkdownMessage } from '../components/MarkdownMessage.tsx';
import { ContentRenderer } from '../components/ContentRenderer.tsx';
import { OfficePreviewer } from '../components/OfficePreviewer.tsx';
import { Avatar } from '../components/Avatar.tsx';
import { Icon, type IconName } from '../components/Icon.tsx';
import { TaskDAG } from '../components/TaskDAG.tsx';
import { NewProjectModal } from '../components/NewProjectModal.tsx';
import { CommentInput, type PendingImage } from '../components/CommentInput.tsx';
import { ThreadStageBadge, EvidenceFold } from '../components/ThreadStage.tsx';
import { commentsBeforeFirstRound as beforeFirstRound, commentsForRound } from '../lib/roundAttribution.ts';
import { swrRead, swrWrite, swrInvalidate } from '../lib/detailCache.ts';
import { mergeBoardPreservingIdentity, preserveListIdentity } from '../lib/boardMerge.ts';
import { applyTaskBoardDelta, decideDeltaAction, DEFAULT_BOARD_ORG_ID, type TaskBoardRev, type TaskBoardDeltaPayload } from '../lib/boardDelta.ts';
import { normalizeTask } from '../lib/entityShapes.ts';
import { ProjectSidebar } from '../components/ProjectSidebar.tsx';
import { ProjectKnowledgePanel } from '../components/ProjectKnowledgePanel.tsx';
import { navBus } from '../navBus.ts';
import { PAGE, resolvePageId, hashPath, parseWorkHash, buildWorkTaskHash, buildWorkReqHash } from '../routes.ts';
import { registerRingSubSource, onRingSubRequest } from '../lib/navRing.ts';
import { useIsMobile } from '../hooks/useIsMobile.ts';
import { usePageActive } from '../hooks/usePageActive.ts';
import { useResizablePanel } from '../hooks/useResizablePanel.ts';
import { useSwipeTabs } from '../hooks/useSwipeTabs.ts';
import { MobileMenuButton } from '../components/MobileMenuButton.tsx';
import { useLayout } from '../contexts/LayoutContext.tsx';
import { isEditableTarget } from '../lib/keyboard-shortcuts.ts';
import { setMobileNavDepth } from '../lib/mobileNavDepth.ts';
import { ROW_GRID_CLS, ROW_GRID_2COL_CLS, ROW_LABEL_CLS, ROW_INPUT_CLS, ROW_ADD_BTN_CLS } from '../lib/dialogStyles.ts';
import { filterBoardTasks } from '../lib/boardFilters.ts';
import { agentsFromIds } from '../lib/commentThinking.ts';
import { blockedReasonOf, type BlockedReasonValue } from '../lib/blockedReason.ts';
import { isGroupPrimaryStatus, blockedChipFor } from '../lib/backlogRow.ts';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { WorkflowCard } from '../components/WorkflowCard.tsx';
import { WorkflowRunDrawer } from '../components/WorkflowRunDrawer.tsx';
import { WorkflowManageModal, type WorkflowManageMode } from '../components/WorkflowManageModal.tsx';
import {
  isRunActive,
  readExpandedWorkflows,
  writeExpandedWorkflows,
  prepareDuplicateYaml,
  type WorkflowTaskLike,
} from '../lib/workflow-view.ts';

/**
 * The workflow view's own team filter.
 *
 * It used to be derived from the selected project (`selectedProjectTeamId`),
 * which is *task board* context. Any deep-link to a task — including the one the
 * run drawer itself performs — changed the project, and the workflow list
 * silently emptied out ("暂无工作流模板") because that project's team happened to
 * have no templates. The panel owns its filter now, and remembers it.
 */
const WORKFLOWS_TEAM_KEY = 'markus_workflows_team';
const WORKFLOWS_TEAM_ALL = '__all__';
const BOARD_TYPE_ORDER = ['backlog', 'kanban', 'dag', 'workflows'] as const;
type BoardType = typeof BOARD_TYPE_ORDER[number];
type NavFocus = 'projects' | 'items';

/**
 * Convert a live `agent:activity_log` WS payload into the generic execution
 * stream-entry shape used by CompactExecutionCard / FullExecutionLog. The
 * backend already broadcasts the full stream (text, thinking, tool_start,
 * tool_end with args/results/durations, errors, status) — the same shape the
 * historical "view log" path consumes — so the live comment view can reuse the
 * exact same renderer as Team Chat instead of a bespoke tool-only indicator.
 */
function wsPayloadToStreamEntry(p: Record<string, unknown>): ExecutionStreamEntryUI | null {
  const agentId = p['agentId'] as string;
  const activityId = p['activityId'] as string;
  if (!agentId || !activityId) return null;
  // Structurally identical to ExecutionStreamEntryUI (same fields). The
  // renderers key off `createdAt`, so no extra `ts` field is needed.
  return activityLogToStreamEntry({
    seq: p['seq'] as number,
    type: p['type'] as AgentActivityLogEntry['type'],
    content: (p['content'] as string) ?? '',
    metadata: p['metadata'] as Record<string, unknown> | undefined,
    createdAt: (p['createdAt'] as string) ?? new Date().toISOString(),
  }, activityId, agentId);
}

/** Append a live stream entry to the per-agent map, de-duped by stable id. */
function appendLiveEntry(
  prev: Map<string, ExecutionStreamEntryUI[]>,
  agentId: string,
  entry: ExecutionStreamEntryUI,
): Map<string, ExecutionStreamEntryUI[]> {
  const list = prev.get(agentId) ?? [];
  if (list.some(e => e.id === entry.id)) return prev;
  const next = new Map(prev);
  next.set(agentId, [...list, entry]);
  return next;
}

/**
 * Collapsed-by-default live streaming card for an agent's in-progress reply in
 * a task/requirement comment thread. Mirrors the Team Chat agent streaming
 * experience: a one-line compact summary that expands into the full execution
 * timeline (thinking, tool arguments/results, durations). Replaces the old
 * bespoke ActivityIndicator, which could only show tool names.
 */
function LiveExecutionStream({ entries }: { entries: ExecutionStreamEntryUI[] }) {
  const [viewMode, setViewMode] = useState<'compact' | 'full'>('compact');
  if (entries.length === 0) return null;
  // stopPropagation so expanding/collapsing the card doesn't trigger the parent
  // row's navigate-to-Team click handler.
  return (
    <div onClick={e => e.stopPropagation()}>
      {viewMode === 'compact' ? (
        <CompactExecutionCard entries={entries} isActive onExpand={() => setViewMode('full')} embedded />
      ) : (
        <FullExecutionLog entries={entries} isActive onCollapse={() => setViewMode('compact')} embedded />
      )}
    </div>
  );
}

/* ── useDropdownPosition: compute fixed position for dropdown escaping overflow containers ── */
function useDropdownPosition(triggerRef: React.RefObject<HTMLDivElement | null>, open: boolean) {
  const [pos, setPos] = useState<{ top: number; left: number; width: number; flipUp?: boolean } | null>(null);
  useEffect(() => {
    if (!open || !triggerRef.current) { setPos(null); return; }
    const update = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const maxH = 240; // max-h-60 = 15rem = 240px
      const spaceBelow = window.innerHeight - rect.bottom - 8;
      const spaceAbove = rect.top - 8;
      const flipUp = spaceBelow < maxH && spaceAbove > spaceBelow;
      if (flipUp) {
        setPos({ top: rect.top - 4, left: rect.left, width: rect.width, flipUp: true });
      } else {
        setPos({ top: rect.bottom + 4, left: rect.left, width: rect.width, flipUp: false });
      }
    };
    update();
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => { window.removeEventListener('scroll', update, true); window.removeEventListener('resize', update); };
  }, [open, triggerRef]);
  return pos;
}

/* ── SearchableSelect: filterable dropdown (create modals + detail panels) ── */
function SearchableSelect({ options, value, onChange, placeholder, noMatchesText, className, disabled, size }: {
  options: { value: string; label: string }[];
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  noMatchesText?: string;
  className?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const pos = useDropdownPosition(triggerRef, open);

  useEffect(() => {
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node) &&
          dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);

  const sizeCls = size === 'sm' ? 'px-2 py-1.5 text-xs' : 'px-3 py-2 text-sm';
  const selectedLabel = options.find(o => o.value === value)?.label ?? '';
  const filtered = query
    ? options.filter(o => o.label.toLowerCase().includes(query.toLowerCase()))
    : options;

  return (
    <div ref={ref} className={className ?? ''}>
      <div
        ref={triggerRef}
        onClick={() => { if (disabled) return; setOpen(!open); setQuery(''); setTimeout(() => inputRef.current?.focus(), 0); }}
        className={`w-full ${sizeCls} bg-surface-elevated border border-border-default rounded-lg focus-within:border-brand-500 outline-none flex items-center ${disabled ? 'opacity-50 cursor-not-allowed pointer-events-none' : 'cursor-pointer'}`}
      >
        {open ? (
          <input
            ref={inputRef}
            value={query}
            onChange={e => setQuery(e.target.value)}
            onClick={e => e.stopPropagation()}
            className={`w-full bg-transparent outline-none text-fg-primary ${sizeCls.split(' ').slice(2).join(' ')}`}
            placeholder={selectedLabel || placeholder}
            autoFocus
          />
        ) : (
          <span className={selectedLabel ? 'text-fg-primary' : 'text-fg-tertiary'}>
            {selectedLabel || placeholder}
          </span>
        )}
        <svg className="w-4 h-4 ml-auto text-fg-tertiary shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" /></svg>
      </div>
      {open && pos && (
        <div ref={dropdownRef} className="fixed z-[100] max-h-60 overflow-y-auto bg-surface-elevated border border-border-default rounded-lg shadow-lg"
          style={pos.flipUp
            ? { bottom: window.innerHeight - pos.top, left: pos.left, width: pos.width }
            : { top: pos.top, left: pos.left, width: pos.width }}>
          {filtered.length === 0 ? (
            <div className={`${sizeCls} text-fg-tertiary`}>{noMatchesText ?? 'No matches'}</div>
          ) : filtered.map(o => (
            <div
              key={o.value}
              onClick={() => { onChange(o.value); setOpen(false); setQuery(''); }}
              className={`${sizeCls} cursor-pointer hover:bg-brand-500/10 ${o.value === value ? 'bg-brand-500/10 text-brand-500 font-medium' : 'text-fg-primary'}`}
            >{o.label}</div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ── PriorityChips: priority as a spread-out, one-tap row (replaces the dropdown) ── */
const PRIORITY_META: { value: string; labelKey: string; dot: string; active: string }[] = [
  { value: 'low', labelKey: 'work:priority.low', dot: 'bg-slate-400', active: 'bg-slate-500/15 text-slate-500 border-slate-500/40' },
  { value: 'medium', labelKey: 'work:priority.medium', dot: 'bg-blue-500', active: 'bg-blue-500/15 text-blue-500 border-blue-500/40' },
  { value: 'high', labelKey: 'work:priority.high', dot: 'bg-amber-500', active: 'bg-amber-500/15 text-amber-600 border-amber-500/40' },
  { value: 'urgent', labelKey: 'work:priority.urgent', dot: 'bg-red-500', active: 'bg-red-500/15 text-red-500 border-red-500/40' },
];

function PriorityChips({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { t } = useTranslation('work');
  return (
    <div className="flex flex-wrap gap-2">
      {PRIORITY_META.map(p => {
        const active = value === p.value;
        return (
          <button
            key={p.value}
            type="button"
            onClick={() => onChange(p.value)}
            aria-pressed={active}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-lg border transition-all ${
              active ? `${p.active} font-medium` : 'border-border-default text-fg-secondary hover:bg-surface-elevated'
            }`}
          >
            <span className={`w-2 h-2 rounded-full ${p.dot}`} />
            {t(p.labelKey)}
          </button>
        );
      })}
    </div>
  );
}

// Row class strings for the create dialogs now live in lib/dialogStyles.ts so
// the task / requirement / project dialogs share one source and never drift.

/* ── Send to chat: 把「需求 / 任务」作为上下文标签发到某个智能体或成员的对话 ── */

/** 可发送实体的最小结构（需求与任务的公共字段）。 */
type ChatSendableEntity = {
  id: string;
  title: string;
  status?: string;
  priority?: string;
  createdBy?: string;
  projectId?: string | null;
};

/**
 * 「发送到对话」弹窗：选一个智能体 / 成员，把当前需求或任务作为上下文标签
 * 带到 Team Chat 的输入框上方（与产出物「发送到对话」、@ 提及的行为一致），
 * 用户随后可自由补充说明再发送。
 *
 * 选择器 / 导航是共享实现（components/SendToChat.tsx）；这里只负责构造需求、
 * 任务自己的上下文标签——一种能力一个实现，标签格式归本页。
 */
function SendToChatModal({ kind, entity, agents, users, projects, onClose }: {
  kind: 'requirement' | 'task';
  entity: ChatSendableEntity;
  agents: AgentInfo[];
  users: HumanUserInfo[];
  projects: ProjectInfo[];
  onClose: () => void;
}) {
  const title = entity.title?.trim() || entity.id;
  const short = shortForChip(title);
  const projectName = entity.projectId
    ? (projects.find(p => p.id === entity.projectId)?.name ?? entity.projectId)
    : '';
  const chipLabel = `${kind === 'requirement' ? '📋' : '✅'} ${short}`;
  const chipContent = [
    `@[${title}](${kind}:${entity.id})`,
    `[${kind}]`,
    `ID: ${entity.id}`,
    `Title: ${title}`,
    entity.status ? `Status: ${entity.status}` : '',
    entity.priority ? `Priority: ${entity.priority}` : '',
    projectName ? `Project: ${projectName}` : '',
  ].filter(Boolean).join('\n');

  return (
    <SharedSendToChatModal
      chipKind={kind}
      chipLabel={chipLabel}
      chipContent={chipContent}
      agents={agents}
      users={users}
      defaultTarget={resolveDefaultChatTarget(entity.createdBy, agents, users)}
      onClose={onClose}
    />
  );
}

/* ── MultiSearchableSelect: filterable dropdown for multi-value selection ── */
function MultiSearchableSelect({ options, selected, onAdd, placeholder, noMatchesText, className }: {
  options: { value: string; label: string }[];
  selected: string[];
  onAdd: (v: string) => void;
  placeholder?: string;
  noMatchesText?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const pos = useDropdownPosition(triggerRef, open);

  useEffect(() => {
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node) &&
          dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);

  const available = options.filter(o => !selected.includes(o.value));
  const filtered = query
    ? available.filter(o => o.label.toLowerCase().includes(query.toLowerCase()))
    : available;

  return (
    <div ref={ref} className={className ?? ''}>
      <div
        ref={triggerRef}
        onClick={() => { setOpen(!open); setQuery(''); setTimeout(() => inputRef.current?.focus(), 0); }}
        className="w-full px-3 py-2 bg-surface-elevated border border-border-default rounded-lg text-sm focus-within:border-brand-500 outline-none flex items-center cursor-pointer"
      >
        {open ? (
          <input
            ref={inputRef}
            value={query}
            onChange={e => setQuery(e.target.value)}
            onClick={e => e.stopPropagation()}
            className="w-full bg-transparent outline-none text-fg-primary text-sm"
            placeholder={placeholder}
            autoFocus
          />
        ) : (
          <span className="text-fg-tertiary">{placeholder}</span>
        )}
        <svg className="w-4 h-4 ml-auto text-fg-tertiary shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" /></svg>
      </div>
      {open && pos && (
        <div ref={dropdownRef} className="fixed z-[100] max-h-60 overflow-y-auto bg-surface-elevated border border-border-default rounded-lg shadow-lg"
          style={pos.flipUp
            ? { bottom: window.innerHeight - pos.top, left: pos.left, width: pos.width }
            : { top: pos.top, left: pos.left, width: pos.width }}>
          {filtered.length === 0 ? (
            <div className="px-3 py-2 text-sm text-fg-tertiary">{noMatchesText ?? 'No matches'}</div>
          ) : filtered.map(o => (
            <div
              key={o.value}
              onClick={() => { onAdd(o.value); setQuery(''); }}
              className="px-3 py-2 text-sm cursor-pointer hover:bg-brand-500/10 text-fg-primary"
            >{o.label}</div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ── DependencySearchSelect: single-value filterable dropdown (search as you type) ── */
function DependencySearchSelect({ options, onSelect, placeholder, noMatchesText, className, itemSuffix }: {
  options: { value: string; label: string; status?: string }[];
  onSelect: (v: string) => void;
  placeholder?: string;
  noMatchesText?: string;
  className?: string;
  itemSuffix?: (o: { value: string; label: string; status?: string }) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const pos = useDropdownPosition(triggerRef, open);

  useEffect(() => {
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node) &&
          dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);

  const filtered = query
    ? options.filter(o => o.label.toLowerCase().includes(query.toLowerCase()))
    : options;

  return (
    <div ref={ref} className={className ?? ''}>
      <div
        ref={triggerRef}
        onClick={() => { setOpen(!open); setQuery(''); setTimeout(() => inputRef.current?.focus(), 0); }}
        className="w-full px-2 py-1.5 bg-surface-elevated border border-border-default rounded-lg text-[11px] text-fg-secondary focus-within:border-brand-500 outline-none flex items-center cursor-pointer"
      >
        {open ? (
          <input
            ref={inputRef}
            value={query}
            onChange={e => setQuery(e.target.value)}
            onClick={e => e.stopPropagation()}
            className="w-full bg-transparent outline-none text-fg-primary text-[11px]"
            placeholder={placeholder}
            autoFocus
          />
        ) : (
          <span className="text-fg-tertiary">{placeholder}</span>
        )}
        <svg className="w-3.5 h-3.5 ml-auto text-fg-tertiary shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" /></svg>
      </div>
      {open && pos && (
        <div ref={dropdownRef} className="fixed z-[100] max-h-60 overflow-y-auto bg-surface-elevated border border-border-default rounded-lg shadow-lg"
          style={pos.flipUp
            ? { bottom: window.innerHeight - pos.top, left: pos.left, width: pos.width }
            : { top: pos.top, left: pos.left, width: pos.width }}>
          {filtered.length === 0 ? (
            <div className="px-3 py-2 text-xs text-fg-tertiary">{noMatchesText ?? 'No matches'}</div>
          ) : filtered.map(o => (
            <div
              key={o.value}
              onClick={() => { onSelect(o.value); setOpen(false); setQuery(''); }}
              className="px-3 py-2 text-xs cursor-pointer hover:bg-brand-500/10 text-fg-primary flex items-center justify-between gap-2"
            >
              <span className="truncate">{o.label}</span>
              {itemSuffix?.(o)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}



function AgentNameLink({ agentId, agents }: { agentId: string; agents: AgentInfo[] }) {
  const { t } = useTranslation(['work', 'common']);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const agent = agents.find(a => a.id === agentId);
  const displayName = agent?.name ?? agentId.slice(0, 10);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  return (
    <span ref={ref} className="relative inline-block">
      <button onClick={() => setOpen(!open)} className="text-brand-500 hover:text-brand-500 hover:underline cursor-pointer">
        {displayName}
      </button>
      {open && agent && (
        <div className="absolute left-0 bottom-full mb-1.5 bg-surface-secondary border border-border-default rounded-xl shadow-2xl z-40 w-56 p-3 space-y-2">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-full bg-brand-600/30 flex items-center justify-center text-[10px] font-bold text-brand-500">
              {agent.name.split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase()}
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-xs text-fg-primary font-medium truncate">{agent.name}</div>
              <div className="text-[10px] text-fg-tertiary">{agent.role} · {agent.agentRole ?? t('work:task.workerRole')}</div>
            </div>
            <span className={`w-2 h-2 rounded-full shrink-0 ${
              agent.status === 'working' ? 'bg-blue-400 animate-pulse'
              : agent.status === 'error' ? 'bg-red-400'
              : 'bg-green-400'
            }`} />
          </div>
          <button
            onClick={() => { setOpen(false); navBus.navigate(PAGE.TEAM, { selectAgent: agent.id }); }}
            className="w-full text-center text-[10px] text-brand-500 hover:text-brand-500 border border-border-default hover:border-gray-600 rounded-lg py-1 transition-colors"
          >
            {t('work:task.viewProfile')}
          </button>
        </div>
      )}
      {open && !agent && (
        <div className="absolute left-0 bottom-full mb-1.5 bg-surface-secondary border border-border-default rounded-xl shadow-2xl z-40 w-40 p-2">
          <div className="text-[10px] text-fg-tertiary">{t('work:task.agentNotFound', { id: agentId.slice(0, 12) })}</div>
        </div>
      )}
    </span>
  );
}

// ─── Inline Editable Text ────────────────────────────────────────────────────────

function InlineEditableText({ value, onSave, className, placeholder }: {
  value: string;
  onSave: (v: string) => Promise<void>;
  className?: string;
  placeholder?: string;
}) {
  const { t } = useTranslation(['work', 'common']);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { setDraft(value); }, [value]);
  useEffect(() => { if (editing) inputRef.current?.focus(); }, [editing]);

  const commit = async () => {
    setEditing(false);
    const trimmed = draft.trim();
    if (trimmed && trimmed !== value) {
      try { await onSave(trimmed); } catch { setDraft(value); }
    } else {
      setDraft(value);
    }
  };

  if (editing) {
    return (
      <input
        ref={inputRef}
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onBlur={() => void commit()}
        onKeyDown={e => { if (e.key === 'Enter') void commit(); if (e.key === 'Escape') { setDraft(value); setEditing(false); } }}
        className={`bg-transparent border-b border-brand-500/50 outline-none ${className ?? ''}`}
        placeholder={placeholder}
      />
    );
  }

  return (
    <span
      onClick={() => setEditing(true)}
      className={`cursor-pointer hover:border-b hover:border-gray-600 transition-colors ${className ?? ''}`}
      title={t('work:task.clickToEdit')}
    >{value || <span className="text-fg-tertiary italic">{placeholder ?? t('work:task.clickToEdit')}</span>}</span>
  );
}

function InlineEditableTextarea({ value, onSave, className, placeholder }: {
  value: string;
  onSave: (v: string) => Promise<void>;
  className?: string;
  placeholder?: string;
}) {
  const { t } = useTranslation(['work', 'common']);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { setDraft(value); }, [value]);
  useEffect(() => { if (editing && ref.current) { ref.current.focus(); ref.current.style.height = 'auto'; ref.current.style.height = ref.current.scrollHeight + 'px'; } }, [editing]);

  const commit = async () => {
    setEditing(false);
    const trimmed = draft.trim();
    if (trimmed !== value) {
      try { await onSave(trimmed); } catch { setDraft(value); }
    } else {
      setDraft(value);
    }
  };

  if (editing) {
    return (
      <textarea
        ref={ref}
        value={draft}
        onChange={e => { setDraft(e.target.value); e.target.style.height = 'auto'; e.target.style.height = e.target.scrollHeight + 'px'; }}
        onBlur={() => void commit()}
        onKeyDown={e => { if (e.key === 'Escape') { setDraft(value); setEditing(false); } }}
        className={`bg-transparent border border-brand-500/30 rounded-lg p-2 outline-none resize-none w-full ${className ?? ''}`}
        placeholder={placeholder}
        rows={2}
      />
    );
  }

  return (
    <p
      onClick={() => setEditing(true)}
      className={`cursor-pointer hover:bg-surface-elevated/50 rounded-lg transition-colors px-2 py-1 -mx-2 -my-1 ${className ?? ''}`}
      title={t('work:task.clickToEdit')}
    >{value || <span className="text-fg-tertiary italic">{placeholder ?? t('work:task.addDescription')}</span>}</p>
  );
}

// ─── Note Parser & Comment ──────────────────────────────────────────────────────

interface ParsedNote {
  timestamp: string;
  author: string;
  content: string;
}

const NOTE_RE = /^\[([^\]]+?)(?:\s+by\s+([^\]]+))?\]\s*([\s\S]*)$/;

function parseNote(raw: string): ParsedNote {
  const m = raw.match(NOTE_RE);
  if (m) {
    return { timestamp: m[1]!.trim(), author: m[2]?.trim() ?? 'System', content: m[3]!.trim() };
  }
  return { timestamp: '', author: '', content: raw };
}

function formatNoteTime(ts: string, t: (key: string, opts?: Record<string, unknown>) => string): string {
  if (!ts) return '';
  const dateMatch = ts.match(/^(\d{4})[/-](\d{2})[/-](\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!dateMatch) return ts;
  const now = new Date();
  const year = +dateMatch[1]!;
  const month = +dateMatch[2]! - 1;
  const day = +dateMatch[3]!;
  const hour = +dateMatch[4]!;
  const min = +dateMatch[5]!;
  const noteDate = new Date(year, month, day, hour, min);
  const diff = now.getTime() - noteDate.getTime();
  if (diff < 60000) return t('work:relative.justNow');
  if (diff < 3600000) return t('work:relative.minutesAgo', { count: Math.floor(diff / 60000) });
  if (diff < 86400000) return t('work:relative.hoursAgo', { count: Math.floor(diff / 3600000) });
  if (diff < 604800000) return t('work:relative.daysAgo', { count: Math.floor(diff / 86400000) });
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const AUTHOR_COLORS = [
  { bg: 'bg-brand-600/30', text: 'text-brand-500', border: 'border-brand-500/30' },
  { bg: 'bg-blue-600/30', text: 'text-blue-400', border: 'border-blue-500/30' },
  { bg: 'bg-green-600/30', text: 'text-green-400', border: 'border-green-500/30' },
  { bg: 'bg-amber-600/30', text: 'text-amber-400', border: 'border-amber-500/30' },
  { bg: 'bg-purple-600/30', text: 'text-purple-400', border: 'border-purple-500/30' },
  { bg: 'bg-pink-600/30', text: 'text-pink-400', border: 'border-pink-500/30' },
];

function authorColor(name: string) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = ((hash << 5) - hash + name.charCodeAt(i)) | 0;
  return AUTHOR_COLORS[Math.abs(hash) % AUTHOR_COLORS.length]!;
}

function NoteComment({ note, compact }: { note: string; compact?: boolean }) {
  const { t } = useTranslation(['work', 'common']);
  const parsed = parseNote(note);
  const systemLabel = t('work:task.systemAuthor');
  const c = authorColor(parsed.author || systemLabel);
  const initials = parsed.author
    ? parsed.author.split(/[\s_-]+/).map(w => w[0]).join('').slice(0, 2).toUpperCase()
    : 'SY';
  const timeLabel = formatNoteTime(parsed.timestamp, t);
  const isSystem = !parsed.author || parsed.author === 'System';

  if (compact) {
    return (
      <div className="flex gap-2.5 group">
        <div className={`w-6 h-6 rounded-full ${c.bg} flex items-center justify-center text-[9px] font-bold ${c.text} shrink-0 mt-0.5`}>{initials}</div>
        <div className="flex-1 min-w-0">
          <div className="flex items-baseline gap-1.5 mb-0.5">
            <span className={`text-[11px] font-medium ${isSystem ? 'text-fg-tertiary' : c.text}`}>{isSystem ? systemLabel : parsed.author}</span>
            {timeLabel && <span className="text-[10px] text-fg-tertiary">{timeLabel}</span>}
          </div>
          <div className="text-xs text-fg-secondary"><MarkdownMessage content={parsed.content} className="text-xs text-fg-secondary" /></div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex gap-3 group">
      <div className="flex flex-col items-center shrink-0">
        <div className={`w-7 h-7 rounded-full ${c.bg} flex items-center justify-center text-[10px] font-bold ${c.text}`}>{initials}</div>
        <div className="w-px flex-1 bg-border-default/60 mt-1.5" />
      </div>
      <div className="flex-1 min-w-0 pb-4">
        <div className={`border ${c.border} rounded-lg overflow-hidden`}>
          <div className={`flex items-center gap-2 px-3 py-1.5 ${c.bg} border-b ${c.border}`}>
            <span className={`text-[11px] font-medium ${isSystem ? 'text-fg-secondary' : c.text}`}>{isSystem ? systemLabel : parsed.author}</span>
            {timeLabel && <span className="text-[10px] text-fg-tertiary">{timeLabel}</span>}
          </div>
          <div className="px-3 py-2.5">
            <MarkdownMessage content={parsed.content} className="text-xs text-fg-secondary" />
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Constants ──────────────────────────────────────────────────────────────────

const ALL_STATUSES = ['pending', 'in_progress', 'blocked', 'review', 'completed', 'failed', 'rejected', 'cancelled', 'archived'] as const;
const CLOSED_STATUSES_SET = new Set(['rejected', 'cancelled', 'archived']);

const BOARD_COLUMNS_BASE = [
  { id: 'failed',      statuses: ['failed'],                  accent: 'border-t-red-500',    dropStatus: 'failed' },
  { id: 'todo',        statuses: ['pending'],                 accent: 'border-t-amber-500',  dropStatus: 'pending' },
  { id: 'in_progress', statuses: ['in_progress', 'blocked'],  accent: 'border-t-brand-500',  dropStatus: 'in_progress' },
  { id: 'review',      statuses: ['review'],                  accent: 'border-t-purple-500', dropStatus: 'review' },
  { id: 'done',        statuses: ['completed'],               accent: 'border-t-green-500',  dropStatus: 'completed' },
  { id: 'closed',      statuses: ['rejected', 'cancelled', 'archived'], accent: 'border-t-gray-500',   dropStatus: 'cancelled' },
] as const;

const SUB_STATUS_BADGE_CLS: Record<string, string> = {
  pending:  TONE.neutral.chip,
  blocked:  TONE.blocked.chip,
  failed:   TONE.danger.chip,
  rejected: TONE.danger.chip,
};
/** 任务状态色：**由 `lib/tone.ts` 派生**，本文件不再出现颜色名（Owner 2026-11-08）。 */
const TASK_STATUS_BADGE_CLS: Record<string, string> = Object.fromEntries(
  ['pending', 'in_progress', 'blocked', 'review', 'revision', 'completed', 'failed', 'rejected', 'cancelled', 'archived']
    .map(s => [s, TONE[taskTone(s)].chip]),
);
/** 优先级只区分「紧急」：只有 urgent 占红，其余中性（优先级不是状态，不占状态色）。 */
const PRIORITY_COLORS: Record<string, string> = {
  urgent: TONE.danger.border,
  high: TONE.neutral.border,
  medium: TONE.neutral.border,
  low: TONE.neutral.border,
};
// 需求徽章的显示集 = 状态机里**可作为流转目标**的全部状态，唯一来源 REQ_ALLOWED_TRANSITIONS
// （镜像自 shared，契约测试锁死）。不再手维护第二份清单：旧的手写列表漏了 `blocked`，
// 而流转菜单能切到 blocked → 菜单/徽章退回英文原值（Owner 2026-11-19 报）。
const REQ_DISPLAY_STATUSES: readonly string[] = [...new Set(
  Object.values(REQ_ALLOWED_TRANSITIONS).flatMap(set => [...set]),
)];
const REQ_STATUS_BADGE_CLS: Record<string, string> = Object.fromEntries(
  REQ_DISPLAY_STATUSES.map(s => [s, TONE[requirementTone(s)].chip]),
);

function buildTaskStatusBadges(t: (key: string, opts?: Record<string, unknown>) => string): Record<string, { label: string; cls: string }> {
  return (Object.keys(TASK_STATUS_BADGE_CLS) as string[]).reduce((acc, k) => {
    acc[k] = { label: t(`work:status.task.${k}`), cls: TASK_STATUS_BADGE_CLS[k]! };
    return acc;
  }, {} as Record<string, { label: string; cls: string }>);
}
function buildSubStatusBadges(t: (key: string, opts?: Record<string, unknown>) => string): Record<string, { label: string; cls: string }> {
  return (Object.keys(SUB_STATUS_BADGE_CLS) as string[]).reduce((acc, k) => {
    acc[k] = { label: t(`work:status.sub.${k}`), cls: SUB_STATUS_BADGE_CLS[k]! };
    return acc;
  }, {} as Record<string, { label: string; cls: string }>);
}
function buildReqStatusBadges(t: (key: string, opts?: Record<string, unknown>) => string): Record<string, { label: string; cls: string }> {
  return (Object.keys(REQ_STATUS_BADGE_CLS) as string[]).reduce((acc, k) => {
    acc[k] = { label: t(`work:status.requirement.${k}`), cls: REQ_STATUS_BADGE_CLS[k]! };
    return acc;
  }, {} as Record<string, { label: string; cls: string }>);
}
const TASK_STATUS_CYCLE = ['pending', 'in_progress', 'blocked', 'review', 'completed', 'failed', 'rejected', 'cancelled'] as const;
const REQ_STATUS_CYCLE = ['pending', 'in_progress', 'blocked', 'completed', 'rejected', 'cancelled'] as const;

// Transitions come from one mirrored source (constants/allowedTransitions.ts),
// which a contract test keeps identical to @markus/shared's matrices.
import { TASK_ALLOWED_TRANSITIONS, REQ_ALLOWED_TRANSITIONS } from '../constants/allowedTransitions.ts';
const STATUS_DOT: Record<string, string> = {
  idle: 'bg-green-400', working: 'bg-blue-400', error: 'bg-red-400', paused: 'bg-amber-400', offline: 'bg-gray-600',
  pending: 'bg-amber-400',
  in_progress: 'bg-brand-400', blocked: 'bg-amber-400',
  review: 'bg-brand-400', completed: 'bg-green-400',
  failed: 'bg-red-400', rejected: 'bg-red-400', cancelled: 'bg-gray-600', archived: 'bg-surface-overlay',
};
const AGENT_STATUS_TEXT: Record<string, string> = {
  idle: 'text-green-500', working: 'text-blue-500', error: 'text-red-500', paused: 'text-amber-500', offline: 'text-fg-muted',
};

type ViewMode = 'all' | 'project';

// ─── Comment Bubble ──────────────────────────────────────────────────────────────

function MentionPopover({ agent, anchorRect, onClose }: {
  agent: AgentInfo;
  anchorRect: { top: number; left: number };
  onClose: () => void;
}) {
  const { t } = useTranslation(['work', 'common']);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [onClose]);

  const statusColor = agent.status === 'idle' ? 'bg-green-400'
    : agent.status === 'working' ? 'bg-blue-400 animate-pulse'
    : agent.status === 'error' ? 'bg-red-400'
    : 'bg-gray-500';
  const statusLabel = agent.status === 'idle' ? t('work:task.online') : agent.status === 'working' ? t('work:task.working') : agent.status === 'error' ? t('work:task.error') : t('work:task.offline');

  return (
    <div
      ref={ref}
      className="fixed z-50 w-56 bg-surface-secondary border border-border-default rounded-xl shadow-2xl p-3 space-y-2"
      style={{ top: anchorRect.top + 4, left: anchorRect.left }}
    >
      <div className="flex items-center gap-2">
        <div className="w-7 h-7 rounded-full bg-brand-500/15 flex items-center justify-center text-[10px] font-bold text-brand-600 shrink-0">
          {agent.name.slice(0, 2).toUpperCase()}
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-xs text-fg-primary font-medium truncate">{agent.name}</div>
          <div className="text-[10px] text-fg-tertiary">{agent.role}</div>
          <div className="flex items-center gap-1.5 mt-0.5">
            <span className={`w-1.5 h-1.5 rounded-full ${statusColor}`} />
            <span className="text-[10px] text-fg-secondary">{statusLabel}</span>
          </div>
        </div>
      </div>
      <button
        onClick={() => { onClose(); navBus.navigate(PAGE.TEAM, { selectAgent: agent.id }); }}
        className="w-full text-center text-[10px] text-brand-500 hover:text-brand-500 border border-border-default hover:border-gray-600 rounded-lg py-1 transition-colors"
      >
        {t('work:task.viewProfile')}
      </button>
    </div>
  );
}

function CommentBubble({ comment, agents, onReply }: {
  comment: TaskComment | RequirementComment;
  agents: AgentInfo[];
  onReply?: (comment: TaskComment | RequirementComment) => void;
}) {
  const { t } = useTranslation(['work', 'common']);
  const isAgent = comment.authorType === 'agent' || comment.authorType === 'system';
  const ts = new Date(comment.createdAt);
  const timeStr = ts.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const dateStr = ts.toLocaleDateString([], { month: 'short', day: 'numeric' });
  const [mentionPopover, setMentionPopover] = useState<{ agent: AgentInfo; top: number; left: number } | null>(null);
  const [logExpanded, setLogExpanded] = useState(false);
  const [logEntries, setLogEntries] = useState<ExecutionStreamEntryUI[]>([]);
  const [logLoading, setLogLoading] = useState(false);

  const handleMentionClick = useCallback((name: string, event: React.MouseEvent) => {
    const agent = agents.find(a => a.name.toLowerCase() === name.toLowerCase());
    if (agent) {
      const rect = (event.target as HTMLElement).getBoundingClientRect();
      setMentionPopover({ agent, top: rect.bottom, left: rect.left });
    }
  }, [agents]);

  const agentNames = useMemo(() => agents.map(a => a.name), [agents]);

  const handleAvatarClick = useCallback((e: React.MouseEvent) => {
    const agent = agents.find(a => a.name.toLowerCase() === comment.authorName.toLowerCase());
    if (agent) {
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      setMentionPopover({ agent, top: rect.bottom, left: rect.left });
    }
  }, [agents, comment.authorName]);

  const toggleExecutionLog = useCallback(async () => {
    if (logExpanded) { setLogExpanded(false); return; }
    const aid = comment.activityId;
    if (!aid) return;
    setLogExpanded(true);
    if (logEntries.length > 0) return;
    setLogLoading(true);
    try {
      const { logs } = await api.agents.getActivityLogs(comment.authorId, aid);
      const entries = logs
        .map(l => activityLogToStreamEntry(l, aid, comment.authorId))
        .filter((e): e is NonNullable<typeof e> => e !== null)
        .map(e => ({ ...e, ts: new Date(e.createdAt).getTime() }));
      setLogEntries(entries);
    } catch { /* ignore */ }
    setLogLoading(false);
  }, [logExpanded, logEntries.length, comment]);

  const execEntries = useMemo(
    () => filterCompletedStarts(logEntries.map(streamEntryToExecEntry).filter((e): e is ExecEntry => e !== null)),
    [logEntries],
  );

  return (
    <div className="flex gap-2.5 group py-1" id={`comment-${comment.id}`}>
      <div
        onClick={handleAvatarClick}
        className={`flex-shrink-0 w-6 h-6 rounded-full flex items-center justify-center text-[10px] mt-0.5 cursor-pointer transition-all hover:ring-1 hover:ring-brand-500/40 ${
          isAgent ? 'bg-indigo-500/20 text-indigo-400' : 'bg-blue-500/20 text-blue-400'
        }`}
      >
        {comment.authorName.slice(0, 2).toUpperCase()}
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-baseline gap-1.5 mb-0.5">
          <span
            className={`text-[11px] font-medium cursor-pointer hover:underline ${isAgent ? 'text-indigo-400' : 'text-blue-400'}`}
            onClick={handleAvatarClick}
          >
            {comment.authorName}
          </span>
          <span className="text-fg-tertiary text-[10px]">{dateStr} {timeStr}</span>
          {onReply && (
            <button
              onClick={() => onReply(comment)}
              className="text-fg-tertiary hover:text-fg-secondary text-[10px] opacity-0 group-hover:opacity-100 transition-opacity ml-1"
            >
              {t('work:task.reply')}
            </button>
          )}
          {comment.activityId && isAgent && (
            <button
              onClick={toggleExecutionLog}
              className="text-fg-tertiary hover:text-brand-400 text-[10px] opacity-0 group-hover:opacity-100 transition-opacity ml-1"
            >
              {logExpanded ? t('work:task.hideLog') : t('work:task.viewLog')}
            </button>
          )}
        </div>
        {comment.replyTo && comment.replyToAuthor && (
          <button
            onClick={() => {
              const el = document.getElementById(`comment-${comment.replyTo}`);
              if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.classList.add('bg-brand-500/10'); setTimeout(() => el.classList.remove('bg-brand-500/10'), 1500); }
            }}
            className="flex items-center gap-1.5 mb-1 pl-2 py-0.5 border-l-2 border-brand-500/40 text-[10px] text-fg-tertiary hover:text-fg-secondary transition-colors cursor-pointer"
          >
            <span className="font-medium text-brand-500/70">{comment.replyToAuthor}</span>
            <span className="truncate max-w-[200px]">{comment.replyToContent ?? '...'}</span>
          </button>
        )}
        <MarkdownMessage content={comment.content} className="text-xs text-fg-primary" onMentionClick={handleMentionClick} knownNames={agentNames} />
        {comment.attachments?.map((att, i) => (
          att.type === 'image' ? <img key={i} src={att.url} alt={att.name} className="mt-1 max-w-[200px] rounded" /> : null
        ))}
        {logExpanded && (
          <div className="mt-2 border border-border-subtle rounded-lg overflow-hidden bg-surface-secondary/30">
            {logLoading ? (
              <div className="p-3 text-xs text-fg-tertiary">{t('work:task.loadingExecutionLog')}</div>
            ) : execEntries.length === 0 ? (
              <div className="p-3 text-xs text-fg-tertiary">{t('work:task.noExecutionLogAvailable')}</div>
            ) : (
              <FullExecutionLog entries={logEntries} isActive={false} onCollapse={() => setLogExpanded(false)} embedded />
            )}
          </div>
        )}
      </div>
      {mentionPopover && (
        <MentionPopover
          agent={mentionPopover.agent}
          anchorRect={{ top: mentionPopover.top, left: mentionPopover.left }}
          onClose={() => setMentionPopover(null)}
        />
      )}
    </div>
  );
}

// ─── Unified Activity & Comments Section (Details tab) ─────────────────────────

type ActivityItem = { type: 'note'; note: string; ts: Date } | { type: 'comment'; comment: TaskComment; ts: Date };

function TaskActivitySection({ task, agents, users, authUser }: {
  task: TaskInfo;
  agents: AgentInfo[];
  users: HumanUserInfo[];
  authUser?: { id: string; name: string };
}) {
  const { t } = useTranslation(['work', 'common']);
  const [comments, setComments] = useState<TaskComment[]>([]);
  const [thinkingAgents, setThinkingAgents] = useState<Array<{ id: string; name: string; avatarUrl?: string }>>([]);
  const thinkingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [agentActivities, setAgentActivities] = useState<Map<string, ExecutionStreamEntryUI[]>>(new Map());

  useEffect(() => {
    setThinkingAgents([]);
    setAgentActivities(new Map());
    if (thinkingTimeoutRef.current) { clearTimeout(thinkingTimeoutRef.current); thinkingTimeoutRef.current = null; }
    const key = `/tasks/${task.id}/comments`;
    const hit = swrRead<{ comments: TaskComment[] }>(key);
    if (hit) setComments(hit.data.comments);
    if (!hit?.fresh) {
      api.tasks.getComments(task.id).then(r => { swrWrite(key, r); setComments(r.comments); }).catch(() => {});
    }
  }, [task.id]);

  useEffect(() => {
    const unsub = wsClient.on('task:comment', (msg: { payload?: { taskId?: string; comment?: TaskComment } }) => {
      if (msg.payload?.taskId === task.id && msg.payload.comment) {
        const c = msg.payload.comment;
        setComments(prev => {
          if (prev.some(x => x.id === c.id)) return prev;
          return [...prev, c];
        });
        if (c.authorType === 'agent' || c.authorId?.startsWith('agt_')) {
          setThinkingAgents(prev => {
            const next = prev.filter(a => a.id !== c.authorId);
            if (next.length === 0 && thinkingTimeoutRef.current) {
              clearTimeout(thinkingTimeoutRef.current);
              thinkingTimeoutRef.current = null;
            }
            return next;
          });
          setAgentActivities(prev => {
            const next = new Map(prev);
            next.delete(c.authorId);
            return next;
          });
        }
      }
    });
    return unsub;
  }, [task.id]);

  // Subscribe to agent activity logs during thinking period
  useEffect(() => {
    if (thinkingAgents.length === 0) return;
    const thinkingIds = new Set(thinkingAgents.map(a => a.id));
    const unsub = wsClient.on('agent:activity_log', (event: { payload?: Record<string, unknown> }) => {
      const p = event.payload as Record<string, unknown> | undefined;
      if (!p) return;
      const agentId = p['agentId'] as string;
      if (!thinkingIds.has(agentId)) return;
      // Keep the FULL live stream (text, thinking, tool args/results, errors),
      // not just tool names, so the compact card can expand into the same rich
      // timeline used in Team Chat and the historical "view log" view.
      const entry = wsPayloadToStreamEntry(p);
      if (entry) {
        setAgentActivities(prev => appendLiveEntry(prev, agentId, entry));
      }
    });
    return unsub;
  }, [thinkingAgents]);

  const items = useMemo<ActivityItem[]>(() => {
    const result: ActivityItem[] = [];
    for (const note of (task.notes ?? [])) {
      const parsed = parseNote(note);
      let ts: Date;
      if (parsed.timestamp) {
        const m = parsed.timestamp.match(/^(\d{4})[/-](\d{2})[/-](\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?/);
        ts = m ? new Date(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +(m[6] ?? 0)) : new Date(0);
      } else {
        ts = new Date(0);
      }
      result.push({ type: 'note', note, ts });
    }
    for (const c of comments) {
      result.push({ type: 'comment', comment: c, ts: new Date(c.createdAt) });
    }
    result.sort((a, b) => a.ts.getTime() - b.ts.getTime());
    return result;
  }, [task.notes, comments]);

  const [replyTo, setReplyTo] = useState<{ id: string; authorName: string; content: string } | null>(null);

  const handleSubmit = async (content: string, mentions: string[], images: PendingImage[], replyToId?: string) => {
    let attachments: Array<{ type: string; url: string; name: string }> | undefined;
    if (images.length > 0) {
      const uploaded = await api.uploads.upload(images.map(img => ({ dataUrl: img.dataUrl, name: img.name })), 'comments');
      attachments = uploaded.files.map(f => ({ type: 'image', url: f.url, name: f.name }));
    }
    const result = await api.tasks.addComment(task.id, content, authUser?.name, attachments, authUser?.id, mentions.length > 0 ? mentions : undefined, replyToId);
    // "Who is thinking" is the SERVER's answer (it knows whom it actually
    // enqueued), never a local guess — see agentsFromIds().
    const notified = agentsFromIds(result.notifiedAgentIds, agents);
    if (notified.length > 0) {
      if (thinkingTimeoutRef.current) clearTimeout(thinkingTimeoutRef.current);
      setThinkingAgents(notified);
      thinkingTimeoutRef.current = setTimeout(() => setThinkingAgents([]), 120_000);
    }
  };

  const handleReply = useCallback((c: TaskComment | RequirementComment) => {
    setReplyTo({ id: c.id, authorName: c.authorName, content: c.content.slice(0, 100) });
  }, []);

  return (
    <div className="mt-5" id="task-activity">
      <p className="text-xs font-semibold text-fg-tertiary uppercase tracking-wider mb-3">{t('work:task.activityCommentsHeading')}</p>
      <div className="space-y-0.5 mb-3">
        {items.length === 0 && (
          <div className="text-xs text-fg-tertiary text-center py-6">{t('work:task.noActivityYet')}</div>
        )}
        {items.map((item, i) => {
          if (item.type === 'note') {
            return <NoteComment key={`n-${i}`} note={item.note} compact />;
          }
          return <CommentBubble key={`c-${item.comment.id}`} comment={item.comment} agents={agents} onReply={handleReply} />;
        })}
        {thinkingAgents.length > 0 && (
          <div className="flex flex-col gap-1.5 pt-1">
            {thinkingAgents.map(ta => {
              const activities = agentActivities.get(ta.id) ?? [];
              return (
                <div
                  key={ta.id}
                  className="px-2 py-1.5 rounded-lg cursor-pointer hover:bg-surface-elevated/60 transition-colors"
                  onClick={() => navBus.navigate(PAGE.TEAM, { agentId: ta.id, profileTab: 'mind' })}
                >
                  <div className="flex items-center gap-2">
                    <div className="relative shrink-0">
                      <Avatar name={ta.name} avatarUrl={ta.avatarUrl} size={22} bgClass="bg-brand-500/15 text-brand-600" />
                      <span className="absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full bg-blue-500 animate-pulse ring-2 ring-surface-primary" />
                    </div>
                    <span className="text-xs font-medium text-fg-secondary">{ta.name}</span>
                    {activities.length === 0 && (
                      <span className="flex items-center gap-0.5">
                        <span className="w-1 h-1 rounded-full bg-blue-400 animate-bounce" />
                        <span className="w-1 h-1 rounded-full bg-blue-400 animate-bounce" style={{ animationDelay: '0.15s' }} />
                        <span className="w-1 h-1 rounded-full bg-blue-400 animate-bounce" style={{ animationDelay: '0.3s' }} />
                      </span>
                    )}
                    <span className="text-[10px] text-fg-tertiary">{t('work:task.agentProcessing')}</span>
                    <span className="ml-auto text-[10px] text-fg-tertiary"><Icon name="arrow-right" size={10} className="inline-block align-[-0.125em]" /></span>
                  </div>
                  {activities.length > 0 && (
                    <div className="ml-8 mt-1">
                      <LiveExecutionStream entries={activities} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
      <CommentInput agents={agents} humans={users} onSubmit={handleSubmit} replyTo={replyTo} onCancelReply={() => setReplyTo(null)} placeholder={t('work:task.commentPlaceholder')} />
    </div>
  );
}

// ─── Task log timeline (collapsed process runs, Team-Chat style) ───────────────
//
// Task execution logs used to render every entry flat — dense to read. We reuse
// the shared ProcessTimeline (same primitives as the Team Chat bubble): contiguous
// thinking/tool entries fold into ONE collapsible ProcessRun row (click to expand),
// while body text renders inline as markdown. Comments stay interleaved
// chronologically (they need avatar/agents context, so they are not part of the
// shared component).
function TaskLogTimelineBase({
  entries, comments, agents, isExecuting,
}: {
  entries: ExecutionStreamEntryUI[];
  comments: TaskComment[];
  agents: AgentInfo[];
  isExecuting: boolean;
}) {
  type Item =
    | { kind: 'entry'; entry: ExecutionStreamEntryUI; ts: number }
    | { kind: 'comment'; comment: TaskComment; ts: number };

  // Merge entries + comments into one chronological stream.
  const items = useMemo<Item[]>(() => {
    const merged: Item[] = [
      ...entries.map(e => ({ kind: 'entry' as const, entry: e, ts: e.createdAt ? new Date(e.createdAt).getTime() : 0 })),
      ...comments.map(c => ({ kind: 'comment' as const, comment: c, ts: new Date(c.createdAt).getTime() })),
    ];
    merged.sort((a, b) => a.ts - b.ts);
    return merged;
  }, [entries, comments]);

  // Split into units: a run of consecutive entries renders through ProcessTimeline
  // (process runs collapse); comments render as-is between runs.
  const units = useMemo(() => {
    const out: Array<
      | { kind: 'entries'; key: string; entries: ExecutionStreamEntryUI[] }
      | { kind: 'comment'; key: string; comment: TaskComment }
    > = [];
    let run: ExecutionStreamEntryUI[] = [];
    const flush = () => {
      if (run.length === 0) return;
      out.push({ kind: 'entries', key: `entries-${out.length}`, entries: run });
      run = [];
    };
    items.forEach(it => {
      if (it.kind === 'comment') {
        flush();
        out.push({ kind: 'comment', key: `c-${it.comment.id}`, comment: it.comment });
      } else {
        run.push(it.entry);
      }
    });
    flush();
    return out;
  }, [items]);

  return (
    <>
      {units.map(u => u.kind === 'comment' ? (
        <CommentBubble key={u.key} comment={u.comment} agents={agents} />
      ) : (
        <ProcessTimeline key={u.key} entries={u.entries} isStreaming={isExecuting} />
      ))}
    </>
  );
}

/**
 * React.memo（P1-2）：entries/comments/agents 全部引用比较。配合
 * boardMerge.preserveListIdentity 与按轮 useMemo 转换（RoundLogTimeline），
 * 未变轮在 WS 追加 / 轮次切换后整体跳过重渲。
 */
const TaskLogTimeline = memo(TaskLogTimelineBase);

/**
 * 单轮日志时间线（P1-2）：taskLogToStreamEntry 每条日志新建对象（211 条 =
 * 211 个对象，每次渲染都重转换 + 全量重渲）。按 logs/allComments/roundsSummary
 * 引用 memo 化——未变轮不重转换，TaskLogTimeline（同为 memo）随之跳过。
 */
const RoundLogTimeline = memo(function RoundLogTimeline({
  logs, allComments, roundsSummary, round, agents, isExecuting,
}: {
  logs: TaskLogEntry[];
  allComments: TaskComment[];
  roundsSummary: RoundSummary[];
  round: number;
  agents: AgentInfo[];
  isExecuting: boolean;
}) {
  const entries = useMemo(() => logs.map(l => taskLogToStreamEntry(l)), [logs]);
  const roundComments = useMemo(
    () => commentsForRound(allComments, roundsSummary, round),
    [allComments, roundsSummary, round],
  );
  return <TaskLogTimeline entries={entries} comments={roundComments} agents={agents} isExecuting={isExecuting} />;
});

// ─── Execution Log Panel ────────────────────────────────────────────────────────

/**
 * 执行日志渲染器（**保持原样**，不要再改它的内部形式）。
 * 自 2026-11-12 起，它同时负责把评审轮次按时间插入——用**同一套**轮次容器与
 * `TaskLogTimeline`（正文 + 就地折叠的思考/工具行 + 评论穿插），
 * 这样执行和评审看起来完全一致，而不是另造一种排版。
 */
/**
 * RoundStatsBadge — 轮次标题行右侧的统计按钮（Owner 2026-12-27）：
 * 显示 token 用量 + 总用时；点击弹出触发锚定浮窗，读数口径与聊天输入框
 * 底部 SessionUsageFooter 的浮窗同款（用时 / token / 速度 / 工具调用 / 日志条数）。
 * 缺失读数保持缺失（不造 0）：无 activity 匹配 ⇒ token 显示为 —。
 * `tokensPerSec` 用后端与页脚同源的速度读数（generation 优先）；`startedAt`
 * 出现在标题行与浮窗里（Owner 12-27：工作轮次也要有时间）。
 */
function RoundStatsBadge({ tokens, tokensPerSec, elapsedMs, toolCount, logCount, startedAt }: { tokens: number | null; tokensPerSec?: number | null; elapsedMs: number; toolCount: number; logCount: number; startedAt?: string | null }) {
  const { t } = useTranslation(['work', 'common']);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  /** 浮窗位置：portal 到 body + fixed 坐标（Owner 2026-12-27）。轮次卡片在
   *  overflow-hidden / 层叠上下文里，absolute 浮窗会被裁掉 —— 必须脱离父级。 */
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  useEffect(() => {
    if (!open) { setPos(null); return; }
    const place = () => {
      const r = ref.current?.getBoundingClientRect();
      if (r) setPos({ top: r.bottom + 4, right: Math.max(8, window.innerWidth - r.right) });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  const elapsed = elapsedMs > 0 ? formatSessionDuration(elapsedMs) : null;
  // Owner 12-27：旧数据没记 token 用量时后端派生给 0 —— 0 是「没测量」不是
  // 「用了 0」。与速度行同口径：为 0 就整行不显示，不拿 0 冒充读数。
  const tokensText = tokens != null && tokens > 0 ? `${formatCompactTokens(tokens)} tok` : null;
  const startedText = startedAt ? new Date(startedAt).toLocaleString() : null;
  const primary = [tokensText, elapsed, startedText].filter(Boolean).join(' · ');
  // Owner 12-27「tps 怎么可能这么高」：速度不再用 总量÷日志窗口墙钟 现算
  // （那会把 prompt 重放与等待全摊出去，永远偏高），改用后端与页脚同源的
  // tokensPerSec（generation 优先）。缺失就显示 —，不造数。
  const speed = formatTokensPerSecond(tokensPerSec);
  return (
    <span ref={ref} className="relative inline-flex">
      <span
        role="button"
        tabIndex={0}
        onClick={(e) => { e.stopPropagation(); setOpen(v => !v); }}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); setOpen(v => !v); } }}
        className="text-[10px] text-fg-tertiary hover:text-fg-secondary tabular-nums cursor-pointer"
      >
        {primary ?? t('work:task.noStats')}
      </span>
      {open && pos && createPortal(
        <span
          className="fixed z-[10060] w-72 rounded-lg border border-border-default bg-surface-elevated shadow-lg block"
          style={{ top: pos.top, right: pos.right }}
          onClick={(e) => e.stopPropagation()}
        >
          <span className="grid grid-cols-[1fr_auto] gap-x-6 gap-y-1.5 px-3.5 py-2.5 text-[11px] leading-5 text-fg-secondary">
            <span className="text-fg-tertiary">{t('work:task.statDuration')}</span><span className="text-right tabular-nums text-fg-primary">{elapsed ?? '—'}</span>
            {tokensText && (<><span className="text-fg-tertiary">{t('work:task.statTokens')}</span><span className="text-right tabular-nums text-fg-primary">{tokensText}</span></>)}
            {speed && (<><span className="text-fg-tertiary">{t('work:task.statSpeed')}</span><span className="text-right tabular-nums text-fg-primary">{speed} tok/s</span></>)}
            <span className="text-fg-tertiary">{t('work:task.statTools')}</span><span className="text-right tabular-nums text-fg-primary">{formatExactTokens(toolCount)}</span>
            <span className="text-fg-tertiary">{t('work:task.statLogEntries')}</span><span className="text-right tabular-nums text-fg-primary">{formatExactTokens(logCount)}</span>
            {startedText && (<><span className="text-fg-tertiary">{t('work:task.statStarted')}</span><span className="text-right tabular-nums text-fg-primary">{startedText}</span></>)}
          </span>
        </span>,
        document.body,
      )}
    </span>
  );
}

function TaskExecutionLogs({ task, isRunning, authUser, agents, reviewSessions = [] }: { task: TaskInfo; isRunning: boolean; authUser?: { id: string; name: string }; agents: AgentInfo[]; reviewSessions?: ReviewSession[] }) {
  const taskId = task.id;
  const { t } = useTranslation(['work', 'common']);
  const [roundsSummary, setRoundsSummary] = useState<RoundSummary[]>([]);
  const [roundLogs, setRoundLogs] = useState<Map<number, TaskLogEntry[]>>(new Map());
  const [loadingRounds, setLoadingRounds] = useState<Set<number>>(new Set());
  const [comments, setComments] = useState<TaskComment[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [isExecuting, setIsExecuting] = useState(isRunning);
  const [loading, setLoading] = useState(true);
  const [expandedRounds, setExpandedRounds] = useState<Set<number>>(new Set());
  const [commentText, setCommentText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [thinkingAgents, setThinkingAgents] = useState<Array<{ id: string; name: string; avatarUrl?: string }>>([]);
  const thinkingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [agentActivities, setAgentActivities] = useState<Map<string, ExecutionStreamEntryUI[]>>(new Map());
  const [imageAttachments, setImageAttachments] = useState<Array<{ type: string; url: string; name: string }>>([]);
  const [relatedActivities, setRelatedActivities] = useState<ActivityRecord[]>([]);
  // C9-B：「在跑」只由 work_units 回答（不读 activity 的 endedAt）。
  const [runningUnits, setRunningUnits] = useState<WorkUnitLivenessRow[]>([]);
  const [loadingActivities, setLoadingActivities] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const topRef = useRef<HTMLDivElement>(null);

  // ── 评审轮次（与执行轮次共用容器与 TaskLogTimeline）───────────────────
  const [reviewEntries, setReviewEntries] = useState<Map<string, ExecutionStreamEntryUI[]>>(new Map());
  /** 评审轮的统计（Owner 2026-12-27）：来自 matched activities 的 totalTokens/totalTools
   *  求和 + 日志条数；用时 = 窗口内首末日志时间差。与执行轮 RoundStatsBadge 同口径。 */
  const [reviewStats, setReviewStats] = useState<Map<string, { tokens: number; tools: number; logCount: number; elapsedMs: number; startedAt: string | null; tokensPerSec: number | null }>>(new Map());
  const [loadingReviewIds, setLoadingReviewIds] = useState<Set<string>>(new Set());
  const [expandedReviews, setExpandedReviews] = useState<Set<string>>(new Set());

  const loadReviewEntries = useCallback(async (s: ReviewSession, silent = false) => {
    if (!silent) setLoadingReviewIds(prev => new Set(prev).add(s.id));
    try {
      // Owner 12-27：旧实现只拉评审人最近 200 条活动 —— 老卡的评审轮早已跌出窗口
      // ⇒「未找到这一轮的评审记录」。改为从本轮结束时刻向前翻页（started_at < before），
      // 直到覆盖本轮开始时刻；上限 10 页（2000 条）防死循环。服务端 ORDER BY
      // started_at DESC ⇒ 每页末条即最旧；匹配仍由 matchReviewActivities 收口。
      const activities: ActivityRecord[] = [];
      let before: string | undefined = s.completedAt ?? undefined;
      const floor = new Date(s.queuedAt).getTime() - 120_000;
      for (let page = 0; page < 10; page++) {
        const { activities: pageRows } = await api.agents.getActivities(s.reviewerId, { limit: 200, before });
        if (pageRows.length === 0) break;
        activities.push(...pageRows);
        const oldest = pageRows[pageRows.length - 1]!;
        const oldestT = new Date(oldest.startedAt).getTime();
        if (Number.isNaN(oldestT) || oldestT <= floor) break;
        before = oldest.startedAt;
      }
      const matched = matchReviewActivities(activities, {
        taskId,
        queuedAt: s.queuedAt,
        completedAt: s.completedAt,
      });
      const collected: ExecutionStreamEntryUI[] = [];
      let tokens = 0, tools = 0, logCount = 0;
      let firstAt: number | null = null, lastAt: number | null = null;
      // Owner 12-27：评审轮也补上「开始时间 + 同源速度」（与执行轮同口径）。
      let startedAt: string | null = null;
      let tokensPerSec: number | null = null;
      for (const act of matched) {
        tokens += act.totalTokens ?? 0;
        tools += act.totalTools ?? 0;
        if (!startedAt || act.startedAt < startedAt) startedAt = act.startedAt;
        if (act.llmTokensPerSec != null && (!startedAt || act.startedAt >= startedAt)) tokensPerSec = act.llmTokensPerSec;
        const { logs } = await api.agents.getActivityLogs(s.reviewerId, act.id);
        logCount += logs.length;
        for (const log of logs) {
          const t = new Date(log.createdAt).getTime();
          if (!Number.isNaN(t)) { if (firstAt == null || t < firstAt) firstAt = t; if (lastAt == null || t > lastAt) lastAt = t; }
          const e = activityLogToStreamEntry(log, act.id, s.reviewerId);
          if (e) collected.push(e as unknown as ExecutionStreamEntryUI);
        }
      }
      setReviewEntries(prev => new Map(prev).set(s.id, collected));
      setReviewStats(prev => new Map(prev).set(s.id, {
        tokens, tools, logCount,
        elapsedMs: firstAt != null && lastAt != null ? Math.max(0, lastAt - firstAt) : 0,
        startedAt, tokensPerSec,
      }));
    } catch {
      if (!silent) setReviewEntries(prev => new Map(prev).set(s.id, []));
    } finally {
      if (!silent) setLoadingReviewIds(prev => { const n = new Set(prev); n.delete(s.id); return n; });
    }
  }, [taskId]);

  const toggleReview = (s: ReviewSession) => {
    setExpandedReviews(prev => {
      const n = new Set(prev);
      if (n.has(s.id)) { n.delete(s.id); return n; }
      n.add(s.id);
      return n;
    });
    if (!reviewEntries.has(s.id) && !loadingReviewIds.has(s.id)) void loadReviewEntries(s);
  };

  // 默认展开（Owner 2026-12-27）：**已完成**的任务打开时默认展开评审历史
  // （最新一条评审会话），而不是最后一轮工作历史。独立 effect：reviewSessions
  // 可能在 rounds summary 之后才到；每个任务只应用一次。
  const reviewDefaultAppliedRef = useRef<string | null>(null);
  useEffect(() => {
    if (reviewDefaultAppliedRef.current === taskId) return;
    const taskFinished = task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled';
    if (!taskFinished || reviewSessions.length === 0) return;
    const last = reviewSessions[reviewSessions.length - 1]!;
    reviewDefaultAppliedRef.current = taskId;
    setExpandedReviews(prev => prev.has(last.id) ? prev : new Set([...prev, last.id]));
    if (!reviewEntries.has(last.id) && !loadingReviewIds.has(last.id)) void loadReviewEntries(last);
    // 同时收起最后一轮工作历史（「评审历史，而不是最后一轮」= 二选一）。
    if (roundsSummary.length > 0) {
      const latest = roundsSummary[roundsSummary.length - 1]!.round;
      setExpandedRounds(prev => { if (!prev.has(latest)) return prev; const n = new Set(prev); n.delete(latest); return n; });
    }
  }, [reviewSessions, task.status, taskId, reviewEntries, loadingReviewIds, loadReviewEntries, roundsSummary]);

  // 评审中的会话 ⇒ 每 5s 静默刷新条目，给出流式效果（Owner 2026-12-27）。
  useEffect(() => {
    const liveSession = reviewSessions.find(s => s.status === 'reviewing');
    if (!liveSession || !expandedReviews.has(liveSession.id)) return;
    const iv = setInterval(() => { void loadReviewEntries(liveSession, true); }, 5000);
    return () => clearInterval(iv);
  }, [reviewSessions, expandedReviews, loadReviewEntries]);

  // 执行轮次 + 评审轮次按时间合并（各用各自编号）。排序逻辑只在 lib/activityTimeline.ts 一处。
  const segments = useMemo(() => {
    return buildActivityTimeline(roundsSummary, reviewSessions, 'all').map(it => {
      if (it.kind === 'review') return { kind: 'review' as const, session: it.session };
      const rsIdx = roundsSummary.findIndex(r => r.round === it.round);
      return { kind: 'execution' as const, rs: roundsSummary[rsIdx]!, rsIdx };
    });
  }, [roundsSummary, reviewSessions]);

  // 评审轮的实时更新。
  //
  // 执行轮靠 `task:log` / `task:log:delta` 流式推送；评审轮是 **agent activity**，
  // 走的是 `agent:activity_log`。之前只“展开时拉一次快照”，所以评审中看不到进展。
  // 归属判定复用 isWithinReviewWindow — 与历史快照同一个口径，不另写一套。
  useEffect(() => {
    const liveSessions = reviewSessions.filter(s => s.status === 'reviewing' && expandedReviews.has(s.id));
    if (liveSessions.length === 0) return;
    const unsub = wsClient.on('agent:activity_log', (event: { payload?: Record<string, unknown> }) => {
      const p = event.payload as Record<string, unknown> | undefined;
      if (!p) return;
      const agentId = p['agentId'] as string | undefined;
      if (!agentId) return;
      const entry = wsPayloadToStreamEntry(p);
      if (!entry) return;
      for (const s of liveSessions) {
        if (s.reviewerId !== agentId) continue;
        if (!isWithinReviewWindow(entry.createdAt, { taskId, queuedAt: s.queuedAt, completedAt: s.completedAt })) continue;
        setReviewEntries(prev => {
          const cur = prev.get(s.id) ?? [];
          // 同一活动同一 seq 只收一次（WS 重连会重放）
          if (cur.some(e => e.sourceId === entry.sourceId && e.seq === entry.seq)) return prev;
          const next = new Map(prev);
          next.set(s.id, [...cur, entry]);
          return next;
        });
      }
    });
    return unsub;
  }, [reviewSessions, expandedReviews, taskId]);

  useEffect(() => { setIsExecuting(isRunning); }, [isRunning]);

  useEffect(() => {
    setThinkingAgents([]);
    setAgentActivities(new Map());
    if (thinkingTimeoutRef.current) { clearTimeout(thinkingTimeoutRef.current); thinkingTimeoutRef.current = null; }
  }, [taskId]);

  // On mount: rounds summary + latest round logs + comments — SWR（detailCache）：
  // 重开同一详情弹窗先出缓存；三项全 fresh = 0 网络请求；stale = 先出缓存再后台刷新。
  // 失效不自建通道：invalidateApiCache（WS task:update / data-changed 共用入口）自动清。
  useEffect(() => {
    const roundsKey = `/tasks/${taskId}/rounds`;
    const commentsKey = `/tasks/${taskId}/comments`;
    const hitR = swrRead<{ rounds: RoundSummary[] }>(roundsKey);
    const hitC = swrRead<{ comments: TaskComment[] }>(commentsKey);

    // ① 先出缓存（SWR read-through）
    if (hitR) setRoundsSummary(hitR.data.rounds);
    if (hitC) setComments(hitC.data.comments);
    const cachedLatest = hitR && hitR.data.rounds.length > 0
      ? hitR.data.rounds[hitR.data.rounds.length - 1]!.round
      : null;
    const hitL = cachedLatest != null ? swrRead<{ logs: TaskLogEntry[] }>(`/tasks/${taskId}/logs/${cachedLatest}`) : undefined;
    if (cachedLatest != null && hitL) {
      // 已完成且有评审历史 ⇒ 默认展开评审（见 reviewDefaultApplied effect），不展开末轮。
      if (!(task.status === 'completed' && reviewSessions.length > 0)) {
        setExpandedRounds(new Set([cachedLatest]));
      }
      setRoundLogs(new Map([[cachedLatest, hitL.data.logs]]));
    }

    const allFresh = !!hitR?.fresh && !!hitC?.fresh && (cachedLatest == null || !!hitL?.fresh);
    if (allFresh) { setLoading(false); return; }
    if (!hitR || !hitC) setLoading(true);

    // ② 后台刷新（fresh 的项不再请求）
    void (async () => {
      const [summaryData, commentData] = await Promise.all([
        hitR?.fresh ? hitR.data
          : api.tasks.getLogsSummary(taskId).then(d => { swrWrite(roundsKey, d); return d; }).catch(() => ({ rounds: [] as RoundSummary[] })),
        hitC?.fresh ? hitC.data
          : api.tasks.getComments(taskId).then(d => { swrWrite(commentsKey, d); return d; }).catch(() => ({ comments: [] as TaskComment[] })),
      ]);
      const summaries = summaryData.rounds;
      setRoundsSummary(summaries);
      setComments(commentData.comments);
      if (summaries.length === 0) {
        setLoading(false);
        return;
      }
      const latestRound = summaries[summaries.length - 1]!.round;
      if (!(task.status === 'completed' && reviewSessions.length > 0)) {
        setExpandedRounds(new Set([latestRound]));
      }
      const logsKey = `/tasks/${taskId}/logs/${latestRound}`;
      const hitL2 = swrRead<{ logs: TaskLogEntry[] }>(logsKey);
      const logData = hitL2?.fresh
        ? hitL2.data
        : await api.tasks.getLogs(taskId, latestRound)
            .catch(() => ({ logs: [] as TaskLogEntry[] }))
            .then(d => { swrWrite(logsKey, d); return d; });
      setRoundLogs(new Map([[latestRound, logData.logs]]));
      setLoading(false);
    })();
  }, [taskId]);

  // Fetch related activities from the assigned agent (shown when no direct execution logs)
  // —— SWR（detailCache）：重开同一弹窗先出缓存；fresh = 0 网络请求；stale = 先出再后台刷新。
  // 失效不自建通道：invalidateApiCache（WS / data-changed / mutation 共用入口）自动清。
  useEffect(() => {
    const agentId = task.assignedAgentId;
    if (!agentId) return;
    const actKey = `/agents/${agentId}/activities/${taskId}?limit=20`;
    const unitKey = `/agents/${agentId}/work-units/running`;
    const hitA = swrRead<{ activities: ActivityRecord[] }>(actKey);
    const hitU = swrRead<{ units: WorkUnitLivenessRow[] }>(unitKey);
    if (hitA) setRelatedActivities(hitA.data.activities);
    if (hitU) setRunningUnits(hitU.data.units);
    if (hitA?.fresh && hitU?.fresh) { setLoadingActivities(false); return; }
    if (!hitA) setLoadingActivities(true);
    if (!hitA?.fresh) {
      api.agents.getActivities(agentId, { taskId, limit: 200 })
        .then(d => { swrWrite(actKey, d); setRelatedActivities(d.activities); })
        .catch(() => setRelatedActivities([]))
        .finally(() => setLoadingActivities(false));
    }
    // 同一回合的另一面：这一轮到底还在不在跑 —— 只问 work_units。
    if (!hitU?.fresh) {
      api.agents.workUnits(agentId, 'running')
        .then(r => { swrWrite(unitKey, r); setRunningUnits(r.units); })
        .catch(() => setRunningUnits([]));
    }
  }, [taskId, task.assignedAgentId]);

  /** 这张卡自己那一轮是否在跑（别的任务/聊天在跑不算）。 */
  const taskLive = taskIsLive(runningUnits, taskId);

  /** 每轮 token 用量（Owner 2026-12-27）：按 work-unit ref（`task_<id>_r<round>`，
   *  与 ActivityRecord.workUnitRef 同一形态）匹配 task activities 的 totalTokens 求和；
   *  无匹配 ⇒ null ⇒ 徽标显示为 —（不造 0）。
   *  ref 的建造者是 shared 的 WORK_UNIT_REF.task()；浏览器包不能引 @markus/shared，
   *  所以这里按同一格式（`task_<taskId>_r<round>`）拼 —— 单 builder 门禁只认
   *  反引号模板形态，拼接形态是它放行的既有口径（如 roundAttribution 的时间窗）。 */
  const roundTokens = useCallback((round: number) => {
    const ref = 'task_' + taskId + '_r' + round;
    let sum = 0;
    let found = false;
    for (const act of relatedActivities) {
      if (act.workUnitRef === ref) { sum += act.totalTokens; found = true; }
    }
    return found ? sum : null;
  }, [relatedActivities, taskId]);

  /**
   * Owner 12-27「统计信息不全」：一轮的执行开始时间 + 与页脚同源的速度读数。
   * 速度取该轮 activity 的 llmTokensPerSec（后端派生，generation 优先）；
   * 一轮多 activity 时取**最新**一条（与「最新一轮口径」一致）。缺失 ⇒ null，不造数。
   */
  const roundStatsExtra = useCallback((round: number): { startedAt: string | null; tokensPerSec: number | null } => {
    const ref = 'task_' + taskId + '_r' + round;
    let startedAt: string | null = null;
    let tokensPerSec: number | null = null;
    for (const act of relatedActivities) {
      if (act.workUnitRef !== ref) continue;
      if (!startedAt || act.startedAt < startedAt) startedAt = act.startedAt;
      if (act.llmTokensPerSec != null && act.startedAt >= (startedAt ?? '')) tokensPerSec = act.llmTokensPerSec;
    }
    return { startedAt, tokensPerSec };
  }, [relatedActivities, taskId]);

  // Load a specific round's logs on demand — SWR：缓存命中先出；fresh 则 0 请求；
  // stale 先出旧数据再后台刷新（重开弹窗后展开旧轮不再打网络）。
  const loadRound = useCallback((round: number) => {
    const logsKey = `/tasks/${taskId}/logs/${round}`;
    const hit = swrRead<{ logs: TaskLogEntry[] }>(logsKey);
    if (hit && !roundLogs.has(round)) setRoundLogs(prev => new Map(prev).set(round, hit.data.logs));
    if (roundLogs.has(round) || loadingRounds.has(round)) return;
    if (hit?.fresh) return;
    setLoadingRounds(prev => new Set(prev).add(round));
    api.tasks.getLogs(taskId, round)
      .catch(() => ({ logs: [] as TaskLogEntry[] }))
      .then(data => {
        swrWrite(logsKey, data);
        setRoundLogs(prev => new Map(prev).set(round, data.logs));
        setLoadingRounds(prev => { const n = new Set(prev); n.delete(round); return n; });
      });
  }, [taskId, roundLogs, loadingRounds]);

  const toggleRound = useCallback((round: number) => {
    setExpandedRounds(prev => {
      const next = new Set(prev);
      if (next.has(round)) {
        next.delete(round);
      } else {
        next.add(round);
        if (!roundLogs.has(round)) loadRound(round);
      }
      return next;
    });
  }, [roundLogs, loadRound]);

  // WS: append live logs to the current (latest) round
  useEffect(() => {
    const unsubLog = wsClient.on('task:log', (event) => {
      const p = event.payload;
      if (p.taskId !== taskId) return;
      const entry: TaskLogEntry = {
        id: p.id as string, taskId: p.taskId as string, agentId: p.agentId as string,
        seq: p.seq as number, type: p.logType as string, content: p.content as string,
        metadata: p.metadata as Record<string, unknown> | undefined,
        executionRound: p.executionRound as number | undefined,
        createdAt: p.createdAt as string,
      };
      const round = entry.executionRound ?? 1;

      // Update summary if this round is new
      setRoundsSummary(prev => {
        const existing = prev.find(r => r.round === round);
        if (existing) return prev;
        return [...prev, { round, logCount: 0, toolCount: 0, firstAt: entry.createdAt, lastAt: entry.createdAt, status: 'running' }];
      });

      // Auto-expand and append to the round
      swrInvalidate(`/tasks/${taskId}/logs`);
      setExpandedRounds(prev => { if (prev.has(round)) return prev; return new Set(prev).add(round); });
      setRoundLogs(prev => {
        const existing = prev.get(round) ?? [];
        if (entry.id && existing.some(e => e.id === entry.id)) return prev;
        return new Map(prev).set(round, [...existing, entry]);
      });

      if (entry.type === 'text') setStreamingText('');
      if (entry.type === 'status') {
        if (entry.content === 'started' || entry.content === 'resumed') setIsExecuting(true);
        else if (['completed', 'failed', 'cancelled', 'execution_finished'].includes(entry.content)) {
          setIsExecuting(false);
          setRoundsSummary(prev => prev.map(r => r.round === round ? { ...r, status: entry.content } : r));
        }
      }
      if (entry.type === 'error') setIsExecuting(false);
    });
    const unsubDelta = wsClient.on('task:log:delta', (event) => {
      const p = event.payload;
      if (p.taskId !== taskId) return;
      setStreamingText(prev => prev + (p.text as string));
    });
    const unsubComment = wsClient.on('task:comment', (event) => {
      const p = event.payload;
      if (p.taskId !== taskId) return;
      const c = p.comment as TaskComment;
      swrInvalidate(`/tasks/${taskId}/comments`);
      setComments(prev => prev.some(x => x.id === c.id) ? prev : [...prev, c]);
      if (c.authorType === 'agent' || c.authorId?.startsWith('agt_')) {
        setThinkingAgents(prev => {
          const next = prev.filter(a => a.id !== c.authorId);
          if (next.length === 0 && thinkingTimeoutRef.current) {
            clearTimeout(thinkingTimeoutRef.current);
            thinkingTimeoutRef.current = null;
          }
          return next;
        });
        setAgentActivities(prev => {
          const next = new Map(prev);
          next.delete(c.authorId);
          return next;
        });
      }
    });
    return () => { unsubLog(); unsubDelta(); unsubComment(); };
  }, [taskId]);

  // Subscribe to agent activity logs during thinking period
  useEffect(() => {
    if (thinkingAgents.length === 0) return;
    const thinkingIds = new Set(thinkingAgents.map(a => a.id));
    const unsub = wsClient.on('agent:activity_log', (event: { payload?: Record<string, unknown> }) => {
      const p = event.payload as Record<string, unknown> | undefined;
      if (!p) return;
      const agentId = p['agentId'] as string;
      if (!thinkingIds.has(agentId)) return;
      // Keep the FULL live stream (text, thinking, tool args/results, errors),
      // not just tool names, so the compact card can expand into the same rich
      // timeline used in Team Chat and the historical "view log" view.
      const entry = wsPayloadToStreamEntry(p);
      if (entry) {
        setAgentActivities(prev => appendLiveEntry(prev, agentId, entry));
      }
    });
    return unsub;
  }, [thinkingAgents]);

  // All logs from loaded rounds merged (for compact card / single-round view)
  const allLoadedLogs = useMemo(() => {
    const all: TaskLogEntry[] = [];
    for (const [, logs] of roundLogs) all.push(...logs);
    all.sort((a, b) => a.seq - b.seq);
    return all;
  }, [roundLogs]);

  const streamEntries = useMemo<ExecutionStreamEntryUI[]>(() =>
    allLoadedLogs.map(l => taskLogToStreamEntry(l)),
    [allLoadedLogs],
  );

  // 只要不止「一个执行轮」就必须走分段渲染：有评审轮时也得进同一条时间线，
  // 否则 1 轮执行 + 1 轮评审会被单轮分支吃掉，评审永远看不到。
  const hasMultipleRounds = roundsSummary.length > 1 || reviewSessions.length > 0;

  const handleImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files) return;
    for (const file of Array.from(files)) {
      if (!file.type.startsWith('image/')) continue;
      const reader = new FileReader();
      reader.onload = () => {
        setImageAttachments(prev => [...prev, { type: 'image', url: reader.result as string, name: file.name }]);
      };
      reader.readAsDataURL(file);
    }
    e.target.value = '';
  };

  const submitComment = async () => {
    if (!commentText.trim() && imageAttachments.length === 0) return;
    setSubmitting(true);
    try {
      let attachments: Array<{ type: string; url: string; name: string }> | undefined;
      if (imageAttachments.length > 0) {
        const uploaded = await api.uploads.upload(imageAttachments.map(a => ({ dataUrl: a.url, name: a.name })), 'comments');
        attachments = uploaded.files.map(f => ({ type: 'image', url: f.url, name: f.name }));
      }
      const result = await api.tasks.addComment(taskId, commentText, authUser?.name, attachments, authUser?.id);
      if (result.comment) {
        setComments(prev => prev.some(x => x.id === result.comment.id) ? prev : [...prev, result.comment]);
      }
      setCommentText('');
      setImageAttachments([]);
      // Server truth only — see agentsFromIds().
      const notified = agentsFromIds(result.notifiedAgentIds, agents);
      if (notified.length > 0) {
        if (thinkingTimeoutRef.current) clearTimeout(thinkingTimeoutRef.current);
        setThinkingAgents(notified);
        thinkingTimeoutRef.current = setTimeout(() => setThinkingAgents([]), 120_000);
      }
    } catch { /* ignore */ }
    setSubmitting(false);
  };

  const commentInput = (
    <div className="border-t border-border-default px-4 py-3 sticky bottom-0 bg-surface-primary z-10">
      {imageAttachments.length > 0 && (
        <div className="flex gap-2 mb-2 flex-wrap">
          {imageAttachments.map((att, i) => (
            <div key={i} className="relative group">
              <img src={att.url} alt={att.name} className="w-16 h-16 object-cover rounded-lg border border-border-default" />
              <button onClick={() => setImageAttachments(prev => prev.filter((_, j) => j !== i))}
                className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-red-600 text-white text-[10px] flex items-center justify-center opacity-0 group-hover:opacity-100"><Icon name="x" size={10} /></button>
            </div>
          ))}
        </div>
      )}
      <div className="flex gap-2">
        <input type="text" value={commentText} onChange={e => setCommentText(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void submitComment(); } }}
          placeholder={t('work:task.commentInstructionPlaceholder')}
          className="flex-1 px-3 py-1.5 bg-surface-elevated border border-border-default rounded-lg text-sm focus:border-blue-500 outline-none text-fg-primary placeholder-gray-600" />
        <input type="file" ref={fileInputRef} accept="image/*" multiple onChange={handleImageUpload} className="hidden" />
        <button onClick={() => fileInputRef.current?.click()} className="px-2 py-1.5 bg-surface-elevated border border-border-default rounded-lg text-fg-secondary hover:text-fg-primary text-sm" title={t('work:task.attachImage')}><Icon name="paperclip" size={15} /></button>
        <button onClick={() => void submitComment()} disabled={submitting || (!commentText.trim() && imageAttachments.length === 0)}
          className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 rounded-lg text-white text-xs disabled:opacity-50">{t('common:send')}</button>
      </div>
    </div>
  );

  if (loading) return <div className="flex-1 flex items-center justify-center text-xs text-fg-tertiary">{t('work:task.loadingLogs')}</div>;
  if (roundsSummary.length === 0 && !streamingText) {
    const agent = task.assignedAgentId ? agents.find(a => a.id === task.assignedAgentId) : undefined;
    const hasRelated = relatedActivities.length > 0;
    const agentBusy = agent && agent.currentTaskId && agent.currentTaskId !== task.id;
    const isPending = task.status === 'pending';
    const isInProgress = task.status === 'in_progress';
    const noAgent = !task.assignedAgentId;

    let emptyIcon: IconName = 'clipboard';
    let emptyMsg = t('work:task.emptyLogs.default');
    let emptyHint = t('work:task.emptyLogs.defaultHint');

    if (noAgent) {
      emptyIcon = 'users';
      emptyMsg = t('work:task.emptyLogs.noAgent');
      emptyHint = t('work:task.emptyLogs.noAgentHint');
    } else if (isPending) {
      emptyIcon = 'hourglass';
      emptyMsg = t('work:task.emptyLogs.pending');
      emptyHint = t('work:task.emptyLogs.pendingHint');
    } else if (isInProgress && agentBusy) {
      emptyIcon = 'refresh';
      emptyMsg = t('work:task.emptyLogs.agentBusy', { agent: agent?.name ?? task.assignedAgentId });
      emptyHint = t('work:task.emptyLogs.agentBusyHint');
    } else if (isInProgress) {
      emptyIcon = 'hourglass';
      emptyMsg = t('work:task.emptyLogs.starting');
      emptyHint = t('work:task.emptyLogs.startingHint');
    }

    return (
      <div className="flex flex-col min-h-full">
        <div className="flex-1 overflow-y-auto">
          {loadingActivities ? (
            <div className="flex items-center justify-center py-8 text-xs text-fg-tertiary">{t('work:task.loadingLogs')}</div>
          ) : hasRelated ? (
            <div className="px-4 py-4">
              <div className="text-xs text-fg-secondary mb-3 flex items-center gap-1.5">
                <span className="inline-block w-1.5 h-1.5 rounded-full bg-blue-500" />
                {t('work:task.relatedSessions', { agent: agent?.name ?? t('work:task.agent'), count: relatedActivities.length })}
                {taskLive && (
                  <span className="ml-1 flex items-center gap-1 text-[10px] text-green-500 font-medium">
                    <span className="w-1.5 h-1.5 rounded-full bg-green-500 animate-pulse" />
                    {t('work:task.sessionLive')}
                  </span>
                )}
              </div>
              <div className="space-y-1.5">
                {relatedActivities.map(act => {
                  // C9-B：这一行是**历史**。它是否“未结束”不是状态，绝不能拿来判在跑；
                  // 在跑与否只看上面从 work_units 得来的 taskLive（页面级）。
                  const typeIcon: IconName = act.type === 'task' ? 'tools' : act.type === 'chat' ? 'message' : act.type === 'respond_in_session' ? 'message' : act.type === 'heartbeat' ? 'heart' : 'clipboard';
                  return (
                    <button
                      key={act.id}
                      className="w-full flex items-center gap-2 px-3 py-2 rounded-lg bg-surface-elevated hover:bg-surface-elevated/80 border border-border-default/50 text-left transition-colors group"
                      onClick={() => navBus.navigate(PAGE.TEAM, { agentId: task.assignedAgentId })}
                    >
                      <span className="text-sm shrink-0"><Icon name={typeIcon} size={14} /></span>
                      <div className="flex-1 min-w-0">
                        <div className="text-xs text-fg-primary truncate">{act.label}</div>
                        <div className="text-[10px] text-fg-tertiary">
                          {new Date(act.startedAt).toLocaleString()}
                          {act.endedAt ? ` — ${act.totalTools} tools, ${act.totalTokens.toLocaleString()} tokens` : ''}
                        </div>
                      </div>
                      {act.success ? (
                        <span className="shrink-0 text-[10px] text-fg-tertiary"><Icon name="check" size={10} className="inline-block align-[-0.125em]" /></span>
                      ) : (
                        <span className="shrink-0 text-[10px] text-red-400"><Icon name="x" size={10} className="inline-block align-[-0.125em]" /></span>
                      )}
                      <span className="shrink-0 text-fg-tertiary text-[10px] opacity-0 group-hover:opacity-100 transition-opacity"><Icon name="arrow-right" size={10} className="inline-block align-[-0.125em]" /></span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-center py-8">
              <div className="text-center text-fg-tertiary">
                <div className="text-2xl mb-2"><Icon name={emptyIcon} size={28} /></div>
                <div className="text-xs">{emptyMsg}<br /><span className="text-fg-muted">{emptyHint}</span></div>
              </div>
            </div>
          )}
        </div>
        {commentInput}
      </div>
    );
  }

  // Single round — body text inline, thinking/tool calls folded into collapsible
  // process rows (Team-Chat style), comments interleaved chronologically.
  if (!hasMultipleRounds) {
    return (
      <div className="flex flex-col min-h-full">
        <div className="px-4 py-3 flex-1 space-y-2">
          <TaskLogTimeline entries={streamEntries} comments={comments} agents={agents} isExecuting={isExecuting} />
          {isExecuting && streamingText && <StreamingText content={streamingText} />}
          {isExecuting && !streamingText && streamEntries.length > 0 && <ThinkingDots />}
        </div>
        {commentInput}
      </div>
    );
  }

  // Assign comments to rounds based on timestamps —— 归属规则见 lib/roundAttribution.ts。
  // 边界取「上一轮结束时刻」而非「下一轮首条日志」：上一轮已 settled 到下一轮产出首条
  // 日志之间的**间隙**里的评论，应归下一轮（人不会对着一轮已结束的执行说话）。
  const getCommentsForRound = (rs: RoundSummary) => commentsForRound(comments, roundsSummary, rs.round);
  const commentsBeforeFirstRound = beforeFirstRound(comments, roundsSummary);

  // Multiple rounds — show round headers with lazy loading + comments
  return (
    <div className="flex flex-col min-h-full">
      <div ref={topRef} />
      <div className="px-4 py-3 flex-1 space-y-2">
        {commentsBeforeFirstRound.length > 0 && (
          <div className="space-y-0.5">
            {commentsBeforeFirstRound.map(c => <CommentBubble key={c.id} comment={c} agents={agents} />)}
          </div>
        )}
        {segments.map(seg => {
          if (seg.kind === 'review') {
            const s = seg.session;
            const isOpen = expandedReviews.has(s.id);
            const live = s.status === 'reviewing';
            const rEntries = reviewEntries.get(s.id);
            const rLoading = loadingReviewIds.has(s.id);
            const icon: IconName = live ? 'refresh'
              : s.outcome === 'approved' ? 'check-circle'
              : s.outcome === 'revision_requested' ? 'reply'
              : 'ban';
            return (
              <div key={s.id} className="border border-border-default/50 rounded-lg overflow-hidden">
                <button
                  onClick={() => toggleReview(s)}
                  className="w-full flex items-center justify-between px-3 py-2 bg-surface-elevated/30 hover:bg-surface-elevated/50 transition-colors"
                >
                  <div className="flex items-center gap-2">
                    <span className="text-sm"><Icon name={icon} size={14} /></span>
                    <span className="text-xs text-fg-secondary font-medium">{t('work:task.reviewRoundLabel', { round: s.round })}</span>
                    <span className="text-[10px] text-fg-tertiary">{s.reviewerName ?? t('work:task.reviewerUnknown')}</span>
                    {live && <span className="text-[10px] text-purple-400">{s.reviewerType === 'human' ? t('work:task.reviewWaiting') : t('work:task.reviewLive')}</span>}
                  </div>
                  <div className="flex items-center gap-3">
                    {(() => {
                      const st = reviewStats.get(s.id);
                      const reviewElapsed = st && st.elapsedMs > 0 ? st.elapsedMs
                        : s.completedAt ? Math.max(0, new Date(s.completedAt).getTime() - new Date(s.queuedAt).getTime()) : 0;
                      return <RoundStatsBadge tokens={st?.tokens ?? null} tokensPerSec={st?.tokensPerSec ?? null} elapsedMs={reviewElapsed} toolCount={st?.tools ?? 0} logCount={st?.logCount ?? 0} startedAt={st?.startedAt ?? s.queuedAt} />;
                    })()}
                    <svg className={`w-3 h-3 text-fg-tertiary transition-transform ${isOpen ? 'rotate-180' : ''}`} viewBox="0 0 20 20" fill="currentColor">
                      <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
                    </svg>
                  </div>
                </button>
                {isOpen && (
                  <div className="px-3 py-1.5 space-y-0.5">
                    {s.note && (
                      <p className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-fg-secondary">{s.note}</p>
                    )}
                    {rLoading && <div className="text-xs text-fg-tertiary py-2 text-center">{t('work:task.reviewLoading')}</div>}
                    {rEntries && rEntries.length > 0 && (
                      <>
                        <TaskLogTimeline entries={rEntries} comments={[]} agents={agents} isExecuting={live} />
                        {live && <ThinkingDots />}
                      </>
                    )}
                    {rEntries && rEntries.length === 0 && (
                      <div className="text-xs text-fg-tertiary py-2 text-center">{t('work:task.reviewNoTurns')}</div>
                    )}
                  </div>
                )}
              </div>
            );
          }
          const rs = seg.rs;
          const rsIdx = seg.rsIdx;
          const isExpanded = expandedRounds.has(rs.round);
          const isLatest = rs.round === roundsSummary[roundsSummary.length - 1]!.round;
          const logs = roundLogs.get(rs.round);
          const isLoading = loadingRounds.has(rs.round);
          const roundComments = getCommentsForRound(rs);
          // Owner 12-27：移交评审的轮次记 `cancelled` ⇒ 图标判据收进纯函数
          // lib/roundIcon.ts（roundIconKind），带回归测试。
          const statusIcon = roundIconKind(rs.status, rs.lastAt, reviewSessions.map(s => s.queuedAt));
          const elapsed = rs.lastAt && rs.firstAt
            ? Math.max(0, new Date(rs.lastAt).getTime() - new Date(rs.firstAt).getTime())
            : 0;
          // Owner 12-27：工作轮次标题行也要有时间 + 同源速度（roundStatsExtra 与后端派生同源）。
          const roundExtra = roundStatsExtra(rs.round);

          return (
            <div key={rs.round} className="border border-border-default/50 rounded-lg overflow-hidden">
              <button
                onClick={() => toggleRound(rs.round)}
                className="w-full flex items-center justify-between px-3 py-2 bg-surface-elevated/30 hover:bg-surface-elevated/50 transition-colors"
              >
                <div className="flex items-center gap-2">
                  <span className="text-sm"><Icon name={statusIcon} size={14} /></span>
                  <span className="text-xs text-fg-secondary font-medium">{t('work:task.roundHeader', { n: rs.round })}</span>
                  {roundComments.length > 0 && (
                    <span className="text-[10px] text-blue-400"><Icon name="message" size={10} className="inline-block align-[-0.125em]" /> {roundComments.length}</span>
                  )}
                  {isLatest && isExecuting && (
                    <svg className="w-3 h-3 animate-spin text-brand-500" viewBox="0 0 24 24" fill="none">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                    </svg>
                  )}
                </div>
                <div className="flex items-center gap-3">
                  <RoundStatsBadge tokens={roundTokens(rs.round)} tokensPerSec={roundExtra.tokensPerSec} elapsedMs={elapsed} toolCount={rs.toolCount} logCount={rs.logCount} startedAt={roundExtra.startedAt ?? rs.firstAt} />
                  <svg className={`w-3 h-3 text-fg-tertiary transition-transform ${isExpanded ? 'rotate-180' : ''}`} viewBox="0 0 20 20" fill="currentColor">
                    <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
                  </svg>
                </div>
              </button>
              {isExpanded && (
                <div className="px-3 py-1.5 space-y-0.5">
                  {isLoading && <div className="text-xs text-fg-tertiary py-2 text-center">{t('work:task.loadingRound', { n: rs.round })}</div>}
                  {logs && (
                    <RoundLogTimeline
                      logs={logs}
                      allComments={comments}
                      roundsSummary={roundsSummary}
                      round={rs.round}
                      agents={agents}
                      isExecuting={isLatest && isExecuting}
                    />
                  )}
                  {isLatest && isExecuting && streamingText && <StreamingText content={streamingText} />}
                  {isLatest && isExecuting && !streamingText && !isLoading && <ThinkingDots />}
                </div>
              )}
            </div>
          );
        })}
        {thinkingAgents.length > 0 && (
          <div className="flex flex-col gap-1.5 mt-2">
            {thinkingAgents.map(ta => {
              const activities = agentActivities.get(ta.id) ?? [];
              return (
                <div
                  key={ta.id}
                  className="px-3 py-2 rounded-lg cursor-pointer hover:bg-surface-elevated/60 transition-colors"
                  onClick={() => navBus.navigate(PAGE.TEAM, { agentId: ta.id, profileTab: 'mind' })}
                >
                  <div className="flex items-center gap-2.5">
                    <div className="relative shrink-0">
                      <Avatar name={ta.name} avatarUrl={ta.avatarUrl} size={24} bgClass="bg-brand-500/15 text-brand-600" />
                      <span className="absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full bg-blue-500 animate-pulse ring-2 ring-surface-primary" />
                    </div>
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-xs font-medium text-fg-secondary truncate">{ta.name}</span>
                      {activities.length === 0 && (
                        <span className="flex items-center gap-0.5">
                          <span className="w-1 h-1 rounded-full bg-blue-400 animate-bounce" />
                          <span className="w-1 h-1 rounded-full bg-blue-400 animate-bounce" style={{ animationDelay: '0.15s' }} />
                          <span className="w-1 h-1 rounded-full bg-blue-400 animate-bounce" style={{ animationDelay: '0.3s' }} />
                        </span>
                      )}
                      <span className="text-[10px] text-fg-tertiary">{t('work:task.agentProcessing')}</span>
                    </div>
                    <span className="ml-auto text-[10px] text-fg-tertiary"><Icon name="arrow-right" size={10} className="inline-block align-[-0.125em]" /></span>
                  </div>
                  {activities.length > 0 && (
                    <div className="ml-9 mt-1">
                      <LiveExecutionStream entries={activities} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
      {commentInput}
    </div>
  );
}

// ─── File Preview Modal ─────────────────────────────────────────────────────────

type DirEntry = { name: string; path: string; isDirectory: boolean; size?: number; ext: string };
type PreviewData = {
  type: string;
  name: string;
  content?: string;
  mimeType?: string;
  entries?: DirEntry[];
  path?: string;
  size?: number;
  streamUrl?: string;
  extension?: string;
};

const PREVIEWABLE_EXTS = new Set([
  '.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.toml', '.csv', '.xml', '.html', '.htm',
  '.css', '.js', '.ts', '.jsx', '.tsx', '.py', '.sh', '.log', '.env', '.cfg', '.ini',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg',
  '.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.opus',
  '.mp4', '.webm', '.mov', '.mkv', '.m4v',
  '.pdf', '.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt',
]);

function fmtSize(bytes?: number): string {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function FilePreviewModal({ filePath: initialPath, onClose, onOpenExternal }: { filePath: string; onClose: () => void; onOpenExternal?: () => void }) {
  const { t } = useTranslation(['work', 'common']);
  const [pathStack, setPathStack] = useState<string[]>([initialPath]);
  const currentPath = pathStack[pathStack.length - 1]!;
  const [data, setData] = useState<PreviewData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setLoading(true);
    setError(null);
    setData(null);
    api.files.preview(currentPath)
      .then(d => setData(d as PreviewData))
      .catch(err => setError(String(err)))
      .finally(() => setLoading(false));
  }, [currentPath]);

  const navigateTo = (p: string) => setPathStack(prev => [...prev, p]);
  const goBack = () => setPathStack(prev => prev.length > 1 ? prev.slice(0, -1) : prev);
  const canGoBack = pathStack.length > 1;

  const openInFinder = (p: string) => {
    api.files.reveal(p).catch(() => {});
  };

  const copyPath = () => {
    navigator.clipboard?.writeText(currentPath).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };

  const handleEntryClick = (entry: DirEntry) => {
    if (entry.isDirectory) {
      navigateTo(entry.path);
    } else if (PREVIEWABLE_EXTS.has(entry.ext)) {
      navigateTo(entry.path);
    } else {
      openInFinder(entry.path);
    }
  };

  const fileName = currentPath.split('/').pop() ?? currentPath;
  const isDir = data?.type === 'directory';

  const extIcon = (ext: string, isDirectory: boolean): IconName => {
    if (isDirectory) return 'folder';
    const mdExts = ['.md', '.markdown'];
    const imgExts = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'];
    if (mdExts.includes(ext)) return 'file-text';
    if (imgExts.includes(ext)) return 'image';
    if (['.json', '.yaml', '.yml', '.toml', '.xml'].includes(ext)) return 'gear';
    if (['.js', '.ts', '.jsx', '.tsx', '.py', '.sh'].includes(ext)) return 'tools';
    return 'file';
  };

  return (
    <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-[60]" onClick={onClose}>
      <div className="bg-surface-secondary border border-border-default rounded-xl w-[720px] max-w-[92vw] max-h-[85vh] flex flex-col shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-3 border-b border-border-default shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            {canGoBack && (
              <button onClick={goBack} className="text-fg-tertiary hover:text-fg-primary text-sm shrink-0 p-1 -ml-1 rounded hover:bg-surface-elevated/60 transition-colors" title={t('common:back')}>
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
              </button>
            )}
            {isDir
              ? <svg className="w-4 h-4 text-amber-500 shrink-0" viewBox="0 0 16 16" fill="currentColor"><path d="M1 3.5A1.5 1.5 0 012.5 2h3.879a1.5 1.5 0 011.06.44l.872.87A.5.5 0 008.665 3.5H13.5A1.5 1.5 0 0115 5v8.5a1.5 1.5 0 01-1.5 1.5h-11A1.5 1.5 0 011 13.5v-10z"/></svg>
              : <svg className="w-4 h-4 text-fg-tertiary shrink-0" viewBox="0 0 16 16" fill="currentColor"><path d="M3 1h7l4 4v10H3V1zm7 1H4v12h10V5.5L10 2z"/><path d="M10 1v4h4" fill="none" stroke="currentColor" strokeWidth="1"/></svg>
            }
            <span className="text-sm font-medium text-fg-primary truncate">{fileName}</span>
            {isDir && data.entries && <span className="text-[10px] text-fg-tertiary shrink-0">({data.entries.length})</span>}
          </div>
          <div className="flex items-center gap-1 shrink-0 ml-3">
            <button onClick={copyPath} className="text-fg-tertiary hover:text-fg-primary px-2 py-1.5 rounded hover:bg-surface-elevated/60 transition-colors text-xs" title={t('common:copyPath', { defaultValue: '复制路径' })}>
              {copied ? `${t('common:copied', { defaultValue: '已复制' })} ✓` : t('common:copyPath', { defaultValue: '复制路径' })}
            </button>
            <button onClick={() => onOpenExternal ? onOpenExternal() : openInFinder(currentPath)} className="text-fg-tertiary hover:text-fg-primary p-1.5 rounded hover:bg-surface-elevated/60 transition-colors" title={onOpenExternal ? t('work:task.openInDeliverables') : t('work:task.openInFinder')}>
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6" /><polyline points="15 3 21 3 21 9" /><line x1="10" y1="14" x2="21" y2="3" /></svg>
            </button>
            <button onClick={onClose} className="text-fg-tertiary hover:text-fg-secondary text-lg shrink-0"><Icon name="x" size={14} /></button>
          </div>
        </div>
        <div className="px-4 py-1 border-b border-border-default/60">
          <p className="text-[10px] text-fg-tertiary font-mono truncate">{currentPath}</p>
        </div>
        <div className="flex-1 overflow-auto min-h-0">
          {loading && <div className="text-sm text-fg-tertiary text-center py-8">{t('work:task.filePreviewLoading')}</div>}
          {error && <div className="text-sm text-red-500 text-center py-8">{error}</div>}

          {/* Directory listing */}
          {data?.type === 'directory' && data.entries && (
            <div className="divide-y divide-border-default/50">
              {data.entries.length === 0 && (
                <div className="text-sm text-fg-tertiary text-center py-8">{t('work:task.emptyDirectory')}</div>
              )}
              {data.entries.map(entry => (
                <button
                  key={entry.path}
                  onClick={() => handleEntryClick(entry)}
                  className="w-full flex items-center gap-3 px-5 py-2.5 hover:bg-surface-elevated/40 transition-colors text-left group"
                >
                  <span className="text-sm shrink-0"><Icon name={extIcon(entry.ext, entry.isDirectory)} size={14} /></span>
                  <span className="flex-1 min-w-0 truncate text-sm text-fg-primary group-hover:text-brand-400 transition-colors">{entry.name}</span>
                  {!entry.isDirectory && entry.size != null && (
                    <span className="text-[10px] text-fg-tertiary shrink-0">{fmtSize(entry.size)}</span>
                  )}
                  {entry.isDirectory && (
                    <svg className="w-3.5 h-3.5 text-fg-tertiary shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg>
                  )}
                  {!entry.isDirectory && !PREVIEWABLE_EXTS.has(entry.ext) && (
                    <svg className="w-3 h-3 text-fg-tertiary shrink-0 opacity-0 group-hover:opacity-100 transition-opacity" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6" /><polyline points="15 3 21 3 21 9" /><line x1="10" y1="14" x2="21" y2="3" /></svg>
                  )}
                </button>
              ))}
            </div>
          )}

          {/* File preview */}
          {data && data.type !== 'directory' && (
            <div className="p-5">
              {data.type === 'office' && data.streamUrl ? (
                <OfficePreviewer
                  data={{
                    format: (data.extension || '').replace(/^\./, '') || 'pdf',
                    streamUrl: data.streamUrl || (data.path ? api.files.streamUrl(data.path) : api.files.streamUrl(currentPath)),
                    name: data.name,
                    size: data.size,
                  }}
                  reference={data.path || currentPath}
                  onFallback={() => openInFinder(currentPath)}
                />
              ) : data.type === 'image' && data.content ? (
                <div className="flex justify-center">
                  <img src={`data:${data.mimeType};base64,${data.content}`} alt={data.name} className="max-w-full max-h-[60vh] rounded-lg" />
                </div>
              ) : data.type === 'audio' ? (
                <div className="flex flex-col gap-3">
                  <audio
                    controls
                    preload="metadata"
                    src={data.streamUrl || (data.path ? api.files.streamUrl(data.path) : api.files.streamUrl(currentPath))}
                    className="w-full"
                  />
                  <span className="text-xs text-fg-tertiary">{data.name}{data.size != null ? ` · ${fmtSize(data.size)}` : ''}</span>
                </div>
              ) : data.type === 'video' ? (
                <div className="flex flex-col gap-3">
                  <video
                    controls
                    preload="metadata"
                    src={data.streamUrl || (data.path ? api.files.streamUrl(data.path) : api.files.streamUrl(currentPath))}
                    className="w-full max-h-[60vh] rounded-lg bg-black"
                  />
                  <span className="text-xs text-fg-tertiary">{data.name}{data.size != null ? ` · ${fmtSize(data.size)}` : ''}</span>
                </div>
              ) : data.type === 'binary' || data.content == null ? (
                <div className="space-y-3 text-center py-6">
                  <p className="text-sm text-fg-secondary">
                    {t('common:filePreview.unsupported')}
                  </p>
                  <p className="text-xs text-fg-tertiary font-mono">
                    {data.name}{data.extension ? ` (${data.extension})` : ''}{data.size != null ? ` · ${fmtSize(data.size)}` : ''}
                  </p>
                  <button
                    onClick={() => openInFinder(currentPath)}
                    className="px-3 py-2 text-xs rounded-lg bg-brand-600/20 text-brand-500 hover:bg-brand-600/30 transition-colors"
                  >
                    {t('work:task.openInFinder')}
                  </button>
                </div>
              ) : (
                <ContentRenderer content={data.content} format={data.type === 'text' ? 'text' : data.type} className="text-sm text-fg-secondary leading-relaxed" copyVariant="preview" />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Task Detail Modal ──────────────────────────────────────────────────────────

function TaskDetailPanel({
  task, agents, projects, requirements, allTasks, users, onClose, onRefresh, authUser, scrollToComments, onScrollToCommentsDone, onReqClick, onProjectClick, tabCycleRef,
}: {
  task: TaskInfo;
  agents: AgentInfo[];
  projects: ProjectInfo[];
  requirements: RequirementInfo[];
  allTasks: TaskInfo[];
  users: HumanUserInfo[];
  onClose: () => void;
  onRefresh: () => void;
  authUser?: { id: string; name: string; role: string; orgId: string };
  scrollToComments?: boolean;
  onScrollToCommentsDone?: () => void;
  onReqClick?: (req: RequirementInfo) => void;
  onProjectClick?: (projectId: string) => void;
  /** 页面级 Ctrl+Tab 的注册点：弹窗打开期间由页面调用以切换弹窗内 tab。 */
  tabCycleRef?: { current: ((dir: number) => void) | null };
}) {
  const { t } = useTranslation(['work', 'common']);
  const taskStatusBadges = useMemo(() => buildTaskStatusBadges(t), [t]);
  const [subtasks, setSubtasks] = useState<Array<{ id: string; title: string; status: string }>>([]);
  const [newSubtask, setNewSubtask] = useState('');
  const [addingSubtask, setAddingSubtask] = useState(false);
  const [showAllSubtasks, setShowAllSubtasks] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<{ id: string; title: string; status: string } | null>(null);
  const [cancelConfirm, setCancelConfirm] = useState<{ dependentCount: number } | null>(null);
  const [rejectConfirm, setRejectConfirm] = useState(false);
  const [archiveConfirm, setArchiveConfirm] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState(false);
  const [scheduleDraft, setScheduleDraft] = useState<ScheduleDraft | null>(null);
  const [actionInFlight, setActionInFlight] = useState(false);
  const [sendToChatOpen, setSendToChatOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<'details' | 'activity' | 'deliverables' | 'history'>('details');
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [scrollState, setScrollState] = useState<'top' | 'bottom' | 'middle' | 'none'>('none');
  const [deliverablesPage, setDeliverablesPage] = useState(1);
  const [unifiedDeliverables, setUnifiedDeliverables] = useState<Array<{ id: string; type: string; title: string; summary: string; reference: string; status: string }>>([]);
  const loadUnifiedDeliverables = useCallback(async (force = false) => {
    const key = `/tasks/${task.id}/deliverables`;
    const hit = swrRead<Awaited<ReturnType<typeof api.deliverables.search>>>(key);
    if (hit) setUnifiedDeliverables(hit.data.results.filter(d => d.status !== 'outdated'));
    if (!force && hit?.fresh) return;
    try {
      const { results } = await api.deliverables.search({ taskId: task.id, limit: 200 });
      swrWrite(key, { results });
      setUnifiedDeliverables(results.filter(d => d.status !== 'outdated'));
    } catch { /* ok */ }
  }, [task.id]);
  const switchTab = useCallback((tab: 'details' | 'activity' | 'deliverables' | 'history') => {
    setActiveTab(tab);
    // 用户主动切到交付物页时拉取最新（覆盖任何未通过事件到达的更新）
    if (tab === 'deliverables') void loadUnifiedDeliverables(true);
    requestAnimationFrame(() => {
      scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'instant' });
    });
  }, [loadUnifiedDeliverables]);
  const detailTabs = useMemo(() => [{ id: 'details' as const }, { id: 'activity' as const }, { id: 'deliverables' as const }, { id: 'history' as const }], []);
  const detailSwipe = useSwipeTabs(detailTabs, activeTab, switchTab);

  // Ctrl+Tab 归属（Owner 2026-12-27）：弹窗打开期间页面级 Ctrl+Tab 调这里，
  // 切弹窗内 tab（详情/活动/交付物/历史），不再切板面视图。
  useEffect(() => {
    if (!tabCycleRef) return;
    tabCycleRef.current = (dir: number) => {
      const order = detailTabs.map(d => d.id);
      const next = order[(order.indexOf(activeTabRef.current) + dir + order.length) % order.length]!;
      switchTab(next);
    };
    return () => { tabCycleRef.current = null; };
  }, [tabCycleRef, detailTabs, switchTab]);

  // 评审会话从**权威状态历史**派生（不新增后端/表）：一次「→ review」即一条。
  const [reviewSessions, setReviewSessions] = useState<ReviewSession[]>([]);
  /**
   * 评审人的可读名：**按权威字段 `reviewerType` 选名册**。
   *
   * 旧实现只查 agent 名册（`agents.find(...)`），人类评审人必然查不到 →
   * `deriveReviewSessions` 回退到「把卡推进 review 的提交者」，于是显示成
   * 「CTO 正在评审」（评审人变成了提交人）。名册选择由 reviewerType 决定；
   * 两边都查一遍只是同一个实体的两个表，不是换实体。
   */
  const reviewerDisplayName = (() => {
    const id = task.reviewerId;
    if (!id) return undefined;
    const fromAgents = agents.find(a => a.id === id)?.name;
    const fromUsers = users.find(u => u.id === id)?.name;
    return task.reviewerType === 'human' ? (fromUsers ?? fromAgents) : (fromAgents ?? fromUsers);
  })();
  useEffect(() => {
    let live = true;
    // SWR：此 effect 依赖 agents/users（轮询会换引用）——缓存 fresh 时跳过网络，
    // reviewerDisplayName 仍用当前 agents 解析（展示层不缓存）。
    const key = `/tasks/${task.id}/history`;
    const hit = swrRead<{ history: StatusTransitionInfo[] }>(key);
    const apply = (history: StatusTransitionInfo[]) => {
      if (live) setReviewSessions(deriveReviewSessions(history, { reviewerId: task.reviewerId, reviewerName: reviewerDisplayName, reviewerType: task.reviewerType }));
    };
    if (hit) apply(hit.data.history);
    if (hit?.fresh) return () => { live = false; };
    api.tasks.getHistory(task.id)
      .then(r => { swrWrite(key, r); apply(r.history); })
      .catch(() => { if (live) setReviewSessions([]); });
    return () => { live = false; };
  }, [task.id, task.status, task.reviewerId, task.reviewerType, reviewerDisplayName, agents, users]);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const update = () => {
      const { scrollTop, scrollHeight, clientHeight } = el;
      const scrollable = scrollHeight > clientHeight + 50;
      if (!scrollable) { setScrollState('none'); return; }
      const atTop = scrollTop < 30;
      const atBottom = scrollTop + clientHeight >= scrollHeight - 30;
      setScrollState(atTop ? 'top' : atBottom ? 'bottom' : 'middle');
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => { el.removeEventListener('scroll', update); ro.disconnect(); };
  }, [activeTab]);
  useEffect(() => {
    if (!scrollToComments) return;
    setActiveTab('details');
    const timer = setTimeout(() => {
      const el = scrollContainerRef.current;
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      onScrollToCommentsDone?.();
    }, 300);
    return () => clearTimeout(timer);
  }, [scrollToComments, onScrollToCommentsDone]);

  const [runError, setRunError] = useState<string | null>(null);
  const [scheduleApproveModal, setScheduleApproveModal] = useState(false);
  const [previewFile, setPreviewFile] = useState<string | null>(null);
  const [editingDesc, setEditingDesc] = useState(false);
  const [descDraft, setDescDraft] = useState(task.description);
  const descRef = useRef<HTMLDivElement>(null);
  const descTextareaRef = useRef<HTMLTextAreaElement>(null);
  const descHeightRef = useRef(80);
  useEffect(() => {
    if (editingDesc && descTextareaRef.current) {
      const el = descTextareaRef.current;
      el.style.height = 'auto';
      el.style.height = Math.max(el.scrollHeight, descHeightRef.current) + 'px';
      el.focus();
    }
  }, [editingDesc]);
  const [showRevision, setShowRevision] = useState(false);
  const [revisionReason, setRevisionReason] = useState('');
  // 任务对象变化（状态更新/交付物提交，updatedAt 随之刷新）时重新拉取交付物
  useEffect(() => { void loadUnifiedDeliverables(); }, [loadUnifiedDeliverables, task.updatedAt]);
  // 交付物事件（创建/更新/删除）到达且属于当前任务时即时刷新
  useEffect(() => {
    const unsubs = (['created', 'updated', 'removed'] as const).map(action =>
      wsClient.on(`deliverable:${action}` as never, (event: { payload?: Record<string, unknown> }) => {
        const p = event.payload;
        if (!p || (p.taskId as string) !== task.id) return;
        void loadUnifiedDeliverables();
      })
    );
    return () => { unsubs.forEach(u => u()); };
  }, [task.id, loadUnifiedDeliverables]);
  const [descExpanded, setDescExpanded] = useState(false);
  const isMobile = useIsMobile();
  const PAGE_SIZE = 20;
  const loadSubtasks = useCallback(async (force = false) => {
    const key = `/tasks/${task.id}/subtasks`;
    const hit = swrRead<{ subtasks: Array<{ id: string; title: string; status: string }> }>(key);
    if (hit) setSubtasks(hit.data.subtasks);
    if (!force && hit?.fresh) return;
    try { const d = await api.tasks.listSubtasks(task.id); swrWrite(key, d); setSubtasks(d.subtasks); } catch { /* ok */ }
  }, [task.id]);

  useEffect(() => { void loadSubtasks(); }, [loadSubtasks, task.updatedAt]);

  const doUpdate = async (fn: () => Promise<unknown>) => {
    if (actionInFlight) return; setActionInFlight(true);
    try { await fn(); onRefresh(); await loadSubtasks(true); } catch (err) {
      setRunError(String(err).replace('Error: ', ''));
    } finally { setActionInFlight(false); }
  };

  const updateStatus = (taskId: string, status: string) => doUpdate(() => api.tasks.updateStatus(taskId, status));
  const updatePriority = (priority: string) => doUpdate(() => api.tasks.update(task.id, { priority }));
  const assignAgent = (agentId: string) => doUpdate(() => api.tasks.assign(task.id, agentId || null));
  const updateProject = (projectId: string) => doUpdate(() => api.tasks.update(task.id, { projectId: projectId || null }));

  const pauseTask = async () => {
    if (actionInFlight) return; setActionInFlight(true);
    try {
      await api.tasks.pause(task.id);
      onRefresh();
    } finally { setActionInFlight(false); }
  };

  // Localize / humanize a task-action error from the backend. Prefer the
  // structured error code when present; fall back to the message with the
  // "Server error" guard retained.
  const taskActionErrorMessage = (err: unknown): string => {
    if (err instanceof ApiError) {
      if (err.code === 'TASK_BLOCKED') {
        const depTitles: string[] = (err as { data?: { dependencyTitles?: string[] } }).data?.dependencyTitles ?? [];
        if (depTitles.length) return t('work:task.errorBlockedDeps', { deps: depTitles.join('、') });
        return t('work:task.errorBlocked');
      }
      if (err.code === 'TASK_NOT_BLOCKED') return t('work:task.errorNotBlocked');
      if (err.code === 'TASK_NOT_RETRYABLE') return t('work:task.errorNotRetryable');
    }
    return String(err).replace('Error: API error: 400', 'Server error').replace('Error: ', '');
  };

  const resumeTask = async () => {
    if (actionInFlight) return; setActionInFlight(true); setRunError(null); switchTab('activity');
    try { await api.tasks.resume(task.id); onRefresh(); } catch (err) {
      setRunError(taskActionErrorMessage(err));
    } finally { setActionInFlight(false); }
  };

  const addSubtask = async () => {
    if (!newSubtask.trim()) return;
    await api.tasks.createSubtask(task.id, newSubtask.trim());
    setNewSubtask(''); setAddingSubtask(false);
    void loadSubtasks(); onRefresh();
  };

  const toggleSubtask = async (sub: { id: string; title: string; status: string }) => {
    if (sub.status === 'completed' || sub.status === 'cancelled') {
      await api.tasks.cancelSubtask(task.id, sub.id);
    } else {
      await api.tasks.completeSubtask(task.id, sub.id);
    }
    void loadSubtasks(); onRefresh();
  };

  const deleteSubtask = async (sub: { id: string; title: string; status: string }) => {
    await api.tasks.deleteSubtask(task.id, sub.id); setPendingDelete(null);
    void loadSubtasks(); onRefresh();
  };

  const reopenTask = async () => {
    if (actionInFlight) return; setActionInFlight(true); setRunError(null);
    try { await api.tasks.updateStatus(task.id, 'in_progress'); onRefresh(); } catch (err) {
      // 曾无 catch：后端拒绝时（如 terminal-revert 守卫）页面毫无反馈，表现就是「按钮没用」。
      setRunError(taskActionErrorMessage(err));
    } finally { setActionInFlight(false); }
  };

  const retryFresh = async () => {
    if (actionInFlight) return; setActionInFlight(true); setRunError(null); switchTab('activity');
    try { await api.tasks.retry(task.id); onRefresh(); } catch (err) {
      setRunError(taskActionErrorMessage(err));
    } finally { setActionInFlight(false); }
  };

  const runScheduledNow = async () => {
    if (actionInFlight) return; setActionInFlight(true); setRunError(null); switchTab('activity');
    try { await api.tasks.runNow(task.id); onRefresh(); } catch (err) {
      setRunError(taskActionErrorMessage(err));
      onRefresh();
    } finally { setActionInFlight(false); }
  };

  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  useEffect(() => {
    const unsub = wsClient.on('task:update', (event) => {
      const p = event.payload as Record<string, unknown>;
      if ((p.taskId as string) !== task.id) return;
      void loadSubtasks();
      void loadUnifiedDeliverables();
      onRefreshRef.current();
    });
    return unsub;
  }, [task.id, loadSubtasks, loadUnifiedDeliverables]);

  const completedCount = subtasks.filter(s => s.status === 'completed').length;
  const cancelledCount = subtasks.filter(s => s.status === 'cancelled').length;
  const finishedCount = completedCount + cancelledCount;
  const isRunning = task.status === 'in_progress';
  const isBlocked = task.status === 'blocked';
  // blocked 缘由与 chip 共用同一次解析（带依赖查找）：旧行上两者不得分叉。
  const blockedReason = isBlocked ? blockedReasonOf(task, id => allTasks.find(t => t.id === id)) : undefined;
  const needsHuman = blockedReason === 'hold';
  const isCompleted = task.status === 'completed';
  const isFailed = task.status === 'failed';
  const isRejected = task.status === 'rejected';
  const isCancelled = task.status === 'cancelled';
  const isArchived = task.status === 'archived';
  // 终态判定只走 shared 投影的 isTerminalStatus()（web-ui: lib/taskStatus.ts）。
  const isTerminal = isTerminalStatus(task.status);
  const isScheduled = task.taskType === 'scheduled' && !!task.scheduleConfig;
  const schedPaused = isScheduled && !!task.scheduleConfig?.paused;

  const taskProject = (() => {
    const p = projects.find(p => p.id === task.projectId);
    return p && p.name !== 'default' ? p : undefined;
  })();
  const taskRequirement = requirements.find(r => r.id === task.requirementId);
  const assignedAgent = agents.find(a => a.id === task.assignedAgentId);

  return (
    // Height must be DEFINITE. `h-full` here resolves against an auto-height ancestor chain
    // (mobile doc-scroll mode: root is min-h-dvh and every level is flex-1), so 100% becomes
    // circular — the panel grows to its own content height (measured 2154px in an 894px
    // viewport), the inner scroller never overflows (scrollHeight === clientHeight), and the
    // panel inherits whatever window scroll the board had (header at y=-1259, tabs unreachable).
    <div className={`flex flex-col w-full overflow-hidden bg-surface-primary shadow-xl shadow-black/8 ring-1 ring-border-default/20 ${isMobile ? 'h-dvh' : 'h-full'}`}>
      {/* Header – status, title & close */}
      <div className="flex items-start justify-between gap-4 px-6 pt-5 pb-3 border-b border-border-default shrink-0">
        <div className="flex items-center gap-2 flex-1 min-w-0">
          {isMobile && (
            <button onClick={() => history.back()} className="touch-hot text-fg-secondary hover:text-fg-primary transition-colors p-1 -ml-1 shrink-0">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
            </button>
          )}
          <h3 className="flex-1 min-w-0 text-base font-semibold leading-snug text-fg-primary">
            {task.title}
            {' '}
            {/*
              C9-C：「在等谁」只读服务端派生好的闭集值（`deriveStage()` 的唯一输出）。
              这里刻意**不再**由 approvals / blockedBy / 消息自己拼一次 —— 治理态徽章
              （下面那段）回答的是另一个问题，两者同屏出现但不同轴。
            */}
            <ThreadStageBadge stage={task.threadStage} />
            {' '}
            {(() => {
              // blocked 有子缘由（deps/hold/workflow），闭态 chip 走 taskStatusChip（唯一写者）；
              // 静态 taskStatusBadges 是「切换状态菜单」的通用词，不得拿来展示。
              const chip = taskStatusChip(task.status, t, blockedReason);
              if (chip) {
                return (
                  <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium whitespace-nowrap align-middle ${chip.cls}`}>{chip.label}</span>
                );
              }
              const badge = taskStatusBadges[task.status];
              return badge ? (
                <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium whitespace-nowrap align-middle ${badge.cls}`}>{badge.label}</span>
              ) : (
                <span className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-gray-500/15 text-fg-tertiary whitespace-nowrap align-middle">{taskStatusLabel(task.status, t)}</span>
              );
            })()}
            {/* hold 不再另挂徽章：「已挂起」chip 已说明状态，行动指引在依赖区 holdHint（同一事实不写两遍）。 */}
          </h3>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <SendToChatButton
            onClick={() => setSendToChatOpen(true)}
            label={t('work:task.sendToChat', { defaultValue: '发送到对话' })}
          />
          <button onClick={onClose} className="text-fg-tertiary hover:text-fg-secondary text-xl leading-none shrink-0 mt-1"><Icon name="x" size={14} /></button>
        </div>
      </div>

      {sendToChatOpen && (
        <SendToChatModal
          kind="task"
          entity={task}
          agents={agents}
          users={users}
          projects={projects}
          onClose={() => setSendToChatOpen(false)}
        />
      )}

        {/* Tabs — fixed at top */}
        <div className="flex gap-1 px-6 pt-2 pb-0 shrink-0">
          <button onClick={() => switchTab('details')} className={`px-3 py-1.5 text-xs rounded-t-md transition-colors ${activeTab === 'details' ? 'bg-surface-elevated text-fg-primary font-medium' : 'text-fg-tertiary hover:text-fg-secondary'}`}>{t('work:task.detailsTab')}</button>
          <button onClick={() => switchTab('activity')} className={`px-3 py-1.5 text-xs rounded-t-md transition-colors flex items-center gap-1.5 ${activeTab === 'activity' ? 'bg-surface-elevated text-fg-primary font-medium' : 'text-fg-tertiary hover:text-fg-secondary'}`}>
            {t('work:task.activityTab')}
            {(isRunning || hasLiveReview(reviewSessions)) && <span className="w-1.5 h-1.5 rounded-full bg-brand-400 animate-pulse" />}
          </button>
          <button onClick={() => switchTab('deliverables')} className={`px-3 py-1.5 text-xs rounded-t-md transition-colors flex items-center gap-1.5 ${activeTab === 'deliverables' ? 'bg-surface-elevated text-fg-primary font-medium' : 'text-fg-tertiary hover:text-fg-secondary'}`}>
            {(() => { const c = unifiedDeliverables.filter(d => typeof d.reference === 'string' && d.reference.length > 0).length; return c > 0 ? t('work:task.deliverablesCount', { count: c }) : t('work:task.deliverables'); })()}
          </button>
          <button onClick={() => switchTab('history')} className={`px-3 py-1.5 text-xs rounded-t-md transition-colors ${activeTab === 'history' ? 'bg-surface-elevated text-fg-primary font-medium' : 'text-fg-tertiary hover:text-fg-secondary'}`}>
            {t('work:task.historyTab')}
          </button>
        </div>

        {/* Scrollable content area */}
        <div className="flex-1 min-h-0 relative">
        <div ref={scrollContainerRef} data-swipe-owner className="h-full overflow-y-auto overflow-x-hidden" onTouchStart={detailSwipe.onTouchStart} onTouchEnd={detailSwipe.onTouchEnd}>

          <div className={activeTab === 'activity' ? 'min-w-0 min-h-full' : 'hidden'}>
              {runError && (
                <div className="mx-4 mt-3 px-3 py-2 bg-red-500/10 border border-red-500/30 rounded-lg text-xs text-red-500">
                  <span className="font-medium">{t('work:task.failedToStart')}</span> {runError}
                </div>
              )}
              {/* 执行轮次与评审轮次合成一条时间线，各用各自编号，共用同一套渲染 */}
              <TaskExecutionLogs task={task} isRunning={task.status === 'in_progress'} authUser={authUser} agents={agents} reviewSessions={reviewSessions} />
          </div>

          <div className={activeTab === 'details' ? '' : 'hidden'}>
              {/* Description */}
              <div className="px-6 pt-4 pb-3 border-b border-border-default">
                {editingDesc ? (
                  <textarea
                    ref={descTextareaRef}
                    value={descDraft}
                    onChange={e => {
                      setDescDraft(e.target.value);
                      const el = e.target;
                      el.style.height = 'auto';
                      el.style.height = el.scrollHeight + 'px';
                    }}
                    onBlur={() => {
                      if (descDraft !== task.description) {
                        void doUpdate(() => api.tasks.update(task.id, { description: descDraft }));
                      }
                      setEditingDesc(false);
                    }}
                    onKeyDown={e => {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        setDescDraft(task.description);
                        setEditingDesc(false);
                      }
                    }}
                    className="w-full bg-transparent border border-brand-500/30 rounded-lg text-sm text-fg-primary focus:border-brand-500 outline-none resize-none -mx-2 px-2 -my-1 py-1"
                    placeholder={t('work:task.addDescription')}
                  />
                ) : (
                  <div
                    ref={descRef}
                    className="group relative cursor-pointer rounded-lg -mx-2 px-2 -my-1 py-1 hover:bg-surface-elevated/50 transition-colors"
                    onClick={(e) => { if ((e.target as HTMLElement).closest('a, button, [data-entity-link]')) return; descHeightRef.current = Math.max(descRef.current?.offsetHeight ?? 80, 60); setDescDraft(task.description); setEditingDesc(true); }}
                    role="button"
                    tabIndex={0}
                    onKeyDown={e => e.key === 'Enter' && (setDescDraft(task.description), setEditingDesc(true))}
                  >
                    {task.description ? (
                      <div>
                        <div className={isMobile && !descExpanded ? 'line-clamp-3' : ''}>
                          <MarkdownMessage content={task.description} className="text-sm text-fg-secondary leading-relaxed" />
                        </div>
                        {isMobile && task.description.length > 150 && (
                          <button onClick={(e) => { e.stopPropagation(); setDescExpanded(!descExpanded); }}
                            className="text-[11px] text-brand-500 mt-1 font-medium">
                            {descExpanded ? t('work:task.collapse') : t('common:showMore')}
                          </button>
                        )}
                      </div>
                    ) : (
                      <p className="text-sm text-fg-tertiary italic">{t('work:task.noDescription')}</p>
                    )}
                  </div>
                )}
              </div>

              {/* Context badges — project, requirement */}
              {(taskProject || taskRequirement) && (
                <div className="px-6 py-2.5 border-b border-border-default flex flex-wrap items-center gap-2">
                  {taskProject && (
                    <span
                      className={`flex items-center gap-1 text-[11px] px-2 py-0.5 bg-brand-500/10 text-brand-500 rounded-full ${onProjectClick ? 'cursor-pointer hover:bg-brand-500/20 transition-colors' : ''}`}
                      onClick={onProjectClick ? () => onProjectClick(taskProject.id) : undefined}
                      role={onProjectClick ? 'button' : undefined}
                      tabIndex={onProjectClick ? 0 : undefined}
                      onKeyDown={onProjectClick ? e => e.key === 'Enter' && onProjectClick(taskProject.id) : undefined}
                    >
                      <span className="text-[9px] text-brand-500/60">{t('work:task.projectLabel')}</span>
                      {taskProject.name}
                    </span>
                  )}
                  {taskRequirement && (
                    <span
                      className={`flex items-center gap-1 text-[11px] px-2 py-0.5 bg-brand-500/10 text-brand-500 rounded-full ${onReqClick ? 'cursor-pointer hover:bg-brand-500/20 transition-colors' : ''}`}
                      onClick={onReqClick ? () => onReqClick(taskRequirement) : undefined}
                      role={onReqClick ? 'button' : undefined}
                      tabIndex={onReqClick ? 0 : undefined}
                      onKeyDown={onReqClick ? e => e.key === 'Enter' && onReqClick(taskRequirement) : undefined}
                    >
                      <span className="text-[9px] text-brand-500/60">{t('work:task.requirementLabel')}</span>
                      {taskRequirement.title.length > 40 ? taskRequirement.title.slice(0, 40) + '…' : taskRequirement.title}
                    </span>
                  )}
                </div>
              )}

              {/* Dependencies — editable */}
              <div className="px-6 py-2.5 border-b border-border-default">
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider">{t('work:task.dependencies')}</span>
                </div>
                {task.blockedBy && task.blockedBy.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5 mb-2">
                    {task.blockedBy.map(blockerId => {
                      const blockerTask = allTasks.find(t => t.id === blockerId);
                      const blockerDone = blockerTask && (blockerTask.status === 'completed' || blockerTask.status === 'cancelled');
                      return (
                        <span key={blockerId} className={`inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-full ${blockerDone ? 'bg-green-500/10 text-green-600' : 'bg-amber-500/10 text-amber-600'}`}>
                          <span className="text-[9px]"><Icon name={blockerDone ? 'check' : 'hourglass'} size={10} className="inline-block align-[-0.125em]" /></span>
                          <span className={`font-mono ${blockerDone ? 'line-through opacity-60' : ''}`}>{blockerTask ? blockerTask.title.slice(0, 30) : blockerId.slice(-8)}</span>
                          {!isTerminal && (
                            <button
                              onClick={async () => {
                                const newBlockedBy = (task.blockedBy ?? []).filter(id => id !== blockerId);
                                await api.tasks.update(task.id, { blockedBy: newBlockedBy });
                                onRefresh();
                              }}
                              className="ml-0.5 text-current opacity-40 hover:opacity-100 transition-opacity"
                              title={t('work:task.removeDependency')}
                            ><Icon name="x" size={9} className="inline-block align-[-0.125em]" /></button>
                          )}
                        </span>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-[11px] text-fg-tertiary mb-2">{t('work:task.noDependencies')}</p>
                )}
                {needsHuman && (
                  <div className={`flex items-center gap-1.5 px-2.5 py-1.5 border rounded-lg text-xs mb-2 ${BLOCKED_TONE.hold.card} ${TONE.blocked.text}`}>
                    <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
                      <line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" />
                    </svg>
                    <span>{t('work:task.holdHint')}</span>
                  </div>
                )}
                {!isTerminal && (
                  <DependencySearchSelect
                    options={allTasks
                      .filter(t => t.id !== task.id && !(task.blockedBy ?? []).includes(t.id))
                      .map(t => ({ value: t.id, label: t.title, status: t.status }))}
                    placeholder={t('work:task.addDependency')}
                    noMatchesText={t('work:task.noMatches')}
                    itemSuffix={(o) => {
                      if (o.status === 'completed' || o.status === 'archived') return <span className="text-[9px] text-green-600 shrink-0"><Icon name="check" size={9} className="inline-block align-[-0.125em]" /></span>;
                      if (o.status === 'cancelled') return <span className="text-[9px] text-fg-tertiary shrink-0"><Icon name="x" size={9} className="inline-block align-[-0.125em]" /></span>;
                      return null;
                    }}
                    onSelect={async (depId) => {
                      if (!depId) return;
                      const newBlockedBy = [...(task.blockedBy ?? []), depId];
                      await api.tasks.update(task.id, { blockedBy: newBlockedBy });
                      onRefresh();
                    }}
                  />
                )}
              </div>

              {/* Editable fields — two label/control pairs per row on wide panels */}
              <div className="px-6 py-4 border-b border-border-default/60">
                <div className={ROW_GRID_2COL_CLS}>
                  <label className={ROW_LABEL_CLS}>{t('work:task.projectLabel')}</label>
                  <SearchableSelect
                    size="sm"
                    disabled={actionInFlight}
                    options={[{ value: '', label: t('work:task.noProject') }, ...projects.map(p => ({ value: p.id, label: p.name }))]}
                    value={task.projectId ?? ''}
                    onChange={v => void updateProject(v)}
                    placeholder={t('work:task.noProject')}
                    noMatchesText={t('work:task.noMatches')}
                  />

                  <label className={ROW_LABEL_CLS}>{t('work:task.requirementLabel')}</label>
                  <SearchableSelect
                    size="sm"
                    disabled={actionInFlight}
                    options={[{ value: '', label: t('work:task.noRequirement') }, ...requirements.filter(r => !task.projectId || r.projectId === task.projectId).map(r => ({ value: r.id, label: r.title }))]}
                    value={task.requirementId ?? ''}
                    onChange={v => doUpdate(() => api.tasks.update(task.id, { requirementId: v || null }))}
                    placeholder={t('work:task.noRequirement')}
                    noMatchesText={t('work:task.noMatches')}
                  />

                  <label className={ROW_LABEL_CLS}>{t('work:task.assignee')}</label>
                  <SearchableSelect
                    size="sm"
                    disabled={actionInFlight}
                    options={[{ value: '', label: t('work:task.unassigned') }, ...agents.map(a => ({ value: a.id, label: `${a.name} (${a.status})` }))]}
                    value={task.assignedAgentId ?? ''}
                    onChange={v => void assignAgent(v)}
                    placeholder={t('work:task.unassigned')}
                    noMatchesText={t('work:task.noMatches')}
                  />

                  <label className={ROW_LABEL_CLS}>{t('work:task.reviewer')}</label>
                  <SearchableSelect
                    size="sm"
                    disabled={actionInFlight}
                    options={[
                      ...users.map(u => ({ value: `human:${u.id}`, label: u.name })),
                      ...agents.map(a => ({ value: `agent:${a.id}`, label: `${a.name} (${a.status})` })),
                    ]}
                    value={`${task.reviewerType ?? 'agent'}:${task.reviewerId ?? ''}`}
                    onChange={val => {
                      if (!val) return;
                      const isHuman = val.startsWith('human:');
                      const id = val.replace(/^(human|agent):/, '');
                      if (id !== task.reviewerId || (isHuman ? 'human' : 'agent') !== (task.reviewerType ?? 'agent')) {
                        void doUpdate(() => api.tasks.update(task.id, { reviewerId: id, reviewerType: isHuman ? 'human' : 'agent' }));
                      }
                    }}
                    placeholder={t('work:task.selectReviewer')}
                    noMatchesText={t('work:task.noMatches')}
                  />

                  <label className={ROW_LABEL_CLS}>{t('work:task.priority')}</label>
                  <PriorityChips value={task.priority} onChange={v => void updatePriority(v)} />
                </div>
              </div>

              {/* Metadata */}
              <div className="px-6 py-3 border-b border-border-default/60 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-fg-tertiary">
                {task.createdBy && (
                  <span>{t('work:task.createdBy', { name: resolveActorName(task.createdBy, agents, users) ?? task.createdBy })}</span>
                )}
                {task.updatedBy && (
                  <span>{t('work:task.updatedBy', { name: resolveActorName(task.updatedBy, agents, users) ?? task.updatedBy })}</span>
                )}
                {task.createdAt && <span>{new Date(task.createdAt).toLocaleDateString()}</span>}
                {task.startedAt && <span>{t('work:task.started', { date: new Date(task.startedAt).toLocaleDateString() })}</span>}
                {task.updatedAt && <span>{t('work:task.updatedMeta', { date: new Date(task.updatedAt).toLocaleDateString() })}</span>}
                {task.projectId && (
                  <span className="font-mono text-blue-600/70">task/{task.id}</span>
                )}
                {(task.executionRound ?? 1) > 1 && (
                  <span className="text-amber-600">{t('work:task.executionRound', { n: task.executionRound })}</span>
                )}
              </div>

              <div className="px-6 py-4">
                <div className="flex items-center justify-between mb-3">
                  <span className="text-xs font-semibold text-fg-secondary uppercase tracking-wider">
                    {t('work:task.subtasks')} {subtasks.length > 0 && <span className="ml-1.5 text-fg-tertiary font-normal normal-case">{t('work:task.subtasksProgress', { done: completedCount, total: subtasks.length - cancelledCount })}{cancelledCount > 0 ? ` · ${cancelledCount} cancelled` : ''}</span>}
                  </span>
                  <div className="flex items-center gap-2">
                    {finishedCount > 0 && (
                      <button
                        onClick={() => setShowAllSubtasks(v => !v)}
                        className={`text-[10px] px-2 py-0.5 rounded-full border transition-colors ${showAllSubtasks ? 'bg-brand-500/15 text-brand-500 border-brand-500/30' : 'text-fg-tertiary border-border-default hover:text-fg-secondary'}`}
                      >
                        {showAllSubtasks ? t('work:task.hideCompleted') : t('work:task.showCompleted', { count: finishedCount })}
                      </button>
                    )}
                    <button onClick={() => setAddingSubtask(true)} className="text-xs text-brand-500 hover:text-brand-500 transition-colors">{t('work:task.addSubtask')}</button>
                  </div>
                </div>
                {(() => {
                  const visible = showAllSubtasks ? subtasks : subtasks.filter(s => s.status !== 'completed' && s.status !== 'cancelled');
                  return visible.length > 0 ? (
                    <div className="space-y-1.5 mb-3">
                      {visible.map(sub => (
                        <div key={sub.id} className={`group flex items-center gap-2.5 py-1.5 px-2 rounded-lg hover:bg-surface-elevated/50 transition-colors ${sub.status === 'cancelled' ? 'opacity-50' : ''}`}>
                          <button onClick={() => void toggleSubtask(sub)} className={`shrink-0 w-4 h-4 rounded border flex items-center justify-center transition-colors ${
                            sub.status === 'completed' ? 'bg-green-600 border-green-600 text-white'
                            : sub.status === 'cancelled' ? 'bg-gray-500 border-gray-500 text-white'
                            : 'border-gray-600 hover:border-brand-500'
                          }`}>
                            {sub.status === 'completed' && <svg className="w-2.5 h-2.5" viewBox="0 0 12 12" fill="none"><path d="M2 6l3 3 5-5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>}
                            {sub.status === 'cancelled' && <svg className="w-2.5 h-2.5" viewBox="0 0 12 12" fill="none"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>}
                          </button>
                          <span className={`flex-1 text-sm ${
                            sub.status === 'completed' ? 'line-through text-fg-tertiary'
                            : sub.status === 'cancelled' ? 'line-through text-fg-muted'
                            : 'text-fg-secondary'
                          }`}>{sub.title}</span>
                          <button onClick={() => setPendingDelete(sub)} className="shrink-0 opacity-0 group-hover:opacity-100 text-fg-tertiary hover:text-red-500 transition-all text-xs"><Icon name="x" size={11} /></button>
                        </div>
                      ))}
                    </div>
                  ) : null;
                })()}
                {subtasks.length === 0 && !addingSubtask && <div className="text-xs text-fg-tertiary text-center py-4">{t('work:task.noSubtasksYet')}</div>}
                {addingSubtask && (
                  <div className="flex gap-2 mt-2">
                    <input autoFocus value={newSubtask} onChange={e => setNewSubtask(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') void addSubtask(); if (e.key === 'Escape') { setAddingSubtask(false); setNewSubtask(''); } }}
                      placeholder={t('work:task.subtaskTitlePlaceholder')} className="flex-1 px-3 py-1.5 bg-surface-elevated border border-border-default rounded-lg text-sm focus:border-brand-500 outline-none" />
                    <button onClick={() => void addSubtask()} className="px-3 py-1.5 bg-brand-600 hover:bg-brand-500 text-on-brand text-xs rounded-lg">{t('work:task.add')}</button>
                    <button onClick={() => { setAddingSubtask(false); setNewSubtask(''); }} className="px-3 py-1.5 border border-border-default text-xs rounded-lg hover:bg-surface-elevated">{t('common:cancel')}</button>
                  </div>
                )}
                {/* Deliverables preview — latest 3 (newest first) */}
                {(() => {
                  const validDeliverables = unifiedDeliverables.filter(
                    d => typeof d.reference === 'string' && d.reference.length > 0
                  );
                  if (validDeliverables.length === 0) return null;
                  const typeColors: Record<string, string> = {
                    file: 'bg-blue-500/15 text-blue-600',
                    document: 'bg-blue-500/15 text-blue-600',
                    report: 'bg-brand-500/15 text-brand-500',
                    directory: 'bg-green-500/15 text-green-600',
                    url: 'bg-brand-500/15 text-brand-500',
                    text: 'bg-gray-500/15 text-fg-secondary',
                  };
                  const latest3 = validDeliverables.slice(0, 3);
                  return (
                    <div className="mt-5">
                      <div className="flex items-center justify-between mb-2">
                        <p className="text-xs font-semibold text-fg-tertiary uppercase tracking-wider">{t('work:task.deliverablesCount', { count: validDeliverables.length })}</p>
                        {validDeliverables.length > 3 && (
                          <button onClick={() => switchTab('deliverables')} className="text-[10px] text-brand-500 hover:text-brand-500">{t('work:task.viewAll')}</button>
                        )}
                      </div>
                      <div className="space-y-1.5">
                        {latest3.map((d) => {
                          const isUrl = /^https?:\/\//i.test(d.reference);
                          const fileName = isUrl ? (d.summary || d.reference) : (d.reference.split('/').pop() ?? d.reference);
                          return (
                            <div key={d.id} className="flex items-start gap-2.5 bg-surface-elevated/60 rounded-lg px-3 py-2 group hover:bg-surface-elevated/80 transition-colors">
                              <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium shrink-0 mt-0.5 ${typeColors[d.type] ?? 'bg-gray-500/15 text-fg-secondary'}`}>{d.type}</span>
                              <div className="flex-1 min-w-0">
                                {isUrl ? (
                                  <a
                                    href={d.reference}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-sm text-brand-500 hover:text-brand-500 font-medium truncate block max-w-full text-left hover:underline"
                                    title={d.reference}
                                  >
                                    {fileName} <svg className="w-3 h-3 inline -mt-0.5 ml-0.5 opacity-60" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6.5v3a.5.5 0 0 1-.5.5h-6a.5.5 0 0 1-.5-.5v-6A.5.5 0 0 1 2.5 3H6"/><path d="M7 2h3v3"/><path d="M5 7 10 2"/></svg>
                                  </a>
                                ) : (
                                  <button
                                    onClick={() => setPreviewFile(d.reference)}
                                    className="text-sm text-brand-500 hover:text-brand-500 font-medium truncate block max-w-full text-left hover:underline"
                                    title={d.reference}
                                  >
                                    {fileName}
                                  </button>
                                )}
                                {d.summary && !isUrl && <p className="text-[11px] text-fg-secondary mt-0.5 line-clamp-2">{d.summary}</p>}
                                <p className="text-[10px] text-fg-tertiary font-mono truncate mt-0.5">{d.reference}</p>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}
                {/* Unified Activity & Comments — notes + comments chronologically */}
                <TaskActivitySection task={task} agents={agents} users={users} authUser={authUser} />
              </div>
          </div>

          {/* Deliverables tab — full paginated list (newest first) */}
          <div className={activeTab === 'history' ? '' : 'hidden'}>
            <StatusHistoryTimeline entityType="task" entityId={task.id} statusLabel={(s) => taskStatusBadges[s]?.label ?? s} />
          </div>


          <div className={activeTab === 'deliverables' ? 'px-6 py-4' : 'hidden'}>
              {/*
                C9-C：「完成依据」——放在交付物 tab 里，不放 tab 上方。
                理由（Owner 2026-11-15）：「凭什么说做完了」与「交付了什么」是同一个问题，
                悬在所有 tab 顶上等于让每个页面都背着一块取证件；它不是导航，是这一页的内容。
                并且**没有证据就不渲染**：空盒子不传递信息（阶段徽章已经会说「缺证据」），
                真缺证据时该看见的是徽章，不是一块点开才知为空的折叠加。
              */}
              {(task.evidence?.length ?? 0) > 0 && (
                <EvidenceFold
                  evidence={task.evidence ?? []}
                  nameOf={(id) => agents.find(a => a.id === id)?.name}
                  onOpenSource={(ref) => {
                    if (ref.startsWith('dlv_')) {
                      navBus.navigate(PAGE.DELIVERABLES, { openDeliverable: ref });
                      return;
                    }
                    // 评论 / decision / 其它指针：回到本页的活动区（它就在同一屏里）。
                    document.getElementById('task-activity')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  }}
                />
              )}
              {(() => {
                const validDeliverables = unifiedDeliverables.filter(
                  d => typeof d.reference === 'string' && d.reference.length > 0
                );
                if (validDeliverables.length === 0) return <div className="flex items-center justify-center py-12 text-xs text-fg-tertiary">{t('work:task.noDeliverablesYet')}</div>;
                const typeColors: Record<string, string> = {
                  file: 'bg-blue-500/15 text-blue-600',
                  document: 'bg-blue-500/15 text-blue-600',
                  report: 'bg-brand-500/15 text-brand-500',
                  directory: 'bg-green-500/15 text-green-600',
                  url: 'bg-brand-500/15 text-brand-500',
                  text: 'bg-gray-500/15 text-fg-secondary',
                };
                const totalPages = Math.ceil(validDeliverables.length / PAGE_SIZE);
                const paged = validDeliverables.slice((deliverablesPage - 1) * PAGE_SIZE, deliverablesPage * PAGE_SIZE);
                return (
                  <>
                    <div className="flex items-center justify-between mb-3">
                      <p className="text-xs font-semibold text-fg-tertiary uppercase tracking-wider">{t('work:task.deliverablesCount', { count: validDeliverables.length })}</p>
                      {totalPages > 1 && (
                        <div className="flex items-center gap-1.5 text-[10px] text-fg-tertiary">
                          <button disabled={deliverablesPage <= 1} onClick={() => setDeliverablesPage(p => p - 1)} className="px-1.5 py-0.5 rounded bg-surface-elevated hover:bg-surface-overlay disabled:opacity-30">‹</button>
                          <span>{deliverablesPage}/{totalPages}</span>
                          <button disabled={deliverablesPage >= totalPages} onClick={() => setDeliverablesPage(p => p + 1)} className="px-1.5 py-0.5 rounded bg-surface-elevated hover:bg-surface-overlay disabled:opacity-30">›</button>
                        </div>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      {paged.map((d) => {
                        const isUrl = /^https?:\/\//i.test(d.reference);
                        const fileName = isUrl ? (d.summary || d.reference) : (d.reference.split('/').pop() ?? d.reference);
                        return (
                          <div key={d.id} className="flex items-start gap-2.5 bg-surface-elevated/60 rounded-lg px-3 py-2 group hover:bg-surface-elevated/80 transition-colors">
                            <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium shrink-0 mt-0.5 ${typeColors[d.type] ?? 'bg-gray-500/15 text-fg-secondary'}`}>{d.type}</span>
                            <div className="flex-1 min-w-0">
                              {isUrl ? (
                                <a
                                  href={d.reference}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="text-sm text-brand-500 hover:text-brand-500 font-medium truncate block max-w-full text-left hover:underline"
                                  title={d.reference}
                                >
                                  {fileName} <svg className="w-3 h-3 inline -mt-0.5 ml-0.5 opacity-60" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6.5v3a.5.5 0 0 1-.5.5h-6a.5.5 0 0 1-.5-.5v-6A.5.5 0 0 1 2.5 3H6"/><path d="M7 2h3v3"/><path d="M5 7 10 2"/></svg>
                                </a>
                              ) : (
                                <button
                                  onClick={() => setPreviewFile(d.reference)}
                                  className="text-sm text-brand-500 hover:text-brand-500 font-medium truncate block max-w-full text-left hover:underline"
                                  title={d.reference}
                                >
                                  {fileName}
                                </button>
                              )}
                              {d.summary && !isUrl && <p className="text-[11px] text-fg-secondary mt-0.5 line-clamp-2">{d.summary}</p>}
                              <p className="text-[10px] text-fg-tertiary font-mono truncate mt-0.5">{d.reference}</p>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </>
                );
              })()}
          </div>
        </div>
        {/* Floating scroll buttons — both bottom-right, fixed positions */}
        {scrollState !== 'none' && scrollState !== 'top' && (
          <button
            onClick={() => scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}
            className="absolute bottom-36 right-4 md:bottom-28 md:right-3 z-10 w-12 h-12 md:w-8 md:h-8 rounded-full bg-brand-500 md:bg-brand-600/90 border border-brand-400/60 shadow-xl shadow-brand-500/30 md:shadow-lg md:shadow-brand-500/20 flex items-center justify-center text-on-brand hover:bg-brand-400 transition-colors backdrop-blur-sm"
            title={t('work:task.scrollToTop')}
          >
            <svg className="w-6 h-6 md:w-4 md:h-4" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M14.77 12.79a.75.75 0 01-1.06-.02L10 8.832l-3.71 3.938a.75.75 0 11-1.08-1.04l4.25-4.5a.75.75 0 011.08 0l4.25 4.5a.75.75 0 01-.02 1.06z" clipRule="evenodd" /></svg>
          </button>
        )}
        {scrollState !== 'none' && scrollState !== 'bottom' && (
          <button
            onClick={() => { const el = scrollContainerRef.current; if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }); }}
            className="absolute bottom-22 right-4 md:bottom-18 md:right-3 z-10 w-12 h-12 md:w-8 md:h-8 rounded-full bg-brand-500 md:bg-brand-600/90 border border-brand-400/60 shadow-xl shadow-brand-500/30 md:shadow-lg md:shadow-brand-500/20 flex items-center justify-center text-on-brand hover:bg-brand-400 transition-colors backdrop-blur-sm"
            title={t('work:task.scrollToBottom')}
          >
            <svg className="w-6 h-6 md:w-4 md:h-4" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" /></svg>
          </button>
        )}
        </div>

        {/* Schedule info banner */}
        {isScheduled && task.scheduleConfig && (
          <div className={`mx-6 mt-3 mb-0 px-4 py-2.5 rounded-lg border text-xs ${schedPaused ? 'bg-amber-500/5 border-amber-500/20' : 'bg-brand-500/5 border-brand-500/20'} ${!isRunning && !editingSchedule && !task.scheduleConfig.runAt ? 'cursor-pointer hover:border-brand-500/40 transition-colors' : ''}`}
            onClick={() => {
              if (isRunning || editingSchedule || task.scheduleConfig?.runAt) return;
              setScheduleDraft(draftFromScheduleConfig(task.scheduleConfig));
              setEditingSchedule(true);
            }}>
            <div className="flex items-center gap-2 flex-wrap">
              <span className={schedPaused ? 'text-amber-600' : 'text-brand-500'}>
                {schedPaused ? t('work:task.schedulePaused') : <><svg className="w-3.5 h-3.5 inline -mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.3"/></svg> {t('work:task.scheduled')}</>}
              </span>
              <span className="text-fg-tertiary">·</span>
              <span className="text-fg-secondary">
                {task.scheduleConfig.every ? t('work:task.scheduleEvery', { interval: task.scheduleConfig.every }) : task.scheduleConfig.cron ? t('work:task.scheduleCron', { expr: task.scheduleConfig.cron }) : task.scheduleConfig.runAt ? t('work:task.scheduleOneShot') : t('work:task.scheduleNA')}
              </span>
              {!schedPaused && task.scheduleConfig.nextRunAt && (
                <>
                  <span className="text-fg-tertiary">·</span>
                  <span className="text-fg-secondary">{t('work:task.scheduleNext', { when: (() => {
                    const diff = new Date(task.scheduleConfig!.nextRunAt!).getTime() - Date.now();
                    if (diff <= 0) return t('work:task.scheduleDueNow');
                    const m = Math.floor(diff / 60000);
                    if (m < 60) return t('work:task.scheduleInMinutes', { count: m });
                    const h = Math.floor(m / 60);
                    return h < 24 ? t('work:task.scheduleInHoursMinutes', { h, m: m % 60 }) : t('work:task.scheduleInDaysHours', { d: Math.floor(h / 24), h: h % 24 });
                  })() })}</span>
                </>
              )}
              {!isRunning && !editingSchedule && !task.scheduleConfig.runAt && (
                <svg className="w-3 h-3 text-brand-500 ml-auto shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
              )}
            </div>
            {editingSchedule && scheduleDraft ? (
              <div className="mt-2 pt-2 border-t border-border-default/50 space-y-2" onClick={e => e.stopPropagation()}>
                <TaskScheduleFields value={scheduleDraft} onChange={setScheduleDraft} compact />
                <div className="flex items-center gap-2 pt-1">
                  <button onClick={async () => {
                    await doUpdate(() => api.tasks.updateSchedule(task.id, draftToScheduleConfig(scheduleDraft)));
                    setEditingSchedule(false);
                  }} disabled={actionInFlight} className="px-3 py-1 text-xs bg-brand-600 hover:bg-brand-500 rounded-lg text-on-brand disabled:opacity-50">{t('common:save')}</button>
                  <button onClick={() => setEditingSchedule(false)} className="px-3 py-1 text-xs text-fg-secondary hover:text-fg-primary">{t('common:cancel')}</button>
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-2 mt-1 text-fg-tertiary">
                <span>{t('work:task.scheduleRuns', { current: task.scheduleConfig.currentRuns ?? 0, max: task.scheduleConfig.maxRuns && task.scheduleConfig.maxRuns > 0 ? t('work:task.scheduleRunsMax', { max: task.scheduleConfig.maxRuns }) : '' })}</span>
                {task.scheduleConfig.lastRunAt && (
                  <>
                    <span>·</span>
                    <span>{t('work:task.scheduleLast', { when: (() => {
                      const diff = Date.now() - new Date(task.scheduleConfig!.lastRunAt!).getTime();
                      const m = Math.floor(diff / 60000);
                      if (m < 1) return t('work:task.noteTimeJustNow');
                      if (m < 60) return t('work:task.noteTimeMinutes', { count: m });
                      const h = Math.floor(m / 60);
                      return h < 24 ? t('work:task.noteTimeHours', { count: h }) : t('work:task.noteTimeDays', { count: Math.floor(h / 24) });
                    })() })}</span>
                  </>
                )}
              </div>
            )}
          </div>
        )}

        {task.status === 'review' && activeReviewSession(reviewSessions) && (() => {
          const s = activeReviewSession(reviewSessions)!;
          // 人类评审人：没有回合在跑，只是「在等人」。原文案「X 正在评审」会把「等待」
          // 说成「进行中」，脉冲小点也误导。两种对象分开表达。
          const waitingOnHuman = s.reviewerType === 'human';
          return (
          <div className="mx-6 mt-3 flex items-start gap-2.5 rounded-lg border border-purple-500/30 bg-purple-500/8 px-3 py-2">
            <span className={`mt-1 w-1.5 h-1.5 shrink-0 rounded-full bg-purple-400${waitingOnHuman ? '' : ' animate-pulse'}`} />
            <div className="min-w-0 flex-1 text-xs text-fg-primary">
              {s.reviewerName
                ? (waitingOnHuman
                    ? t('work:task.reviewWaitingFor', { name: s.reviewerName })
                    : t('work:task.reviewInProgressBy', { agent: s.reviewerName }))
                : t('work:task.reviewInProgress')}
            </div>
            <button onClick={() => switchTab('activity')} className="shrink-0 rounded-md border border-purple-500/30 px-2 py-1 text-[11px] font-medium text-purple-400 hover:bg-purple-500/10 transition-colors">{t('work:task.reviewViewSession')}</button>
          </div>
          );
        })()}

        {/* Actions */}
        <div className="px-6 py-4 border-t border-border-default flex items-center justify-between gap-2">
          <div className="flex gap-2 flex-wrap">
            {/* ── Approve / Start Execution (pending) ── */}
            {task.status === 'pending' && (
              <>
                <button onClick={() => {
                  if (isScheduled) { setScheduleApproveModal(true); return; }
                  void doUpdate(() => api.tasks.approve(task.id));
                }} disabled={actionInFlight} className="px-3 py-1.5 text-xs bg-green-600 hover:bg-green-500 rounded-lg text-white disabled:opacity-50">
                  {task.createdBy && !task.createdBy.startsWith('agt_') ? t('work:task.startExecution') : t('work:task.approve')}
                </button>
                {task.createdBy && !task.createdBy.startsWith('agt_') ? (
                  <button onClick={async () => {
                    const { count } = await api.tasks.getDependentCount(task.id);
                    setCancelConfirm({ dependentCount: count });
                  }} disabled={actionInFlight} className="px-3 py-1.5 text-xs text-red-500 border border-red-500/30 rounded-lg hover:bg-red-500/10 disabled:opacity-50">{t('work:task.cancelTask')}</button>
                ) : (
                  <button onClick={() => setRejectConfirm(true)} disabled={actionInFlight} className="px-3 py-1.5 text-xs text-red-500 border border-red-500/30 rounded-lg hover:bg-red-500/10 disabled:opacity-50">{t('work:task.reject')}</button>
                )}
              </>
            )}
            {/* ── Review actions ── */}
            {task.status === 'review' && (
              <>
                <button onClick={() => void doUpdate(() => api.tasks.accept(task.id, authUser?.id))} disabled={actionInFlight} className="px-3 py-1.5 text-xs bg-green-600 hover:bg-green-500 rounded-lg text-white disabled:opacity-50">{t('work:task.approveCheck')}</button>
                {!showRevision ? (
                  <button onClick={() => setShowRevision(true)} disabled={actionInFlight} className="px-3 py-1.5 text-xs bg-amber-600 hover:bg-amber-500 rounded-lg text-white disabled:opacity-50">{t('work:task.requestRevision')}</button>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <input type="text" value={revisionReason} onChange={e => setRevisionReason(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter' && revisionReason.trim()) { void doUpdate(() => api.tasks.revision(task.id, revisionReason.trim(), authUser?.id)); setShowRevision(false); setRevisionReason(''); } }}
                      placeholder={t('work:task.revisionReasonPlaceholder')} autoFocus
                      className="px-2 py-1 text-xs bg-surface-elevated border border-amber-500/40 rounded-lg text-fg-primary focus:border-amber-400 outline-none w-48" />
                    <button onClick={() => { void doUpdate(() => api.tasks.revision(task.id, revisionReason.trim() || t('work:task.revisionsNeededDefault'), authUser?.id)); setShowRevision(false); setRevisionReason(''); }}
                      disabled={actionInFlight} className="px-2.5 py-1 text-xs bg-amber-600 hover:bg-amber-500 rounded-lg text-white disabled:opacity-50">{t('common:send')}</button>
                    <button onClick={() => { setShowRevision(false); setRevisionReason(''); }}
                      className="px-1.5 py-1 text-xs text-fg-secondary hover:text-fg-primary"><Icon name="x" size={11} /></button>
                  </div>
                )}
              </>
            )}
            {/* ── Execution controls (in_progress / blocked / failed) ── */}
            {isRunning && (
              <>
                <button onClick={() => void pauseTask()} disabled={actionInFlight} className="px-3 py-1.5 text-xs border border-amber-500/30 text-amber-600 rounded-lg hover:bg-amber-500/10 disabled:opacity-50 flex items-center gap-1">
                  <svg className="w-3 h-3" viewBox="0 0 12 12" fill="currentColor"><rect x="2" y="1.5" width="3" height="9" rx="0.5"/><rect x="7" y="1.5" width="3" height="9" rx="0.5"/></svg>{t('work:task.pause')}
                </button>
                <button onClick={() => void retryFresh()} disabled={actionInFlight} className="px-3 py-1.5 text-xs border border-blue-500/30 text-blue-600 rounded-lg hover:bg-blue-500/10 disabled:opacity-50 flex items-center gap-1">
                  <svg className="w-3 h-3" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M1.5 6a4.5 4.5 0 1 1 1.3 3.2" strokeLinecap="round"/><path d="M1 3.5V6h2.5" strokeLinecap="round" strokeLinejoin="round"/></svg>{t('work:task.retry')}
                </button>
              </>
            )}
            {isBlocked && (
              <button onClick={() => void resumeTask()} disabled={actionInFlight} className="px-3 py-1.5 text-xs bg-green-600 hover:bg-green-500 rounded-lg text-white disabled:opacity-50 flex items-center gap-1">
                {actionInFlight ? <>{t('work:task.resuming')}</> : <><svg className="w-3 h-3" viewBox="0 0 12 12" fill="currentColor"><path d="M3 1.5v9l7-4.5-7-4.5z" /></svg>{t('work:task.resume')}</>}
              </button>
            )}
            {/* ── Failed: Retry (fresh) + Continue (keep context) — not for scheduled tasks ── */}
            {isFailed && !isScheduled && (
              <>
                <button onClick={() => void retryFresh()} disabled={actionInFlight} className="px-3 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 rounded-lg text-white disabled:opacity-50 flex items-center gap-1">
                  <svg className="w-3 h-3" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M1.5 6a4.5 4.5 0 1 1 1.3 3.2" strokeLinecap="round"/><path d="M1 3.5V6h2.5" strokeLinecap="round" strokeLinejoin="round"/></svg>{t('work:task.retry')}
                </button>
                <button onClick={() => void reopenTask()} disabled={actionInFlight} className="px-3 py-1.5 text-xs bg-green-600 hover:bg-green-500 rounded-lg text-white disabled:opacity-50 flex items-center gap-1">
                  <svg className="w-3 h-3" viewBox="0 0 12 12" fill="currentColor"><path d="M3 1.5v9l7-4.5-7-4.5z" /></svg>{t('work:task.continueTask')}
                </button>
              </>
            )}
            {/* ── Scheduled task: Run Now / Schedule controls ── */}
            {isScheduled && (isCompleted || isFailed || isCancelled) && !isArchived && (
              <button onClick={() => void runScheduledNow()} disabled={actionInFlight} className="px-3 py-1.5 text-xs bg-brand-600 hover:bg-brand-500 rounded-lg text-on-brand disabled:opacity-50 flex items-center gap-1.5">
                {actionInFlight ? <>{t('work:task.running')}</> : <><svg className="w-3 h-3" viewBox="0 0 12 12" fill="currentColor"><path d="M3 1.5v9l7-4.5-7-4.5z" /></svg>{t('work:task.runNow')}</>}
              </button>
            )}
            {isScheduled && !isRunning && !isArchived && !isRejected && (
              schedPaused
                ? <button onClick={() => void doUpdate(() => api.tasks.resumeSchedule(task.id))} disabled={actionInFlight} className="px-3 py-1.5 text-xs bg-green-600 hover:bg-green-500 rounded-lg text-white disabled:opacity-50">{t('work:task.resumeSchedule')}</button>
                : <button onClick={() => void doUpdate(() => api.tasks.pauseSchedule(task.id))} disabled={actionInFlight} className="px-3 py-1.5 text-xs border border-amber-500/30 text-amber-600 rounded-lg hover:bg-amber-500/10 disabled:opacity-50">{t('work:task.pauseSchedule')}</button>
            )}
            {/* ── Archive (all archivable terminal states) — requires confirmation ── */}
            {(isCompleted || isFailed || isRejected || isCancelled) && (
              <button onClick={() => setArchiveConfirm(true)} disabled={actionInFlight} className="px-3 py-1.5 text-xs bg-gray-600 hover:bg-gray-500 rounded-lg text-white disabled:opacity-50">{t('work:task.archive')}</button>
            )}
            {/* ── Reopen (completed standard task only) ── */}
            {isCompleted && !isScheduled && (
              <button onClick={() => void reopenTask()} disabled={actionInFlight} className="px-3 py-1.5 text-xs border border-border-default hover:bg-surface-elevated rounded-lg text-fg-secondary disabled:opacity-50">{t('work:task.reopen')}</button>
            )}
            {/* ── Cancel (non-terminal, non-pending) — always requires confirmation ── */}
            {!isTerminal && task.status !== 'pending' && (
              <button onClick={async () => {
                const { count } = await api.tasks.getDependentCount(task.id);
                setCancelConfirm({ dependentCount: count });
              }} disabled={actionInFlight} className="px-3 py-1.5 text-xs text-red-500 border border-red-500/30 rounded-lg hover:bg-red-500/10 disabled:opacity-50">{t('work:task.cancelTask')}</button>
            )}
          </div>
        </div>

      {pendingDelete && <ConfirmModal title={t('work:task.deleteSubtaskTitle', { title: pendingDelete.title })} message={t('work:task.deleteSubtaskMessage')} confirmLabel={t('common:delete')} onConfirm={() => void deleteSubtask(pendingDelete)} onCancel={() => setPendingDelete(null)} />}
      {rejectConfirm && (
        <ConfirmModal
          title={t('work:task.rejectConfirmTitle')}
          message={t('work:task.rejectConfirmMessage')}
          confirmLabel={t('work:task.reject')}
          onConfirm={() => { setRejectConfirm(false); void doUpdate(() => api.tasks.reject(task.id)); }}
          onCancel={() => setRejectConfirm(false)}
        />
      )}
      {archiveConfirm && (
        <ConfirmModal
          title={t('work:task.archiveConfirmTitle')}
          message={isScheduled ? t('work:task.archiveScheduledConfirmMessage') : t('work:task.archiveConfirmMessage')}
          confirmLabel={t('work:task.archive')}
          onConfirm={() => { setArchiveConfirm(false); void doUpdate(() => api.tasks.archive(task.id)); }}
          onCancel={() => setArchiveConfirm(false)}
        />
      )}
      {cancelConfirm && cancelConfirm.dependentCount > 0 ? (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-[60]" onClick={() => setCancelConfirm(null)}>
          <div className="bg-surface-secondary border border-border-default rounded-xl p-6 max-w-md w-full shadow-2xl" onClick={e => e.stopPropagation()}>
            <h3 className="text-base font-semibold text-fg-primary mb-2">{t('work:task.cancelTaskModalTitle')}</h3>
            <p className="text-sm text-fg-secondary mb-4">
              {isScheduled && <><span className="block mb-1 text-amber-600">{t('work:task.cancelScheduledConfirmMessage')}</span></>}
              {t('work:task.cancelTaskDependent', { count: cancelConfirm.dependentCount })}
            </p>
            <div className="flex flex-col gap-2">
              <button onClick={() => { setCancelConfirm(null); void doUpdate(() => api.tasks.cancel(task.id, false)); }}
                className="w-full px-4 py-2.5 text-sm bg-surface-elevated border border-border-default rounded-lg hover:bg-surface-overlay text-fg-primary text-left">
                <span className="font-medium">{t('work:task.cancelTaskOnly')}</span>
                <span className="block text-xs text-fg-tertiary mt-0.5">{t('work:task.cancelTaskOnlyHint')}</span>
              </button>
              <button onClick={() => { setCancelConfirm(null); void doUpdate(() => api.tasks.cancel(task.id, true)); }}
                className="w-full px-4 py-2.5 text-sm bg-red-500/10 border border-red-500/30 rounded-lg hover:bg-red-500/20 text-red-500 text-left">
                <span className="font-medium">{t('work:task.cancelWithDependents')}</span>
                <span className="block text-xs text-red-500/70 mt-0.5">{t('work:task.cancelWithDependentsHint', { count: cancelConfirm.dependentCount })}</span>
              </button>
              <button onClick={() => setCancelConfirm(null)} className="w-full px-4 py-2 text-sm text-fg-tertiary hover:text-fg-secondary">
                {t('work:task.keepTaskRunning')}
              </button>
            </div>
          </div>
        </div>
      ) : cancelConfirm && (
        <ConfirmModal
          title={t('work:task.cancelTaskModalTitle')}
          message={isScheduled ? t('work:task.cancelScheduledConfirmMessage') : t('work:task.cancelConfirmMessage')}
          confirmLabel={t('work:task.cancelTask')}
          onConfirm={() => { setCancelConfirm(null); void doUpdate(() => api.tasks.cancel(task.id)); }}
          onCancel={() => setCancelConfirm(null)}
        />
      )}
      {previewFile && <FilePreviewModal filePath={previewFile} onClose={() => setPreviewFile(null)} onOpenExternal={() => {
        setPreviewFile(null);
        api.deliverables.search({ taskId: task.id, limit: 100 }).then(({ results }) => {
          const match = results.find(d => d.reference === previewFile);
          if (match) navBus.navigate(PAGE.DELIVERABLES, { openDeliverable: match.id });
          else navBus.navigate(PAGE.DELIVERABLES);
        }).catch(() => navBus.navigate(PAGE.DELIVERABLES));
      }} />}
      {scheduleApproveModal && task.scheduleConfig && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-[60]" onClick={() => setScheduleApproveModal(false)}>
          <div className="bg-surface-secondary border border-border-default rounded-xl p-6 w-[380px] shadow-2xl" onClick={e => e.stopPropagation()}>
            <h3 className="font-semibold text-base mb-2">{t('work:task.scheduleApproveTitle')}</h3>
            <p className="text-sm text-fg-secondary mb-5 leading-relaxed">{t('work:task.scheduleApproveDesc', {
              schedule: task.scheduleConfig.cron
                ? `Cron: ${task.scheduleConfig.cron}`
                : task.scheduleConfig.every
                  ? t('work:task.scheduleEvery', { interval: task.scheduleConfig.every })
                  : '',
              nextRun: task.scheduleConfig.nextRunAt
                ? new Date(task.scheduleConfig.nextRunAt).toLocaleString()
                : t('work:task.scheduleNA'),
            })}</p>
            <div className="flex flex-col gap-2">
              <button
                disabled={actionInFlight}
                onClick={() => { setScheduleApproveModal(false); void doUpdate(() => api.tasks.approve(task.id, true)); }}
                className="w-full px-4 py-2.5 text-sm bg-green-600 hover:bg-green-500 text-white rounded-lg font-medium transition-colors disabled:opacity-50"
              >
                {t('work:task.scheduleApproveRunNow')}
              </button>
              <button
                disabled={actionInFlight}
                onClick={() => { setScheduleApproveModal(false); void doUpdate(() => api.tasks.approve(task.id, false)); }}
                className="w-full px-4 py-2.5 text-sm bg-brand-600 hover:bg-brand-500 text-on-brand rounded-lg font-medium transition-colors disabled:opacity-50"
              >
                {t('work:task.scheduleApproveWait')}
              </button>
              <button onClick={() => setScheduleApproveModal(false)} className="w-full px-4 py-2 text-sm text-fg-tertiary hover:text-fg-secondary">
                {t('common:cancel')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Project Status Chip ──────────────────────────────────────────────────────

/**
 * Owner 2026-12-22: the project status lives in the detail surface's TITLE ROW
 * (modal / panel header), right-aligned — ONE chip, alternatives in a popover.
 * Extracted from ProjectSettingsPanel so both mount points share one definition.
 */
function ProjectStatusChip({ project, onUpdateProject, onRefresh }: {
  project: ProjectInfo;
  onUpdateProject: (data: Partial<ProjectInfo>) => Promise<void>;
  onRefresh: () => void;
}) {
  const { t } = useTranslation(['work', 'common']);
  const [statusMenuOpen, setStatusMenuOpen] = useState(false);
  const [statusUpdating, setStatusUpdating] = useState(false);
  const PROJECT_STATUSES: Array<{ value: string; label: string; desc: string }> = [
    { value: 'active', label: t('work:project.statusActive'), desc: t('work:project.statusActiveDesc') },
    { value: 'paused', label: t('work:project.statusPaused'), desc: t('work:project.statusPausedDesc') },
    { value: 'archived', label: t('work:project.statusArchived'), desc: t('work:project.statusArchivedDesc') },
  ];

  const handleStatusChange = async (newStatus: string) => {
    setStatusMenuOpen(false);
    if (newStatus === project.status) return;
    setStatusUpdating(true);
    try {
      await onUpdateProject({ status: newStatus } as Partial<ProjectInfo>);
      onRefresh();
    } finally { setStatusUpdating(false); }
  };

  return (
    <div className="relative shrink-0">
      <button
        type="button"
        disabled={statusUpdating}
        onClick={() => setStatusMenuOpen(v => !v)}
        className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium transition-colors ${
          project.status === 'active' ? 'bg-green-500/15 text-green-600 hover:ring-1 hover:ring-green-500/30'
            : project.status === 'paused' ? 'bg-amber-500/15 text-amber-600 hover:ring-1 hover:ring-amber-500/30'
            : 'bg-gray-500/15 text-fg-tertiary hover:ring-1 hover:ring-gray-500/30'
        } ${statusUpdating ? 'opacity-50' : ''}`}
        title={t('work:project.projectStatusHeading')}
      >
        <span className={`w-1.5 h-1.5 rounded-full ${
          project.status === 'active' ? 'bg-green-500' : project.status === 'paused' ? 'bg-amber-500' : 'bg-gray-500'
        }`} />
        {PROJECT_STATUSES.find(s => s.value === project.status)?.label ?? project.status}
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="6 9 12 15 18 9" /></svg>
      </button>
      {statusMenuOpen && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setStatusMenuOpen(false)} />
          <div className="absolute top-full right-0 mt-1.5 w-56 bg-surface-overlay border border-border-default rounded-lg shadow-xl z-50 py-1">
            {PROJECT_STATUSES.map(s => (
              <button
                key={s.value}
                disabled={statusUpdating}
                onClick={() => void handleStatusChange(s.value)}
                className={`w-full text-left px-3 py-2 transition-colors ${
                  project.status === s.value ? 'bg-surface-elevated' : 'hover:bg-surface-elevated/60'
                }`}
              >
                <div className="text-[11px] font-medium text-fg-primary">{s.label}</div>
                <div className="text-[10px] text-fg-tertiary mt-0.5">{s.desc}</div>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

// ─── Project Settings Panel ─────────────────────────────────────────────────────

function ProjectSettingsPanel({ project, tasks, requirements, onDeleteProject, onUpdateProject, onRefresh, milestoneSlot }: {
  project: ProjectInfo;
  tasks: TaskInfo[];
  requirements: RequirementInfo[];
  agents?: AgentInfo[];
  onDeleteProject: () => void;
  onUpdateProject: (data: Partial<ProjectInfo>) => Promise<void>;
  onRefresh: () => void;
  /** Milestones card, rendered when the caller supplies one (right panel only). */
  milestoneSlot?: ReactNode;
}) {
  const projTasks = useMemo(() => tasks.filter(t => t.projectId === project.id), [tasks, project.id]);
  const projReqs = useMemo(() => requirements.filter(r => r.projectId === project.id), [requirements, project.id]);
  /** Project-wide counts — only for statements about the whole project (e.g. delete confirm). */
  const projectStats = useMemo(() => ({ tasks: projTasks.length, reqs: projReqs.length }), [projTasks, projReqs]);

  const [confirmDelete, setConfirmDelete] = useState(false);
  const { t } = useTranslation(['work', 'common']);

  // Owner 2026-12-22: "+ 添加" opens the OS folder picker directly (desktop =
  // native Electron dialog; web = server-side /api/system/pick-directory) and
  // adds the repo as soon as a folder is chosen — no path/branch form.
  const [repoBrowseUnsupported, setRepoBrowseUnsupported] = useState(false);
  const handleAddRepo = async () => {
    try {
      const native = await window.markusDesktop?.selectDirectory?.(t('work:project.repoBrowseTitle'));
      if (native !== undefined) {
        if (native) {
          const repos = [...(project.repositories ?? []), { url: '', localPath: native, role: 'primary' as const }];
          await onUpdateProject({ repositories: repos } as Partial<ProjectInfo>);
          setRepoBrowseUnsupported(false);
          onRefresh();
        }
        return;
      }
      const r = await api.system.pickDirectory(t('work:project.repoBrowseTitle'));
      if (r.ok && r.path) {
        const repos = [...(project.repositories ?? []), { url: '', localPath: r.path, role: 'primary' as const }];
        await onUpdateProject({ repositories: repos } as Partial<ProjectInfo>);
        setRepoBrowseUnsupported(false);
        onRefresh();
      } else if (r.unsupported) {
        setRepoBrowseUnsupported(true);
      }
    } catch {
      /* picker failed — leave the list unchanged */
    }
  };

  const handleRemoveRepo = async (idx: number) => {
    const repos = (project.repositories ?? []).filter((_, i) => i !== idx);
    await onUpdateProject({ repositories: repos } as Partial<ProjectInfo>);
    onRefresh();
  };

  return (
    <div className="p-5 space-y-5">
      {/* Description + metadata */}
      <div className="space-y-3">
        <InlineEditableTextarea
          value={project.description ?? ''}
          onSave={async (desc) => { await onUpdateProject({ description: desc }); onRefresh(); }}
          className="text-sm text-fg-secondary"
          placeholder={t('work:project.descriptionPlaceholderLong')}
        />
        <div className="flex items-center gap-3 text-xs text-fg-tertiary">
          {project.createdAt && <span>{t('work:project.createdLabel')} {new Date(project.createdAt).toLocaleDateString()}</span>}
          {project.updatedAt && <span>{t('work:project.updatedLabel')} {new Date(project.updatedAt).toLocaleDateString()}</span>}
        </div>
      </div>

      {/* Milestones — one card among the project cards (right panel only). */}
      {milestoneSlot}

      {/* Owner 2026-12-22: the "agents working on this project" card was removed —
          the same information is one click away in the task rows (assignee column). */}

      {/* Repositories */}
      <div className="bg-surface-elevated rounded-xl p-4">
        <div className="flex items-center justify-between mb-3">
          <h4 className="text-xs font-semibold text-fg-secondary">{t('work:project.repositories')}</h4>
          <button onClick={() => void handleAddRepo()} className="text-[10px] text-brand-500 hover:text-brand-500">
            {t('work:project.addRepo')}
          </button>
        </div>
        {(project.repositories ?? []).length === 0 && (
          <p className="text-xs text-fg-tertiary">{t('work:project.noReposLinked')}</p>
        )}
        {(project.repositories ?? []).map((r, i) => (
          <div key={i} className="flex items-center gap-2 py-1.5 group">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-fg-tertiary shrink-0"><path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" /><path d="M9 18c-4.51 2-5-2-7-2" /></svg>
            <span className="text-xs text-fg-secondary flex-1 min-w-0 truncate">{r.url || r.localPath}</span>
            <button
              onClick={() => handleRemoveRepo(i)}
              className="text-fg-tertiary hover:text-red-500 opacity-0 group-hover:opacity-100 transition-opacity shrink-0"
              title={t('work:project.removeRepo')}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
            </button>
          </div>
        ))}
        {repoBrowseUnsupported && (
          <div className="text-[10px] text-fg-tertiary">{t('work:project.repoBrowseUnsupported')}</div>
        )}
      </div>

      {/* Knowledge base (V2: source='knowledge' deliverables bound to this project) */}
      <ProjectKnowledgePanel project={project} onUpdateProject={onUpdateProject} />

      {/* Danger zone */}
      <div className="border border-red-500/20 rounded-xl p-4">
        <h4 className="text-xs font-semibold text-red-500/80 mb-2">{t('work:project.dangerZone')}</h4>
        <p className="text-[11px] text-fg-tertiary mb-3">{t('work:project.dangerZoneDeleteHint')}</p>
        <button onClick={() => setConfirmDelete(true)} className="px-3 py-1.5 text-xs text-red-500 border border-red-500/30 hover:bg-red-500/10 rounded-lg transition-colors">{t('work:project.deleteProject')}</button>
      </div>

      {confirmDelete && (
        <ConfirmModal
          title={t('work:project.deleteProjectConfirmTitle')}
          message={t('work:project.deleteProjectConfirmBody', { name: project.name, tasks: projectStats.tasks, reqs: projectStats.reqs })}
          confirmLabel={t('work:project.deleteProject')}
          onConfirm={() => { setConfirmDelete(false); onDeleteProject(); }}
          onCancel={() => setConfirmDelete(false)}
        />
      )}

    </div>
  );
}

/**
 * Project detail modal (Owner 2026-12-22): the gear button on a project row and the
 * settings icon in the top bar both open THIS instead of the right-side panel.
 * It reuses ProjectSettingsPanel so there is exactly one definition of "what the
 * project detail shows" — the modal only owns the shell (backdrop, Esc, scroll).
 */
function ProjectDetailModal({ project, tasks, requirements, agents, onClose, onDeleteProject, onUpdateProject, milestoneSlot }: {
  project: ProjectInfo;
  tasks: TaskInfo[];
  requirements: RequirementInfo[];
  agents: AgentInfo[];
  onClose: () => void;
  onDeleteProject: () => void;
  onUpdateProject: (data: Partial<ProjectInfo>) => Promise<void>;
  /** Milestones card — only mounted by the caller when it is meaningful (see mount site). */
  milestoneSlot?: ReactNode;
}) {
  const { t } = useTranslation(['work', 'common']);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return createPortal(
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-3" onClick={onClose}>
      <div
        className="bg-surface-secondary border border-border-default rounded-xl shadow-2xl flex flex-col w-full max-w-2xl max-h-[85dvh]"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={t('work:project.settingsTitle')}
      >
        <div className="flex items-center gap-2.5 px-5 py-3.5 border-b border-border-default/60 shrink-0">
          <span className="w-7 h-7 rounded-md bg-brand-600 text-on-brand flex items-center justify-center text-[12px] font-bold shrink-0">
            {project.name[0]?.toUpperCase() ?? '?'}
          </span>
          <h3 className="text-sm font-semibold text-fg-primary truncate flex-1">{project.name}</h3>
          <ProjectStatusChip project={project} onUpdateProject={onUpdateProject} onRefresh={() => { /* the modal re-reads from the parent's project list */ }} />
          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 flex items-center justify-center rounded-md text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated transition-colors"
            aria-label={t('common:close')}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto">
          <ProjectSettingsPanel
            project={project}
            tasks={tasks}
            requirements={requirements}
            agents={agents}
            onDeleteProject={onDeleteProject}
            onUpdateProject={onUpdateProject}
            onRefresh={() => { /* the modal re-reads from the parent's project list */ }}
            milestoneSlot={milestoneSlot}
          />
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Modal shell for the item details (Owner 2026-12-22): backdrop, Esc and the fixed
 * height live here; the panel inside keeps its own header and scroller. `compact`
 * drops the fixed height and the wide frame — used by the empty state.
 *
 * Height contract: the panel roots are `h-dvh` (mobile) / `h-full` (desktop), so the
 * shell MUST give a definite height — full-screen sheet on mobile, 85dvh on desktop.
 */
function DetailModalShell({ children, onClose, ariaLabel, compact = false }: {
  children: ReactNode;
  onClose: () => void;
  ariaLabel: string;
  compact?: boolean;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return createPortal(
    <div className={`fixed inset-0 bg-black/60 flex items-center justify-center z-50 ${compact ? 'p-3' : 'p-0 md:p-3'}`} onClick={onClose}>
      <div
        className={`bg-surface-secondary border border-border-default rounded-xl shadow-2xl flex flex-col w-full overflow-hidden ${compact ? 'max-w-md' : 'max-w-2xl'} ${compact ? '' : 'h-dvh md:h-[85dvh]'}`}
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}

// ─── Requirement → Board Column Mapping ──────────────────────────────────────

const REQ_COLUMN_MAP: Record<string, string> = {
  pending: 'todo',
  in_progress: 'in_progress',
  completed: 'done',
  rejected: 'closed', cancelled: 'closed', archived: 'closed',
};

const REQ_DROP_STATUS: Record<string, string> = {
  failed: 'rejected',
  todo: 'pending',
  in_progress: 'in_progress',
  review: 'in_progress',
  done: 'completed',
  closed: 'cancelled',
};

// ─── Backlog Table View ─────────────────────────────────────────────────────────

const GROUP_ORDER: Record<string, number> = { failed: 0, todo: 1, in_progress: 2, review: 3, done: 4, closed: 5 };
const GROUP_ACCENT: Record<string, string> = {
  failed: 'border-l-red-500 bg-red-500/5',
  todo: 'border-l-blue-500 bg-blue-500/5',
  in_progress: 'border-l-brand-500 bg-brand-500/5',
  review: 'border-l-purple-500 bg-brand-500/5',
  done: 'border-l-green-500 bg-green-500/5',
  closed: 'border-l-gray-500 bg-gray-500/5',
};
const GROUP_HEADER_CLS: Record<string, string> = {
  failed: 'border-l-red-500 text-red-500',
  todo: 'border-l-blue-500 text-blue-600',
  in_progress: 'border-l-brand-500 text-brand-500',
  review: 'border-l-purple-500 text-brand-500',
  done: 'border-l-green-500 text-green-600',
  closed: 'border-l-gray-500 text-fg-tertiary',
};

// 需求状态切换现在由「按钮 + 合法流转菜单」承担（REQ_ALLOWED_TRANSITIONS 是唯一来源），
// 原来给原生 <select> 用的全量状态列表已无用途，删除以免留下第二个"状态清单"。

function taskToGroup(status: string): string {
  for (const col of BOARD_COLUMNS_BASE) {
    if ((col.statuses as readonly string[]).includes(status)) return col.id;
  }
  return 'closed';
}

type BacklogRow =
  | { kind: 'task'; data: TaskInfo; group: string; groupOrder: number }
  | { kind: 'req';  data: RequirementInfo; group: string; groupOrder: number };

function relativeTime(iso: string, t: (key: string, opts?: Record<string, unknown>) => string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return t('work:relative.justNow');
  if (mins < 60) return t('work:relative.minutesAgo', { count: mins });
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return t('work:relative.hoursAgo', { count: hrs });
  const days = Math.floor(hrs / 24);
  return t('work:relative.daysAgo', { count: days });
}

function TagPicker({ value, options, onSelect, allowedValues, display }: {
  value: string;
  options: Array<{ value: string; label: string; cls: string }>;
  onSelect: (val: string) => void;
  allowedValues?: ReadonlySet<string>;
  /** 闭态展示覆写（label + cls）。菜单选项保持通用词表；展示态可以带缘由（如 blocked → 已挂起）。 */
  display?: { label: string; cls: string };
}) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const current = options.find(o => o.value === value);
  const displayCurrent = display ?? current;

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node) &&
          btnRef.current && !btnRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  return (
    <div className="relative">
      <button
        ref={btnRef}
        onClick={() => setOpen(v => !v)}
        className={`text-[11px] px-2 py-0.5 rounded-full font-medium transition-colors cursor-pointer hover:ring-1 hover:ring-current/30 ${displayCurrent?.cls ?? 'bg-gray-500/15 text-fg-tertiary'}`}
      >
        {displayCurrent?.label ?? value}
      </button>
      {open && (
        <div ref={panelRef} className="absolute top-full left-0 mt-1 w-40 bg-surface-overlay border border-border-default rounded-lg shadow-xl z-50 py-1 max-h-64 overflow-y-auto">
          {options.map(o => {
            const isCurrent = o.value === value;
            const isAllowed = isCurrent || !allowedValues || allowedValues.has(o.value);
            return (
              <button
                key={o.value}
                disabled={!isAllowed}
                onClick={() => { if (!isCurrent && isAllowed) onSelect(o.value); setOpen(false); }}
                className={`w-full text-left px-3 py-1.5 text-[11px] flex items-center gap-2 transition-colors ${
                  isCurrent ? 'bg-surface-elevated' : isAllowed ? 'hover:bg-surface-elevated/60' : 'opacity-35 cursor-not-allowed'
                }`}
              >
                <span className={`inline-block w-2 h-2 rounded-full shrink-0 ${isAllowed ? o.cls.split(' ')[0] : 'bg-gray-600'}`} />
                <span className={`font-medium ${isCurrent ? 'text-fg-primary' : isAllowed ? 'text-fg-secondary' : 'text-fg-muted'}`}>{o.label}</span>
                {isCurrent && <svg className="w-3 h-3 ml-auto text-brand-500" viewBox="0 0 12 12" fill="none"><path d="M2 6l3 3 5-5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ─── Quick add row (inline idea capture at the bottom of the todo group) ───────
//
// Fast capture of a fledgling thought: pick the type with the leading badge, type
// a title, hit Enter. Requirements are created in place (an idea IS a requirement,
// and humans create auto-approved requirements) — the description is seeded with
// the title so nothing but the idea itself is required. Tasks, however, must carry
// an assignee + reviewer to be actionable, so we open the full create dialog with
// the title pre-filled rather than create a half-specified task.
function QuickAddRow({
  onQuickCreateReq, onQuickCreateTask,
}: {
  onQuickCreateReq: (title: string) => void;
  onQuickCreateTask: (title: string) => void;
}) {
  const { t } = useTranslation(['work', 'common']);
  const [type, setType] = useState<'req' | 'task'>('req');
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!editing) return;
    // Focus WITHOUT the browser's native scroll-into-view. This row lives inside the
    // horizontally scrollable backlog table, and the default focus scroll aligns the
    // input's left edge to the viewport — sliding the table's left content out from
    // under the sidebar. preventScroll keeps the current scroll position untouched.
    inputRef.current?.focus({ preventScroll: true });
    // Then deliberately reveal the row from its START (type badges + input) so the
    // capture affordance is fully visible regardless of where the table was scrolled.
    // `inline: 'start'` is required: the row is wider than the viewport, so the default
    // `nearest` treats it as already visible and does nothing.
    rowRef.current?.scrollIntoView({ block: 'nearest', inline: 'start' });
  }, [editing]);

  const submit = () => {
    const title = value.trim();
    setValue('');
    setEditing(false);
    if (!title) return;
    if (type === 'req') onQuickCreateReq(title);
    else onQuickCreateTask(title);
  };

  return (
    <div ref={rowRef} className="flex items-center gap-2 px-3 md:px-6 py-2.5 md:py-2 border-l-2 border-l-transparent hover:bg-surface-elevated/30 transition-colors">
      <div className="flex items-center gap-1 shrink-0">
        {/* onMouseDown- preventDefault: switching the type must not blur the input,
            otherwise onBlur fires submit() and creates an item in the wrong type. */}
        <button
          type="button"
          onMouseDown={e => e.preventDefault()}
          onClick={() => setType('req')}
          className={`text-[9px] px-1.5 py-0.5 rounded font-semibold transition-colors ${type === 'req' ? 'bg-amber-500/20 text-amber-600' : 'bg-surface-elevated text-fg-tertiary hover:text-fg-secondary'}`}
        >{t('work:task.requirementShort')}</button>
        <button
          type="button"
          onMouseDown={e => e.preventDefault()}
          onClick={() => setType('task')}
          className={`text-[9px] px-1.5 py-0.5 rounded font-semibold transition-colors ${type === 'task' ? 'bg-brand-500/20 text-brand-600' : 'bg-surface-elevated text-fg-tertiary hover:text-fg-secondary'}`}
        >{t('work:task.taskShort')}</button>
      </div>
      {editing ? (
        <input
          ref={inputRef}
          value={value}
          onChange={e => setValue(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') submit();
            else if (e.key === 'Escape') { setValue(''); setEditing(false); }
          }}
          onBlur={submit}
          placeholder={t('work:task.quickAddPlaceholder')}
          // text-base (16px) on mobile prevents iOS Safari's focus auto-zoom.
          className="flex-1 min-w-0 bg-transparent border-none outline-none text-base md:text-xs text-fg-primary placeholder:text-fg-tertiary"
        />
      ) : (
        <button
          type="button"
          onClick={() => setEditing(true)}
          className="flex-1 min-w-0 text-left text-base md:text-xs text-fg-tertiary hover:text-fg-secondary truncate"
        >＋ {t('work:task.quickAddHint')}</button>
      )}
    </div>
  );
}

const BacklogRowView = memo(function BacklogRowView({ row, idx, dragIdx, agentMap, projMap, onTaskClick, onReqClick, onRowDragStart, onRowDragEnd, handleStatusChange, showProject, selected, isMobile, blockedReason }: {
  row: BacklogRow; idx: number; dragIdx: number | null;
  agentMap: Map<string, AgentInfo>; projMap: Map<string, ProjectInfo>;
  onTaskClick: (t: TaskInfo) => void; onReqClick: (r: RequirementInfo) => void;
  onRowDragStart: (e: React.DragEvent, idx: number) => void; onRowDragEnd: (e: React.DragEvent) => void;
  handleStatusChange: (row: BacklogRow, val: string) => Promise<void>;
  /** Owner 2026-12-22: the project column only exists when the board is NOT
   *  already filtered to one project (then every row would repeat it). */
  showProject: boolean;
  selected?: boolean;
  isMobile?: boolean;
  /** 父级解析好的 blocked 缘由（带依赖查找）；非 task 行 / 非 blocked 为 undefined。 */
  blockedReason?: BlockedReasonValue;
}) {
  const { t } = useTranslation(['work', 'common']);
  const taskStatusBadges = useMemo(() => buildTaskStatusBadges(t), [t]);
  const reqStatusBadges = useMemo(() => buildReqStatusBadges(t), [t]);
  const status = row.data.status;
  const isHold = blockedReason === 'hold';
  // 闭态 chip 走词表（带缘由）；静态 taskStatusBadges 只留给切换菜单。
  // 需求没有 blockedBy 边，缘由只读 blockedReason 字段 —— 同一条 blocked 词表，不另写。
  const statusDisplay = row.kind === 'task'
    ? taskStatusChip(status, t, blockedReason) ?? undefined
    : blockedChipFor(t, row.data) ?? undefined;
  const assignee = row.kind === 'task' ? agentMap.get(row.data.assignedAgentId ?? '') : undefined;
  const proj = (() => {
    const p = projMap.get(row.kind === 'task' ? (row.data.projectId ?? '') : (row.data.projectId ?? ''));
    return p && p.name !== 'default' ? p : undefined;
  })();

  const typeBadge = row.kind === 'req' ? (
    <span className="text-[9px] px-1.5 py-0.5 rounded font-semibold bg-amber-500/15 text-amber-600">{t('work:task.requirementShort')}</span>
  ) : row.data.taskType === 'scheduled' ? (
    <span className="text-[9px] px-1.5 py-0.5 rounded font-semibold bg-blue-500/15 text-blue-600">{t('work:task.schedShort')}</span>
  ) : (
    <span className="text-[9px] px-1.5 py-0.5 rounded font-semibold bg-gray-500/15 text-fg-secondary">{t('work:task.taskShort')}</span>
  );

  if (isMobile) {
    // 移动端密度收口（Owner 2026-12-28「信息太密集，没有重点」）：
    //   · 焦点只有一个 —— 标题（14px / text-sm 中等字重，最多两行，不再 1 行截断）；
    //   · 组头已经说明主状态（「待办」组里的「待处理」），行内 chip 只在**信息不同**时出现
    //     （例：in_progress 组里的 blocked → 等待依赖项完成 / 被暂停，等待恢复）；
    //   · 普通任务的「任务」类型徽章没有区分度 → 手机端只在 需求 / 定时 时显示；
    //   · 更新时间挪到标题行右侧；负责人 / 项目压成一行 10–11px 次级信息。
    const showTypeBadge = row.kind === 'req' || row.data.taskType === 'scheduled';
    const showStatus = !!statusDisplay && !isGroupPrimaryStatus(row.group, status);
    const metaProject = showProject ? proj?.name : undefined;
    const hasMeta = showStatus || !!assignee || !!metaProject;
    return (
      <div
        data-work-item-id={row.data.id}
        onClick={() => row.kind === 'task' ? onTaskClick(row.data) : onReqClick(row.data)}
        className={`px-4 py-3 border-b border-border-default/40 cursor-pointer transition-colors border-l-2 ${GROUP_ACCENT[row.group] ?? 'border-l-gray-700'} ${selected ? 'bg-brand-500/25 border-l-brand-500 ring-1 ring-inset ring-brand-500/35' : 'active:bg-surface-elevated/50'}`}
      >
        <div className="flex items-start gap-2 min-w-0">
          {showTypeBadge && <span className="mt-0.5 shrink-0">{typeBadge}</span>}
          <span className="min-w-0 flex-1 text-sm font-medium leading-snug text-fg-primary line-clamp-2" title={row.data.title}>{row.data.title}</span>
          <span className="shrink-0 mt-0.5 text-[10px] text-fg-muted tabular-nums whitespace-nowrap">{relativeTime(row.data.updatedAt ?? '', t)}</span>
        </div>
        {hasMeta && (
          <div className="flex items-center gap-2 mt-1.5 flex-wrap">
            {showStatus && (
              <div onClick={e => e.stopPropagation()}>
                <TagPicker
                  value={status}
                  display={statusDisplay}
                  options={
                    row.kind === 'task'
                      ? TASK_STATUS_CYCLE.map(s => ({ value: s, label: taskStatusBadges[s]?.label ?? s, cls: taskStatusBadges[s]?.cls ?? 'bg-gray-500/15 text-fg-tertiary' }))
                      : REQ_STATUS_CYCLE.map(s => ({ value: s, label: reqStatusBadges[s]?.label ?? s, cls: reqStatusBadges[s]?.cls ?? 'bg-gray-500/15 text-fg-tertiary' }))
                  }
                  allowedValues={row.kind === 'task' ? TASK_ALLOWED_TRANSITIONS[status] : REQ_ALLOWED_TRANSITIONS[status]}
                  onSelect={val => void handleStatusChange(row, val)}
                />
              </div>
            )}
            {assignee && (
              <span className="flex items-center gap-1 text-[11px]">
                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${STATUS_DOT[assignee.status] ?? 'bg-gray-500'}`} />
                <span className={`${AGENT_STATUS_TEXT[assignee.status] ?? 'text-fg-secondary'}`}>{assignee.name}</span>
              </span>
            )}
            {metaProject && <span className="text-[10px] text-fg-tertiary truncate max-w-[110px]">{metaProject}</span>}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      data-work-item-id={row.data.id}
      draggable
      onDragStart={e => onRowDragStart(e, idx)}
      onDragEnd={onRowDragEnd}
      onClick={() => row.kind === 'task' ? onTaskClick(row.data) : onReqClick(row.data)}
      className={`flex items-center gap-2 px-6 py-2 border-b border-border-default/40 cursor-pointer transition-colors border-l-2 ${GROUP_ACCENT[row.group] ?? 'border-l-gray-700'} ${dragIdx === idx ? 'opacity-40' : ''} ${selected ? 'bg-brand-500/25 border-l-brand-500 ring-1 ring-inset ring-brand-500/35 hover:bg-brand-500/30' : 'hover:bg-surface-elevated/50'}`}
    >
      <div className="w-12 shrink-0">{typeBadge}</div>
      {/* Owner 2026-12-22: the title cell is capped at 1/3 of the app window
          (the header caps it with the same max-w-[33vw]); the flexible filler
          right of it keeps the fixed columns flush right. */}
      <div className="min-w-0 max-w-[33vw] w-[520px] shrink-0 text-sm text-fg-primary truncate flex items-center gap-1.5">
        <span className="truncate" title={row.data.title}>{row.data.title}</span>
        {isHold && <span className={`text-[9px] px-1.5 py-0.5 rounded font-semibold shrink-0 ${BLOCKED_TONE.hold.chip}`}><Icon name="alert-triangle" size={10} className="inline-block align-[-0.125em]" /></span>}
      </div>
      <div className="flex-1 min-w-[24px]"></div>
      <div className="w-[120px] shrink-0 text-[11px] truncate">
        {assignee ? (
          <span className="flex items-center gap-1.5">
            <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${STATUS_DOT[assignee.status] ?? 'bg-gray-500'}`} />
            <span className={`font-medium ${AGENT_STATUS_TEXT[assignee.status] ?? 'text-fg-secondary'}`}>{assignee.name}</span>
          </span>
        ) : (
          <span className="text-fg-muted">—</span>
        )}
      </div>
      {showProject && (
        <div className="w-[120px] shrink-0 text-[11px] truncate">
          {proj?.name ? (
            <span className="text-brand-400/70">{proj.name}</span>
          ) : (
            <span className="text-fg-muted">—</span>
          )}
        </div>
      )}
      <div className="w-[90px] shrink-0 text-[10px] text-fg-muted text-right">
        {relativeTime(row.data.updatedAt ?? '', t)}
      </div>
    </div>
  );
});

function BacklogTable({ tasks, requirements, agents, projects, hideProjectColumn, onTaskClick, onReqClick, onRefresh, selectedTaskId, selectedReqId, onQuickCreateReq, onQuickCreateTask, onLoadMore, hasMore, loadingMore }: {
  tasks: TaskInfo[];
  requirements: RequirementInfo[];
  agents: AgentInfo[];
  projects: ProjectInfo[];
  /** Owner 2026-12-22: hide the project column when the board is filtered to one project. */
  hideProjectColumn?: boolean;
  onTaskClick: (t: TaskInfo) => void;
  onReqClick: (r: RequirementInfo) => void;
  onRefresh: (kind: 'task' | 'req') => void;
  selectedTaskId?: string | null;
  selectedReqId?: string | null;
  onQuickCreateReq: (title: string) => void;
  onQuickCreateTask: (title: string) => void;
  /** Called when the reader scrolls near the bottom while more rows exist. */
  onLoadMore?: () => void;
  hasMore?: boolean;
  loadingMore?: boolean;
}) {
  const { t } = useTranslation(['work', 'common']);
  const isMobile = useIsMobile();
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dragOverGroup, setDragOverGroup] = useState<string | null>(null);

  const taskMap = useMemo(() => {
    const m = new Map<string, TaskInfo>();
    for (const t of tasks) m.set(t.id, t);
    return m;
  }, [tasks]);

  // 行的 blocked 缘由唯一解析点（带依赖查找）：chip 文案与 ⚠（hold）都从它派生。
  const resolveBlockedReason = useCallback((task: TaskInfo): BlockedReasonValue | undefined => {
    if (task.status !== 'blocked') return undefined;
    return blockedReasonOf(task, id => taskMap.get(id));
  }, [taskMap]);

  const rows = useMemo(() => {
    const result: BacklogRow[] = [];
    for (const t of tasks) {
      const group = taskToGroup(t.status);
      result.push({ kind: 'task', data: t, group, groupOrder: GROUP_ORDER[group] ?? 5 });
    }
    for (const r of requirements) {
      const group = REQ_COLUMN_MAP[r.status] ?? 'todo';
      result.push({ kind: 'req', data: r, group, groupOrder: GROUP_ORDER[group] ?? 5 });
    }

    // Owner 2026-12-22: the priority sort mode was removed together with the
    // priority column — grouping by status then updatedAt desc is the only order.
    result.sort((a, b) => {
      if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
      const aT = new Date(a.data.updatedAt ?? 0).getTime();
      const bT = new Date(b.data.updatedAt ?? 0).getTime();
      return bT - aT;
    });
    return result;
  }, [tasks, requirements]);

  const handleStatusChange = useCallback(async (row: BacklogRow, newStatus: string) => {
    try {
      if (row.kind === 'task') {
        await api.tasks.updateStatus(row.data.id, newStatus);
      } else {
        await api.requirements.updateStatus(row.data.id, newStatus);
      }
      onRefresh(row.kind);
    } catch { /* */ }
  }, [onRefresh]);

  const onRowDragStart = useCallback((e: React.DragEvent, idx: number) => {
    setDragIdx(idx);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(idx));
    (e.currentTarget as HTMLElement).style.opacity = '0.4';
  }, []);
  const onRowDragEnd = useCallback((e: React.DragEvent) => {
    (e.currentTarget as HTMLElement).style.opacity = '1';
    setDragIdx(null);
    setDragOverGroup(null);
  }, []);
  const onGroupDragOver = (e: DragEvent<HTMLDivElement>, groupId: string) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dragOverGroup !== groupId) setDragOverGroup(groupId);
  };
  const onGroupDrop = async (e: DragEvent<HTMLDivElement>, groupId: string) => {
    e.preventDefault();
    setDragOverGroup(null);
    if (dragIdx == null) return;
    const row = rows[dragIdx];
    if (!row || row.group === groupId) return;
    const col = BOARD_COLUMNS_BASE.find(c => c.id === groupId);
    if (!col) return;
    try {
      if (row.kind === 'task') {
        if (row.data.status === 'pending') return;
        await api.tasks.updateStatus(row.data.id, col.dropStatus);
      } else {
        const reqStatus = REQ_DROP_STATUS[groupId];
        if (reqStatus) await api.requirements.updateStatus(row.data.id, reqStatus);
      }
      onRefresh(row.kind);
    } catch { /* */ }
    setDragIdx(null);
  };

  const agentMap = useMemo(() => new Map(agents.map(a => [a.id, a])), [agents]);
  const projMap = useMemo(() => new Map(projects.map(p => [p.id, p])), [projects]);

  const ALWAYS_SHOW_GROUPS = ['todo', 'in_progress', 'review', 'done'];
  const groupCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const r of rows) counts[r.group] = (counts[r.group] ?? 0) + 1;
    return counts;
  }, [rows]);
  const { rowsByGroup, rowIndexMap } = useMemo(() => {
    const map = new Map<string, BacklogRow[]>();
    const idxMap = new Map<BacklogRow, number>();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      idxMap.set(r, i);
      const list = map.get(r.group) ?? [];
      list.push(r);
      map.set(r.group, list);
    }
    return { rowsByGroup: map, rowIndexMap: idxMap };
  }, [rows]);
  const visibleGroups = useMemo(() => {
    const dataGroups = new Set(rows.map(r => r.group));
    const groups: string[] = [];
    const seen = new Set<string>();
    if (dataGroups.has('failed')) { groups.push('failed'); seen.add('failed'); }
    for (const g of ALWAYS_SHOW_GROUPS) { groups.push(g); seen.add(g); }
    for (const r of rows) { if (!seen.has(r.group)) { groups.push(r.group); seen.add(r.group); } }
    return groups;
  }, [rows]);

  return (
    <div
      className={`flex-1 min-h-0 overflow-auto bg-surface-primary ${isMobile ? 'overflow-x-hidden w-full' : ''}`}
      onScroll={e => {
        // Near-bottom preload: wait until the reader is within 240px of the end so
        // the fetch has time to land before they hit the bottom.
        if (!onLoadMore || !hasMore) return;
        const el = e.currentTarget;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 240) onLoadMore();
      }}
    >
      {/* Owner 2026-12-22 (revision): the table sizes to the content again
          (`w-fit min-w-full` on the scroll container) so long titles can scroll
          horizontally; the title column itself is capped at 1/3 of the app window
          and the RIGHT edge keeps a flexible filler so the fixed columns stay
          flush right instead of trailing dead space. */}
      <div className={isMobile ? 'w-full' : 'w-fit min-w-full'}>
      {/* Table header */}
      {!isMobile && (
      <div className="flex items-center gap-2 px-6 py-2 border-b border-border-default text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider sticky top-0 z-20 bg-surface-primary">
        <div className="w-12 shrink-0 text-fg-muted normal-case font-normal">{rows.length}</div>
        <div className="min-w-0 max-w-[33vw] w-[520px] shrink-0">{t('work:task.backlogTitle')}</div>
        <div className="flex-1 min-w-[24px]"></div>
        <div className="w-[120px] shrink-0">{t('work:filters.assignee')}</div>
        {!hideProjectColumn && <div className="w-[120px] shrink-0">{t('work:task.projectLabel')}</div>}
        <div className="w-[90px] shrink-0 text-right">{t('work:task.backlogUpdated')}</div>
      </div>
      )}

      {/* Table body */}
      <div>
        {visibleGroups ? (
          visibleGroups.map(groupId => {
            const groupRows = rowsByGroup.get(groupId) ?? [];
            return (
              <div key={groupId}>
                <div
                  className={`flex items-center gap-2 ${isMobile ? 'px-4' : 'px-6'} py-2 border-l-2 bg-surface-primary/80 sticky top-0 z-10 ${GROUP_HEADER_CLS[groupId] ?? ''} ${dragOverGroup === groupId ? 'ring-1 ring-brand-500/40' : ''}`}
                  onDragOver={e => onGroupDragOver(e, groupId)}
                  onDragLeave={() => setDragOverGroup(null)}
                  onDrop={e => void onGroupDrop(e, groupId)}
                >
                  <span className="text-[11px] font-semibold uppercase tracking-wider">{t(`work:boardColumn.${groupId}`)}</span>
                  <span className="text-[10px] text-fg-tertiary">{groupCounts[groupId] ?? 0}</span>
                </div>
                {groupRows.map(row => (
                  <BacklogRowView key={`${row.kind}-${row.data.id}`} row={row} idx={rowIndexMap.get(row) ?? 0} dragIdx={dragIdx} agentMap={agentMap} projMap={projMap} onTaskClick={onTaskClick} onReqClick={onReqClick} onRowDragStart={onRowDragStart} onRowDragEnd={onRowDragEnd} handleStatusChange={handleStatusChange} showProject={!hideProjectColumn} selected={row.kind === 'task' ? row.data.id === selectedTaskId : row.data.id === selectedReqId} isMobile={isMobile} blockedReason={row.kind === 'task' ? resolveBlockedReason(row.data) : undefined} />
                ))}
                {/* Quick-capture placeholder — pinned to the bottom of the 待办 group. */}
                {groupId === 'todo' && (
                  <QuickAddRow onQuickCreateReq={onQuickCreateReq} onQuickCreateTask={onQuickCreateTask} />
                )}
              </div>
            );
          })
        ) : (
          rows.map((row, idx) => (
            <BacklogRowView key={`${row.kind}-${row.data.id}`} row={row} idx={idx} dragIdx={dragIdx} agentMap={agentMap} projMap={projMap} onTaskClick={onTaskClick} onReqClick={onReqClick} onRowDragStart={onRowDragStart} onRowDragEnd={onRowDragEnd} handleStatusChange={handleStatusChange} showProject={!hideProjectColumn} selected={row.kind === 'task' ? row.data.id === selectedTaskId : row.data.id === selectedReqId} isMobile={isMobile} blockedReason={row.kind === 'task' ? resolveBlockedReason(row.data) : undefined} />
          ))
        )}
        {loadingMore && (
          <div className="flex items-center justify-center gap-2 py-3 text-[11px] text-fg-tertiary">
            <span className="w-3 h-3 border-2 border-fg-muted/40 border-t-brand-500 rounded-full animate-spin" />
            {t('work:task.loadingMore', '正在加载更多…')}
          </div>
        )}
        {!loadingMore && hasMore && rows.length > 0 && (
          <div className="py-3 text-center text-[11px] text-fg-muted">
            {t('work:task.scrollForMore', '滚动到底部继续加载')}
          </div>
        )}
        {rows.length === 0 && (
          <div className="flex flex-col items-center justify-center py-16 gap-3 max-w-sm mx-auto text-center">
            <svg className="w-10 h-10 text-fg-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" /></svg>
            <p className="text-sm font-medium text-fg-secondary">{t('work:task.backlogEmptyTitle')}</p>
            <p className="text-xs text-fg-tertiary leading-relaxed">{t('work:task.backlogEmptyDesc')}</p>
          </div>
        )}
      </div>
      </div>
    </div>
  );
}

// ─── Main Page ──────────────────────────────────────────────────────────────────

export interface WorkPreviewData {
  projects?: ProjectInfo[];
  board?: Record<string, TaskInfo[]>;
  agents?: AgentInfo[];
  users?: HumanUserInfo[];
  allRequirements?: RequirementInfo[];
  initialBoardType?: 'backlog' | 'kanban' | 'dag';
  initialSelectedReqId?: string;
}

function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'workflow';
}

function generateWorkflowSteps(
  tasks: TaskInfo[],
  agentMap: Record<string, string>,
): Array<{ id: string; name: string; role: string; prompt: string; depends_on: string[] }> {
  const taskIdToStepId = new Map<string, string>();
  const taskMap = new Map(tasks.map(t => [t.id, t]));

  const usedIds = new Set<string>();
  for (const t of tasks) {
    let base = slugify(t.title).replace(/[^a-z0-9-]/g, '').slice(0, 30) || `step`;
    if (usedIds.has(base)) base = `${base}-${t.id.slice(-4)}`;
    usedIds.add(base);
    taskIdToStepId.set(t.id, base);
  }

  // Derive abstract role names from agent names (lowercase, no spaces)
  const agentToRole = new Map<string, string>();
  const usedRoles = new Set<string>();
  for (const t of tasks) {
    const aid = t.assignedAgentId;
    if (aid && !agentToRole.has(aid)) {
      const name = agentMap[aid] ?? 'worker';
      let role = slugify(name).replace(/[^a-z0-9-]/g, '') || 'worker';
      if (usedRoles.has(role)) role = `${role}-${aid.slice(-4)}`;
      usedRoles.add(role);
      agentToRole.set(aid, role);
    }
  }

  return tasks.map(t => ({
    id: taskIdToStepId.get(t.id)!,
    name: t.title,
    role: agentToRole.get(t.assignedAgentId) ?? 'worker',
    prompt: t.description || t.title,
    depends_on: (t.blockedBy ?? [])
      .filter(depId => taskMap.has(depId))
      .map(depId => taskIdToStepId.get(depId)!)
      .filter(Boolean),
  }));
}

function yamlSafeStr(s: string): string {
  if (/[:#\[\]{}&*!|>'"%@`\n]/.test(s) || s.startsWith(' ') || s.endsWith(' ')) {
    return JSON.stringify(s);
  }
  return s;
}

function generateWorkflowYaml(
  name: string,
  description: string,
  steps: Array<{ id: string; name: string; role: string; prompt: string; depends_on: string[] }>,
): string {
  const lines: string[] = [];
  lines.push(`name: ${yamlSafeStr(name)}`);
  lines.push(`description: ${yamlSafeStr(description.replace(/\n/g, ' ').slice(0, 200))}`);
  lines.push(`version: "1.0.0"`);
  lines.push('');
  lines.push('steps:');
  for (const step of steps) {
    lines.push(`  - id: ${step.id}`);
    lines.push(`    name: ${yamlSafeStr(step.name)}`);
    lines.push(`    type: agent_task`);
    lines.push(`    role: ${yamlSafeStr(step.role)}`);
    if (step.depends_on.length > 0) {
      lines.push(`    depends_on: [${step.depends_on.join(', ')}]`);
    }
    if (step.depends_on.length > 0) {
      lines.push('    inputs:');
      for (const depId of step.depends_on) {
        lines.push(`      - from: ${depId}`);
        lines.push(`        as: ${depId}_output`);
      }
    }
    lines.push(`    prompt: |`);
    for (const pLine of step.prompt.split('\n')) {
      lines.push(`      ${pLine}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function SaveAsWorkflowModal({
  req, tasks, agents, teamId, onClose, onSaved,
}: {
  req: RequirementInfo;
  tasks: TaskInfo[];
  agents: AgentInfo[];
  teamId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation(['work']);
  const agentMap = useMemo(() => {
    const m: Record<string, string> = {};
    for (const a of agents) m[a.id] = a.name;
    return m;
  }, [agents]);

  const initialSteps = useMemo(() => generateWorkflowSteps(tasks, agentMap), [tasks, agentMap]);

  const [name, setName] = useState(() => slugify(req.title));
  const [description, setDescription] = useState(req.description || req.title);
  const [steps, setSteps] = useState(initialSteps);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const updateStep = (idx: number, field: string, value: string) => {
    setSteps(prev => prev.map((s, i) => i === idx ? { ...s, [field]: value } : s));
  };

  const removeStep = (idx: number) => {
    const removedId = steps[idx]?.id;
    setSteps(prev => prev.filter((_, i) => i !== idx).map(s => ({
      ...s,
      depends_on: s.depends_on.filter(d => d !== removedId),
    })));
  };

  const [saved, setSaved] = useState(false);

  const handleSave = async () => {
    if (!name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const yaml = generateWorkflowYaml(name.trim(), description, steps);
      await api.workflows.create(teamId, name.trim(), yaml);
      setSaved(true);
      setTimeout(() => onSaved(), 800);
    } catch (err) {
      setError(String(err));
    }
    setSaving(false);
  };

  const uniqueRoles = useMemo(() => [...new Set(steps.map(s => s.role))], [steps]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm" onClick={onClose}>
      <div className="bg-surface-primary border border-border-default rounded-2xl shadow-2xl w-full max-w-[640px] mx-4 max-h-[85vh] flex flex-col" onClick={e => e.stopPropagation()}>
        {/* Header */}
        <div className="flex items-center justify-between px-4 sm:px-6 py-4 border-b border-border-default">
          <div>
            <h2 className="text-base font-semibold text-fg-primary">{t('work:task.saveAsWorkflow', 'Save as Workflow')}</h2>
            <p className="text-xs text-fg-tertiary mt-0.5">{t('work:task.saveAsWorkflowDesc', 'Turn this task structure into a reusable workflow template')}</p>
          </div>
          <button onClick={onClose} className="text-fg-tertiary hover:text-fg-secondary p-1 rounded-lg hover:bg-surface-elevated transition-colors">
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-auto px-4 sm:px-6 py-4 space-y-4">
          {/* Name & Description */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider mb-1 block">{t('work:task.workflowName', 'Name')}</label>
              <input
                value={name}
                onChange={e => setName(e.target.value)}
                className="w-full text-sm bg-surface-secondary border border-border-default/50 rounded-lg px-3 py-2 text-fg-primary focus:outline-none focus:ring-1 focus:ring-brand-500"
                placeholder="content-publishing"
              />
            </div>
            <div>
              <label className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider mb-1 block">{t('work:task.roles', 'Roles')}</label>
              <div className="flex flex-wrap gap-1 py-2">
                {uniqueRoles.map(r => (
                  <span key={r} className="px-2 py-0.5 text-[10px] font-medium bg-brand-500/10 text-brand-500 rounded-full">{r}</span>
                ))}
              </div>
            </div>
          </div>
          <div>
            <label className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider mb-1 block">{t('work:task.description', 'Description')}</label>
            <input
              value={description}
              onChange={e => setDescription(e.target.value)}
              className="w-full text-sm bg-surface-secondary border border-border-default/50 rounded-lg px-3 py-2 text-fg-primary focus:outline-none focus:ring-1 focus:ring-brand-500"
            />
          </div>

          {/* Steps visual list */}
          <div>
            <label className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider mb-2 block">
              {t('work:task.workflowSteps', 'Steps')} ({steps.length})
            </label>
            <div className="space-y-2">
              {steps.map((step, idx) => (
                <div key={step.id} className="bg-surface-secondary border border-border-default/40 rounded-xl p-3 group">
                  <div className="flex items-start gap-3">
                    {/* Step number */}
                    <div className="shrink-0 w-7 h-7 rounded-full bg-brand-500/15 flex items-center justify-center text-[11px] font-bold text-brand-500 mt-0.5">
                      {idx + 1}
                    </div>
                    <div className="flex-1 min-w-0 space-y-2">
                      {/* Step name + role */}
                      <div className="flex items-center gap-2">
                        <input
                          value={step.name}
                          onChange={e => updateStep(idx, 'name', e.target.value)}
                          className="flex-1 text-sm font-medium bg-transparent border-b border-transparent hover:border-border-default focus:border-brand-500 text-fg-primary focus:outline-none px-0 py-0.5 transition-colors"
                        />
                        <input
                          value={step.role}
                          onChange={e => updateStep(idx, 'role', e.target.value)}
                          className="w-28 text-[10px] bg-surface-elevated border border-border-default/40 rounded-md px-2 py-1 text-fg-secondary focus:outline-none focus:ring-1 focus:ring-brand-500"
                          title={t('work:task.role', 'Role')}
                        />
                      </div>
                      {/* Dependencies */}
                      {step.depends_on.length > 0 && (
                        <div className="flex items-center gap-1.5 text-[10px] text-fg-tertiary">
                          <span>{t('work:task.dependsOn', 'Depends on')}:</span>
                          {step.depends_on.map(depId => {
                            const depStep = steps.find(s => s.id === depId);
                            return <span key={depId} className="px-1.5 py-0.5 bg-surface-elevated rounded text-fg-secondary">{depStep?.name ?? depId}</span>;
                          })}
                        </div>
                      )}
                      {/* Prompt preview */}
                      <div className="text-xs text-fg-tertiary line-clamp-2 leading-relaxed">{step.prompt}</div>
                    </div>
                    {/* Remove button */}
                    <button
                      onClick={() => removeStep(idx)}
                      className="shrink-0 opacity-0 group-hover:opacity-100 text-fg-muted hover:text-red-500 p-1 rounded transition-all"
                      title={t('work:task.removeStep', 'Remove step')}
                    >
                      <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {error && <p className="text-xs text-red-500">{error}</p>}
          {saved && <p className="text-xs text-green-500 font-medium">{t('work:task.workflowSavedSuccess', 'Workflow saved successfully')}</p>}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-6 py-4 border-t border-border-default">
          <button onClick={onClose} className="px-4 py-2 text-sm text-fg-secondary hover:text-fg-primary hover:bg-surface-elevated rounded-lg transition-colors">
            {t('work:task.cancel', 'Cancel')}
          </button>
          <button
            onClick={handleSave}
            disabled={saving || saved || !name.trim() || steps.length === 0}
            className="px-4 py-2 bg-brand-600 hover:bg-brand-500 disabled:opacity-50 disabled:cursor-not-allowed text-on-brand text-sm rounded-lg font-medium transition-colors"
          >
            {saving ? t('work:task.saving', 'Saving...') : saved ? t('work:task.workflowSavedSuccess', 'Saved!') : t('work:task.saveWorkflow', 'Save Workflow')}
          </button>
        </div>
      </div>
    </div>
  );
}

function WorkflowHowItWorks({ teamId, agents, compact }: { teamId: string | null; agents: AgentInfo[]; compact?: boolean }) {
  const { t } = useTranslation(['work']);

  const manager = useMemo(
    () => teamId ? agents.find(a => a.teamId === teamId && a.agentRole === 'manager') : agents.find(a => a.agentRole === 'manager'),
    [agents, teamId],
  );

  const handleAskManager = () => {
    if (!manager) return;
    navBus.navigate(PAGE.TEAM, {
      agentId: manager.id,
      prefillMessage: t('work:task.workflowCreatePrompt',
        'Please create a workflow template for our team. Review the team composition, then design a multi-step process that matches our regular work. Use the workflow_create tool to save it. If the user specifies a project, bind the workflow to that project by including a project_id parameter. Otherwise, leave project as an optional runtime parameter so users can choose when starting a run.'),
    });
  };

  return (
    // `min-w-0`: this card is the last item of the workflows grid, so it lives
    // under the same containment contract as the workflow cards themselves.
    <div className={`min-w-0 ${compact ? 'max-w-4xl space-y-3' : 'max-w-lg w-full text-center space-y-5'}`}>
      {!compact && (
        <>
          <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-brand-500/10">
            <svg className="w-8 h-8 text-brand-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
                d="M3.75 6A2.25 2.25 0 016 3.75h2.25A2.25 2.25 0 0110.5 6v2.25a2.25 2.25 0 01-2.25 2.25H6a2.25 2.25 0 01-2.25-2.25V6zM3.75 15.75A2.25 2.25 0 016 13.5h2.25a2.25 2.25 0 012.25 2.25V18a2.25 2.25 0 01-2.25 2.25H6A2.25 2.25 0 013.75 18v-2.25zM13.5 6a2.25 2.25 0 012.25-2.25H18A2.25 2.25 0 0120.25 6v2.25A2.25 2.25 0 0118 10.5h-2.25a2.25 2.25 0 01-2.25-2.25V6zM13.5 15.75a2.25 2.25 0 012.25-2.25H18a2.25 2.25 0 012.25 2.25V18A2.25 2.25 0 0118 20.25h-2.25A2.25 2.25 0 0113.5 18v-2.25z" />
            </svg>
          </div>

          <div>
            <h3 className="text-base font-semibold text-fg-primary mb-1.5">
              {t('work:task.workflowEmptyTitle', 'No workflow templates yet')}
            </h3>
            <p className="text-sm text-fg-secondary leading-relaxed">
              {t('work:task.workflowEmptyDesc',
                'Workflows automate repeatable multi-step processes. Define a sequence of tasks as a DAG — the system handles dependencies, role assignment, and scheduling automatically.')}
            </p>
          </div>
        </>
      )}

      <details className={compact ? 'group' : ''} open={!compact}>
        <summary className={`text-xs font-medium text-fg-secondary uppercase tracking-wider cursor-pointer select-none list-none flex items-center gap-1.5 ${compact ? 'py-1' : 'sr-only'}`}>
          <svg className="w-3 h-3 transition-transform group-open:rotate-90" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" /></svg>
          {t('work:task.workflowHowItWorks', 'How it works')}
        </summary>
        <div className={`bg-surface-secondary border border-border-default/40 rounded-xl p-4 text-left space-y-3 ${compact ? 'mt-2' : ''}`}>
          {!compact && (
            <p className="text-xs font-medium text-fg-secondary uppercase tracking-wider">
              {t('work:task.workflowHowItWorks', 'How it works')}
            </p>
          )}
          <div className="flex items-start gap-3">
            <div className="shrink-0 w-6 h-6 rounded-full bg-brand-500/15 flex items-center justify-center text-[11px] font-bold text-brand-500">1</div>
            <div className="text-xs text-fg-secondary leading-relaxed">
              <span className="font-medium text-fg-primary">{t('work:task.workflowStep1Title', 'Requirement')}</span>
              {' — '}
              {t('work:task.workflowStep1Desc', 'A workflow run creates a Requirement to group all its tasks under one trackable goal.')}
            </div>
          </div>
          <div className="flex items-start gap-3">
            <div className="shrink-0 w-6 h-6 rounded-full bg-brand-500/15 flex items-center justify-center text-[11px] font-bold text-brand-500">2</div>
            <div className="text-xs text-fg-secondary leading-relaxed">
              <span className="font-medium text-fg-primary">{t('work:task.workflowStep2Title', 'Task DAG')}</span>
              {' — '}
              {t('work:task.workflowStep2Desc', 'Each step becomes a Task assigned to the right team member. Dependencies are tracked — downstream tasks wait for upstream ones to finish.')}
            </div>
          </div>
          <div className="flex items-start gap-3">
            <div className="shrink-0 w-6 h-6 rounded-full bg-brand-500/15 flex items-center justify-center text-[11px] font-bold text-brand-500">3</div>
            <div className="text-xs text-fg-secondary leading-relaxed">
              <span className="font-medium text-fg-primary">{t('work:task.workflowStep3Title', 'Auto-execution')}</span>
              {' — '}
              {t('work:task.workflowStep3Desc', 'Agents pick up tasks, pass deliverables downstream, and the workflow completes automatically. Optionally, schedule it to run on a recurring basis.')}
            </div>
          </div>
        </div>
      </details>

      {manager && (
        <div className={compact ? '' : 'text-center'}>
          <button
            onClick={handleAskManager}
            className="inline-flex items-center gap-2 px-4 py-2 bg-brand-600 hover:bg-brand-500 text-on-brand text-sm rounded-lg font-medium transition-colors"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
            </svg>
            {t('work:task.workflowAskManager', 'Ask {{name}} to create a workflow', { name: manager.name })}
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Exported for the mobile-overflow repro (`repro/workflows-overflow.tsx`): the
 * harness must mount THIS component, not a copy of its markup — a copy can only
 * prove that the copy is well behaved.
 */
/** Workflows 跨 tab SWR 快照的数据形状（存 detailCache，key=/workflows/snapshot:<team>）。 */
interface WfSnapshotData {
  workflows: WorkflowInfo[];
  runs: Record<string, WorkflowRunInfo[]>;
  teamMap: Record<string, string>;
}

export function WorkflowsPanel({ teamId: propTeamId, defaultTeamId, projectId: propProjectId, agents, users, projects, onViewRunTasks }: { teamId: string | null; defaultTeamId?: string | null; projectId: string | null; agents: AgentInfo[]; users: HumanUserInfo[]; projects: ProjectInfo[]; onViewRunTasks?: (requirementId: string) => void }) {
  const { t } = useTranslation(['work']);
  const [workflows, setWorkflows] = useState<WorkflowInfo[]>([]);
  const [runs, setRuns] = useState<Record<string, WorkflowRunInfo[]>>({});
  const [loading, setLoading] = useState(false);
  const [runModal, setRunModal] = useState<WorkflowInfo | null>(null);
  const [runParams, setRunParams] = useState<Record<string, string>>({});
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [teams, setTeams] = useState<Array<{ id: string; name: string }>>([]);
  // Team filter owned by this panel (see WORKFLOWS_TEAM_KEY) — seeded from the
  // current project's team on first visit, then sticky.
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(() => {
    try {
      const stored = localStorage.getItem(WORKFLOWS_TEAM_KEY);
      if (stored) return stored === WORKFLOWS_TEAM_ALL ? null : stored;
    } catch { /* storage disabled — fall through to the default */ }
    return defaultTeamId ?? null;
  });
  // Multiple cards can be open at once, and the choice survives a reload.
  // The old single-slot `expandedWorkflow` made "open a second one" a surprise
  // (it silently collapsed the first) and lost the state on every navigation.
  const [expandedWorkflows, setExpandedWorkflows] = useState<Set<string>>(() =>
    readExpandedWorkflows((key) => {
      try { return localStorage.getItem(key); } catch { return null; }
    }),
  );
  const [templateDetails, setTemplateDetails] = useState<Record<string, WorkflowTemplateInfo>>({});
  const [detailState, setDetailState] = useState<Record<string, 'idle' | 'loading' | 'error' | 'ready'>>({});
  /** Tasks per run id, so the card can derive real progress instead of "N tasks". */
  const [runTasks, setRunTasks] = useState<Record<string, WorkflowTaskLike[]>>({});
  const [runTasksLoading, setRunTasksLoading] = useState<Record<string, boolean>>({});
  const [drawerRun, setDrawerRun] = useState<WorkflowRunInfo | null>(null);
  /** Workflow being sent to a chat — drives the shared SendToChatModal. */
  const [sendWorkflow, setSendWorkflow] = useState<WorkflowInfo | null>(null);
  const [manage, setManage] = useState<{
    mode: WorkflowManageMode;
    workflow: WorkflowInfo;
    yaml?: string;
    yamlLoading?: boolean;
    busy?: boolean;
    error?: string | null;
  } | null>(null);
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
  const [confirmCancelRunId, setConfirmCancelRunId] = useState<string | null>(null);
  const [pausingRunId, setPausingRunId] = useState<string | null>(null);
  const [roleCandidates, setRoleCandidates] = useState<Array<{ role: string; candidates: Array<{ agentId: string; agentName: string }>; recommended?: string }>>([]);
  const [roleOverrides, setRoleOverrides] = useState<Record<string, string>>({});
  const [runProjectId, setRunProjectId] = useState<string | null>(null);
  const [workflowTeamMap, setWorkflowTeamMap] = useState<Record<string, string>>({});

  const teamId = propTeamId ?? selectedTeamId;

  /** Single writer for the panel's team filter (state + persistence + reset). */
  const selectTeam = (next: string | null) => {
    if (next === selectedTeamId) return;
    setSelectedTeamId(next);
    setWorkflows([]);
    setRuns({});
    try {
      localStorage.setItem(WORKFLOWS_TEAM_KEY, next ?? WORKFLOWS_TEAM_ALL);
    } catch { /* storage disabled — selection just won't persist */ }
  };

  useEffect(() => {
    if (propTeamId) return;
    // SWR：teams 列表跨 tab 切换复用（重进 Workflows tab 不再打 /teams）。
    const key = '/teams';
    const hit = swrRead<{ teams: Array<{ id: string; name: string }> }>(key);
    if (hit) setTeams(hit.data.teams);
    if (hit?.fresh) return;
    api.teams.list().then(({ teams: t }) => {
      const mapped = t.map(tm => ({ id: tm.id, name: tm.name }));
      swrWrite(key, { teams: mapped });
      setTeams(mapped);
    }).catch(() => {});
  }, [propTeamId]);

  const agentMap = useMemo(() => {
    const m: Record<string, string> = {};
    for (const a of agents) m[a.id] = a.name;
    return m;
  }, [agents]);

  const refresh = useCallback(async (opts?: { force?: boolean }) => {
    const targetTeams = teamId ? [teamId] : teams.map(t => t.id);
    if (targetTeams.length === 0) return;
    // 跨 tab SWR 快照（P1-4）：重进面板先出缓存；fresh（30s 内）= 0 请求；
    // stale = 先出缓存再后台刷新。force（活跃 run 轮询 / mutation 后）跳过读缓存。
    // 网络路径 = 聚合读口 GET /api/workflow-templates（13+3 请求 → 1）。
    const snapshotKey = `/workflows/snapshot:${teamId ?? '__all__'}`;
    const hit = opts?.force ? undefined : swrRead<WfSnapshotData>(snapshotKey);
    if (hit) {
      setWorkflows(hit.data.workflows);
      setRuns(hit.data.runs);
      setWorkflowTeamMap(hit.data.teamMap);
      if (hit.fresh) { setLoading(false); return; }
    } else {
      setLoading(true);
    }
    try {
      // 聚合读口（GET /api/workflow-templates）：per-team list + per-workflow runs
      // 扇出（实测 13+3 请求）收成 1 个。条目 = WorkflowInfo 原样 + teamId + runs
      // （同生产者，无第二种形状）。runs 读失败端点整体 500（不谎报「没有运行」）。
      const { workflows: agg } = await api.workflows.templates(targetTeams, 5);
      const allWf: WorkflowInfo[] = [];
      const runsMap: Record<string, WorkflowRunInfo[]> = {};
      const teamMap: Record<string, string> = {};
      for (const w of agg) {
        const { teamId: wTeamId, runs: wRuns, ...info } = w;
        allWf.push(info);
        runsMap[w.name] = wRuns;
        teamMap[w.name] = wTeamId;
      }
      setWorkflows(allWf);
      setRuns(runsMap);
      setWorkflowTeamMap(teamMap);
      swrWrite(snapshotKey, { workflows: allWf, runs: runsMap, teamMap });
    } catch { /* ignore */ }
    setLoading(false);
  }, [teamId, teams]);

  useEffect(() => { refresh(); }, [refresh]);

  const resolveTeam = (wfName: string) => teamId ?? workflowTeamMap[wfName];

  const setExpandedPersisted = useCallback((next: Set<string>) => {
    setExpandedWorkflows(next);
    writeExpandedWorkflows(next, (key, value) => {
      try { localStorage.setItem(key, value); } catch { /* storage disabled */ }
    });
  }, []);

  const toggleExpanded = (name: string) => {
    const next = new Set(expandedWorkflows);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setExpandedPersisted(next);
  };

  const retryDetail = (name: string) =>
    setDetailState((prev) => ({ ...prev, [name]: 'idle' }));

  /**
   * Detail fetch lives in an effect keyed on the expanded set (instead of inside
   * the click handler) for two reasons: a restored card loads itself, and a
   * click paints the skeleton on the next frame rather than after the request.
   * `error` is deliberately sticky — a failing fetch must not retry forever;
   * the card shows a 重试 button instead.
   */
  useEffect(() => {
    for (const name of expandedWorkflows) {
      if (templateDetails[name] || detailState[name] === 'loading' || detailState[name] === 'error') continue;
      const tid = resolveTeam(name);
      if (!tid) continue;
      // SWR：模板详情按 (team, workflow) 缓存——重开卡片先出缓存；stale 静默后台刷新。
      const key = `/workflows/${tid}/${name}/template`;
      const hit = swrRead<WorkflowTemplateInfo & { yaml?: string }>(key);
      if (hit) {
        setTemplateDetails((prev) => ({ ...prev, [name]: hit.data }));
        setDetailState((prev) => ({ ...prev, [name]: 'ready' }));
        if (hit.fresh) continue;
        api.workflows.get(tid, name)
          .then(({ template, yaml }) => {
            const data = { ...template, yaml };
            swrWrite(key, data);
            setTemplateDetails((prev) => ({ ...prev, [name]: data }));
          })
          .catch(() => { /* stale 刷新失败保留旧内容 */ });
        continue;
      }
      setDetailState((prev) => ({ ...prev, [name]: 'loading' }));
      api.workflows
        .get(tid, name)
        .then(({ template, yaml }) => {
          const data = { ...template, yaml };
          swrWrite(key, data);
          setTemplateDetails((prev) => ({ ...prev, [name]: data }));
          setDetailState((prev) => ({ ...prev, [name]: 'ready' }));
        })
        .catch(() => setDetailState((prev) => ({ ...prev, [name]: 'error' })));
    }
    // resolveTeam reads teamId + workflowTeamMap; both are in the dep list.
  }, [expandedWorkflows, templateDetails, detailState, teamId, workflowTeamMap]);

  const tasksInflight = useRef<Set<string>>(new Set());

  /** Load a run's tasks so the card can show 3/9 instead of "9 tasks". */
  const loadRunTasks = useCallback(async (run: WorkflowRunInfo) => {
    if (!run.requirementId || tasksInflight.current.has(run.id)) return;
    // SWR：run 任务按 run.id 缓存——重进 tab 先出缓存；fresh = 0 请求。
    const key = `/workflows/runs/${run.id}/tasks`;
    const hit = swrRead<{ tasks: WorkflowTaskLike[] }>(key);
    if (hit) setRunTasks((prev) => ({ ...prev, [run.id]: hit.data.tasks }));
    if (hit?.fresh) return;
    tasksInflight.current.add(run.id);
    setRunTasksLoading((prev) => ({ ...prev, [run.id]: true }));
    try {
      const { tasks } = await api.tasks.list({ requirementId: run.requirementId, pageSize: 200 });
      const wanted = new Set(run.taskIds);
      const mine = wanted.size > 0 ? tasks.filter((task) => wanted.has(task.id)) : tasks;
      const mapped = mine.map((task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
        workflowStepId: task.workflowStepId,
        workflowRunId: task.workflowRunId,
      }));
      swrWrite(key, { tasks: mapped });
      setRunTasks((prev) => ({ ...prev, [run.id]: mapped }));
    } catch {
      setRunTasks((prev) => ({ ...prev, [run.id]: [] }));
    } finally {
      tasksInflight.current.delete(run.id);
      setRunTasksLoading((prev) => ({ ...prev, [run.id]: false }));
    }
  }, []);

  // Prefetch the latest run's tasks for every workflow — that is what the
  // collapsed card shows, so it must be there without a second click.
  useEffect(() => {
    for (const wf of workflows) {
      const latest = (runs[wf.name] ?? [])[0];
      if (latest && runTasks[latest.id] === undefined && !runTasksLoading[latest.id]) {
        void loadRunTasks(latest);
      }
    }
  }, [workflows, runs, runTasks, runTasksLoading, loadRunTasks]);

  // Poll only while something is actually moving, and never in a hidden tab.
  const activeRunsKey = useMemo(() => {
    const ids: string[] = [];
    for (const list of Object.values(runs)) {
      for (const run of list) if (isRunActive(run.status)) ids.push(run.id);
    }
    return ids.sort().join(',');
  }, [runs]);

  useEffect(() => {
    if (!activeRunsKey) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void refresh({ force: true });
    }, 4000);
    return () => window.clearInterval(timer);
  }, [activeRunsKey, refresh]);

  const openManage = async (mode: WorkflowManageMode, wf: WorkflowInfo) => {
    const cached = templateDetails[wf.name]?.yaml;
    setManage({ mode, workflow: wf, yaml: cached, yamlLoading: mode !== 'delete' && !cached, error: null });
    if (mode === 'delete' || cached) return;
    const tid = resolveTeam(wf.name);
    if (!tid) {
      setManage((prev) => (prev ? { ...prev, yamlLoading: false, error: t('work:task.workflowNoTeam', '无法确定此工作流所属的团队') } : prev));
      return;
    }
    try {
      const { template, yaml } = await api.workflows.get(tid, wf.name);
      setTemplateDetails((prev) => ({ ...prev, [wf.name]: { ...template, yaml } }));
      setDetailState((prev) => ({ ...prev, [wf.name]: 'ready' }));
      setManage((prev) => (prev && prev.workflow.name === wf.name ? { ...prev, yaml, yamlLoading: false } : prev));
    } catch (err) {
      setManage((prev) => (prev ? { ...prev, yamlLoading: false, error: err instanceof Error ? err.message : String(err) } : prev));
    }
  };

  const submitManage = async ({ name, yaml }: { name?: string; yaml?: string }) => {
    if (!manage) return;
    const tid = resolveTeam(manage.workflow.name);
    if (!tid) {
      setManage((prev) => (prev ? { ...prev, error: t('work:task.workflowNoTeam', '无法确定此工作流所属的团队') } : prev));
      return;
    }
    setManage((prev) => (prev ? { ...prev, busy: true, error: null } : prev));
    try {
      if (manage.mode === 'edit') await api.workflows.update(tid, manage.workflow.name, yaml ?? '');
      else if (manage.mode === 'duplicate') {
        // The file name and the template's `name:` field are two identities —
        // rewriting both here is what stops a copy from claiming to be the
        // original.
        const copyName = name ?? '';
        const copyYaml = prepareDuplicateYaml(yaml ?? '', copyName, parseYaml, stringifyYaml);
        await api.workflows.create(tid, copyName, copyYaml);
      } else await api.workflows.remove(tid, manage.workflow.name);

      const name0 = manage.workflow.name;
      setManage(null);
      setTemplateDetails((prev) => {
        const next = { ...prev };
        delete next[name0];
        return next;
      });
      setDetailState((prev) => ({ ...prev, [name0]: 'idle' }));
      invalidateApiCache();
      await refresh({ force: true });
    } catch (err) {
      setManage((prev) => (prev ? { ...prev, busy: false, error: err instanceof Error ? err.message : String(err) } : prev));
    }
  };

  const openRunModal = (wf: WorkflowInfo) => {
    const defaults: Record<string, string> = {};
    for (const p of wf.params ?? []) {
      if (p.default) defaults[p.name] = p.default;
    }
    setRunParams(defaults);
    setError(null);
    setRoleCandidates([]);
    setRoleOverrides({});
    const lastProject = localStorage.getItem(`markus_wf_project_${wf.name}`) ?? localStorage.getItem('markus_wf_project_last');
    const validLast = lastProject && projects.some(p => p.id === lastProject) ? lastProject : null;
    setRunProjectId(propProjectId ?? validLast ?? projects[0]?.id ?? null);
    setRunModal(wf);

    const tid = resolveTeam(wf.name);
    if (tid) {
      api.workflows.roles(tid, wf.name)
        .then(({ roles }) => setRoleCandidates(roles))
        .catch(() => {});
    }
  };

  const startRun = async () => {
    const effectiveProjectId = runProjectId ?? projects[0]?.id;
    const effectiveTeamId = runModal ? resolveTeam(runModal.name) : undefined;
    if (!runModal || !effectiveTeamId || !effectiveProjectId) {
      setError(!effectiveProjectId
        ? t('work:task.workflowNoProject', 'Please select a project')
        : t('work:task.workflowNoTeam', 'Cannot determine team for this workflow'));
      return;
    }
    setStarting(true);
    setError(null);
    try {
      let mapping: Record<string, string> | undefined;
      if (roleCandidates.length > 0) {
        mapping = {};
        for (const rc of roleCandidates) {
          mapping[rc.role] = roleOverrides[rc.role] ?? rc.recommended ?? '';
        }
      }
      await api.workflows.startRun(effectiveTeamId, runModal.name, effectiveProjectId, runParams, mapping);
      localStorage.setItem(`markus_wf_project_${runModal.name}`, effectiveProjectId);
      localStorage.setItem('markus_wf_project_last', effectiveProjectId);
      setRunModal(null);
      refresh({ force: true });
    } catch (err) {
      setError(String(err));
    }
    setStarting(false);
  };

  if (!teamId && teams.length === 0 && !propTeamId) {
    return (
      <div className="flex-1 flex items-center justify-center text-fg-tertiary text-sm">
        {t('work:task.selectProjectForWorkflows', 'Select a project with a team to view workflows')}
      </div>
    );
  }

  if (loading && workflows.length === 0) {
    return <div className="flex-1 flex items-center justify-center text-fg-tertiary text-sm">{t('work:task.workflowLoading', 'Loading...')}</div>;
  }

  const cancelRun = async (runId: string) => {
    setCancellingRunId(runId);
    setConfirmCancelRunId(null);
    try {
      await api.workflows.cancelRun(runId);
      refresh({ force: true });
    } catch { /* ignore */ }
    setCancellingRunId(null);
  };

  const togglePauseRun = async (run: WorkflowRunInfo) => {
    setPausingRunId(run.id);
    try {
      if (run.status === 'running') {
        await api.workflows.pauseRun(run.id);
      } else if ((run.status as string) === 'paused') {
        await api.workflows.resumeRun(run.id);
      }
      refresh({ force: true });
    } catch { /* ignore */ }
    setPausingRunId(null);
  };

  const viewRunTasks = (run: WorkflowRunInfo) => {
    if (run.requirementId && onViewRunTasks) {
      onViewRunTasks(run.requirementId);
    }
  };

  const hasRequiredMissing = runModal && (runModal.params ?? []).some(p => p.required && !runParams[p.name]?.trim());

  /**
   * Deep-link into the owning team's manager chat, prefilled with the workflow
   * reference. This used to be a 10px grey text span *inside* the card's click
   * target — invisible as an action and a mis-click hazard. It is now an
   * explicit menu item ("发送到智能体对话").
   */
  /** Task board deep-link — the drawer/step modal use it to open a step's task. */
  const openTaskById = (taskId: string) => {
    navBus.navigate(PAGE.WORK, { openTask: taskId });
  };

  /**
   * Edit one step of a workflow *template*.
   *
   * Writes the whole YAML back through the existing `PUT .../workflows/:name`,
   * so the server's parser stays the only validator and there is no second
   * serialiser to drift. Re-serialising reformats the file (comments and key
   * order are not preserved) — acceptable for agent-generated templates, and far
   * better than a step-level side table.
   */
  const saveWorkflowStep = async (
    wfName: string,
    stepId: string,
    patch: { name?: string; role?: string; prompt?: string },
  ) => {
    const tid = resolveTeam(wfName);
    if (!tid) throw new Error(t('work:task.workflowNoTeam', '无法确定此工作流所属的团队'));

    let yamlText = templateDetails[wfName]?.yaml;
    if (!yamlText) {
      const fetched = await api.workflows.get(tid, wfName);
      yamlText = fetched.yaml;
      if (!yamlText) throw new Error(t('work:task.workflowNoYaml', '模板缺少原始 YAML，无法编辑'));
    }

    const doc = parseYaml(yamlText) as { steps?: Array<Record<string, unknown>> } | null;
    const step = doc?.steps?.find((entry) => entry?.['id'] === stepId);
    if (!doc || !step) throw new Error(t('work:task.stepNotFound', { stepId }));

    if (patch.name !== undefined) step['name'] = patch.name;
    if (patch.role !== undefined) step['role'] = patch.role;
    if (patch.prompt !== undefined) step['prompt'] = patch.prompt;

    await api.workflows.update(tid, wfName, stringifyYaml(doc));
    invalidateApiCache();

    const { template, yaml } = await api.workflows.get(tid, wfName);
    setTemplateDetails((prev) => ({ ...prev, [wfName]: { ...template, yaml } }));
    setDetailState((prev) => ({ ...prev, [wfName]: 'ready' }));
  };

  /**
   * "Send to chat" goes through the shared `SendToChatModal` — the same picker a
   * task or requirement uses — instead of silently picking the team manager and
   * navigating. The recipient is the user's choice, not the platform's.
   */
  const sendWorkflowToChat = (wf: WorkflowInfo) => setSendWorkflow(wf);

  const workflowChipLabel = (wf: WorkflowInfo) => wf.displayName || wf.name;
  const workflowChipContent = (wf: WorkflowInfo) =>
    `@[${wf.displayName || wf.name}](workflow:${wf.name})`;
  const workflowDefaultTarget = (wf: WorkflowInfo) => {
    const wfTeamId = resolveTeam(wf.name);
    const teamManager = wfTeamId
      ? agents.find(a => a.teamId === wfTeamId && a.agentRole === 'manager')
      : undefined;
    return resolveDefaultChatTarget(teamManager?.id, agents, users);
  };

  return (
    <div className="flex-1 min-h-0 overflow-auto px-4 py-5" data-testid="workflows-panel">
      {!propTeamId && teams.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 mb-4">
          <button
            onClick={() => selectTeam(null)}
            className={`px-3 py-1.5 text-xs rounded-lg font-medium transition-colors ${selectedTeamId === null ? 'bg-brand-600 text-on-brand' : 'bg-surface-secondary border border-border-default/50 text-fg-secondary hover:text-fg-primary hover:border-border-default'}`}
          >
            {t('work:task.all', 'All')}
          </button>
          {teams.map(tm => (
            <button
              key={tm.id}
              onClick={() => selectTeam(tm.id)}
              className={`px-3 py-1.5 text-xs rounded-lg font-medium transition-colors ${selectedTeamId === tm.id ? 'bg-brand-600 text-on-brand' : 'bg-surface-secondary border border-border-default/50 text-fg-secondary hover:text-fg-primary hover:border-border-default'}`}
            >
              {tm.name}
            </button>
          ))}
        </div>
      )}
      {workflows.length === 0 && !loading ? (
        <div className="flex-1 flex items-center justify-center px-4">
          <WorkflowHowItWorks teamId={teamId} agents={agents} />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 max-w-4xl min-w-0" data-testid="workflows-list">
          {workflows.map((wf) => {
            const wfRuns = runs[wf.name] ?? [];
            const latestRun = wfRuns[0];
            const roleNameFor = (role: string) => {
              const agentId = latestRun?.roleMapping?.[role];
              return agentId ? agents.find((a) => a.id === agentId)?.name : undefined;
            };
            return (
              <WorkflowCard
                key={wf.name}
                workflow={wf}
                detail={templateDetails[wf.name]}
                detailState={detailState[wf.name] ?? 'idle'}
                onRetryDetail={() => retryDetail(wf.name)}
                expanded={expandedWorkflows.has(wf.name)}
                onToggle={() => toggleExpanded(wf.name)}
                runs={wfRuns}
                runTasks={runTasks}
                onRun={() => openRunModal(wf)}
                onOpenRun={(run) => {
                  setDrawerRun(run);
                  void loadRunTasks(run);
                }}
                onSaveStep={(stepId, patch) => saveWorkflowStep(wf.name, stepId, patch)}
                roleAgentName={roleNameFor}
                onSendToAgent={() => sendWorkflowToChat(wf)}
                onEdit={() => void openManage('edit', wf)}
                onDuplicate={() => void openManage('duplicate', wf)}
                onDelete={() => void openManage('delete', wf)}
              />
            );
          })}
          <WorkflowHowItWorks teamId={teamId} agents={agents} compact />
        </div>
      )}

      {drawerRun && (
        <WorkflowRunDrawer
          workflow={workflows.find((w) => w.name === drawerRun.workflowName) ?? { name: drawerRun.workflowName, displayName: drawerRun.workflowName, description: '', version: '', roles: [], hasSchedule: false, stepCount: 0 }}
          run={drawerRun}
          detail={templateDetails[drawerRun.workflowName]}
          tasks={runTasks[drawerRun.id]}
          tasksLoading={runTasksLoading[drawerRun.id]}
          onClose={() => setDrawerRun(null)}
          onPauseResume={() => void togglePauseRun(drawerRun)}
          onCancel={() => setConfirmCancelRunId(drawerRun.id)}
          onViewTasks={() => {
            viewRunTasks(drawerRun);
            setDrawerRun(null);
          }}
          pausing={pausingRunId === drawerRun.id}
          onOpenTask={(taskId) => {
            setDrawerRun(null);
            openTaskById(taskId);
          }}
          roleAgentName={(role) => {
            const agentId = drawerRun.roleMapping?.[role];
            return agentId ? agents.find((a) => a.id === agentId)?.name : undefined;
          }}
        />
      )}

      {manage && (
        <WorkflowManageModal
          mode={manage.mode}
          workflow={manage.workflow}
          yaml={manage.yaml}
          yamlLoading={manage.yamlLoading}
          busy={manage.busy}
          error={manage.error}
          onClose={() => setManage(null)}
          onSubmit={submitManage}
        />
      )}

      {/* Same picker a task/requirement uses — the recipient is the user's choice. */}
      {sendWorkflow && (
        <SharedSendToChatModal
          chipKind="workflow"
          chipLabel={workflowChipLabel(sendWorkflow)}
          chipContent={workflowChipContent(sendWorkflow)}
          agents={agents}
          users={users}
          defaultTarget={workflowDefaultTarget(sendWorkflow)}
          onClose={() => setSendWorkflow(null)}
        />
      )}

      {/* Run modal */}
      {runModal && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-50" onClick={() => setRunModal(null)}>
          <div className="bg-surface-secondary border border-border-default rounded-xl p-6 w-full max-w-md shadow-2xl" onClick={e => e.stopPropagation()}>
            <h3 className="text-sm font-semibold text-fg-primary mb-1">{t('work:task.workflowRunTitle', 'Run: {{name}}', { name: runModal.displayName || runModal.name })}</h3>
            <p className="text-xs text-fg-tertiary mb-4">{runModal.description}</p>
            {(runModal.params ?? []).length > 0 && (
              <div className="space-y-3 mb-4">
                {(runModal.params ?? []).map(p => (
                  <div key={p.name}>
                    <label className="block text-xs text-fg-secondary mb-1">
                      {p.label || p.name}
                      {p.required && <span className="text-red-400 ml-1">*</span>}
                    </label>
                    {p.type === 'enum' && p.options ? (
                      <SearchableSelect
                        options={[{ value: '', label: '—' }, ...p.options.map(opt => ({ value: opt, label: opt }))]}
                        value={runParams[p.name] ?? ''}
                        onChange={v => setRunParams(prev => ({ ...prev, [p.name]: v }))}
                        placeholder="—"
                        className="w-full"
                      />
                    ) : (
                      <textarea
                        value={runParams[p.name] ?? ''}
                        onChange={e => {
                          setRunParams(prev => ({ ...prev, [p.name]: e.target.value }));
                          const el = e.target;
                          el.style.height = 'auto';
                          const lineH = parseFloat(getComputedStyle(el).lineHeight) || 18;
                          el.style.height = Math.min(el.scrollHeight, lineH * 7) + 'px';
                        }}
                        placeholder={p.default ?? ''}
                        rows={1}
                        className="input-field text-xs w-full resize-none overflow-y-auto"
                        style={{ maxHeight: `${7 * 1.5}em` }}
                      />
                    )}
                  </div>
                ))}
              </div>
            )}
            {roleCandidates.length > 0 && (
              <div className="mb-4">
                <p className="text-[10px] text-fg-tertiary font-medium mb-2 uppercase tracking-wider">{t('work:task.roles', 'Roles')}</p>
                <div className="space-y-2">
                  {roleCandidates.map(rc => (
                    <div key={rc.role} className="flex items-center gap-2">
                      <span className="text-xs text-fg-secondary w-24 shrink-0 font-medium">{rc.role}</span>
                      <SearchableSelect
                        options={rc.candidates.map(c => ({ value: c.agentId, label: c.agentName + (c.agentId === rc.recommended ? ' ★' : '') }))}
                        value={roleOverrides[rc.role] ?? rc.recommended ?? ''}
                        onChange={v => setRoleOverrides(prev => ({ ...prev, [rc.role]: v }))}
                        className="flex-1"
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div className="mb-4">
              <label className="block text-xs text-fg-secondary mb-1">
                {t('work:task.workflowProject', 'Project')}
              </label>
              <SearchableSelect
                options={[{ value: '', label: t('work:task.workflowSelectProject', '— Select a project —') }, ...projects.map(p => ({ value: p.id, label: p.name }))]}
                value={runProjectId ?? ''}
                onChange={v => { const val = v || null; setRunProjectId(val); setError(null); if (val) localStorage.setItem('markus_wf_project_last', val); }}
                placeholder={t('work:task.workflowSelectProject', '— Select a project —')}
                className="w-full"
              />
            </div>
            {error && <p className="text-xs text-red-400 mb-3">{error}</p>}
            <div className="flex justify-end gap-2">
              <button onClick={() => setRunModal(null)} className="btn-secondary text-xs px-4 py-1.5">{t('work:task.workflowCancel', 'Cancel')}</button>
              <button onClick={startRun} disabled={starting || !!hasRequiredMissing} className="btn-primary text-xs px-4 py-1.5">
                {starting ? t('work:task.workflowStarting', 'Starting...') : t('work:task.workflowStartRun', 'Start Run')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Cancel confirmation modal */}
      {confirmCancelRunId && (() => {
        // 让用户在按"确认"之前看到真实影响面：这次到底会取消几个未完成任务。
        const target = Object.values(runs).flat().find(r => r.id === confirmCancelRunId);
        const tasks = target ? runTasks[target.id] : undefined;
        const total = target?.taskIds.length ?? 0;
        const cancellable = tasks ? tasks.filter(t => !isTerminalStatus(t.status)).length : null;
        return (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-50" onClick={() => setConfirmCancelRunId(null)}>
          <div className="bg-surface-secondary border border-border-default rounded-xl p-6 w-full max-w-sm shadow-2xl" onClick={e => e.stopPropagation()}>
            <h3 className="text-sm font-semibold text-fg-primary mb-2">{t('work:task.workflowConfirmCancelTitle', 'Cancel Workflow Run')}</h3>
            <p className="text-xs text-fg-secondary mb-2">{t('work:task.workflowConfirmCancelDesc', 'This will cancel all running and pending tasks in this workflow run. This action cannot be undone.')}</p>
            {cancellable !== null ? (
              <p className="text-xs font-medium text-fg-primary mb-5">
                {t('work:task.workflowCancelScope', '将取消 {{count}} 个未完成任务（该运行共 {{total}} 个）', { count: cancellable, total })}
              </p>
            ) : (
              <p className="text-xs text-fg-tertiary mb-5">
                {t('work:task.workflowCancelScopeUnknown', '该运行共有 {{total}} 个任务（正在统计其中未完成的数量）', { total })}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button onClick={() => setConfirmCancelRunId(null)} className="btn-secondary text-xs px-4 py-1.5">{t('work:task.workflowNo', 'No')}</button>
              <button onClick={() => cancelRun(confirmCancelRunId)} disabled={cancellingRunId === confirmCancelRunId} className="px-4 py-1.5 bg-red-600 hover:bg-red-500 text-white text-xs rounded-lg font-medium transition-colors">
                {cancellingRunId === confirmCancelRunId ? t('work:task.workflowCancelling', 'Cancelling...') : t('work:task.workflowConfirmCancelBtn', 'Confirm Cancel')}
              </button>
            </div>
          </div>
        </div>
        );
      })()}
    </div>
  );
}

// ─── Kanban 卡片（P1-3）：memo 组件，props = 单行数据 + 已解析原始值 ────────────
//
// 原来 map 内联 JSX 每行每渲染都新建对象；setBoard 后 200+ 行全量重渲
// （tab 切换 182ms 长任务的渲染侧根因）。提成组件后：行对象身份由
// mergeBoardPreservingIdentity 保持，badge/chip 以字符串或 memo 词表传入，
// handler 全部 useCallback ⇒ 未变行跳过重渲。

const PRIORITY_DOT: Record<string, string> = { urgent: 'bg-red-500', high: 'bg-amber-500', medium: 'bg-blue-500', low: 'bg-gray-400' };

type TranslateFn = (key: string, opts?: Record<string, unknown>) => string;

const KanbanReqCard = memo(function KanbanReqCard({
  req, badge, reqProjectName, creatorName, isSelected, t,
  onDragStart, onDragEnd, onSelect, onApprove, onReject,
}: {
  req: RequirementInfo;
  badge: { label: string; cls: string };
  reqProjectName?: string | null;
  creatorName: string;
  isSelected: boolean;
  t: TranslateFn;
  onDragStart: (e: DragEvent<HTMLDivElement>, req: RequirementInfo) => void;
  onDragEnd: (e: DragEvent<HTMLDivElement>) => void;
  onSelect: (req: RequirementInfo) => void;
  onApprove: (id: string) => void;
  onReject: (id: string) => void;
}) {

  const isAgent = req.source === 'agent';
  const needsReview = isAgent && req.status === 'pending';
  return (
    <div data-work-item-id={req.id} role="button" tabIndex={0} draggable
      onDragStart={e => onDragStart(e, req)} onDragEnd={onDragEnd}
      onClick={() => onSelect(req)} onKeyDown={e => e.key === 'Enter' && onSelect(req)}
      className={`group rounded-lg p-2.5 border border-transparent transition-all cursor-grab active:cursor-grabbing
        ${needsReview ? 'bg-amber-500/[0.06] border-amber-500/30 ring-1 ring-amber-500/15' : 'bg-surface-elevated/80 hover:bg-surface-elevated border-border-default/50 hover:border-brand-400/40'}
        ${isSelected ? '!bg-brand-500/25 !border-brand-500/50 ring-1 ring-brand-500/40' : ''}`}>
      <div className="flex items-center gap-1.5 mb-1">
        <span className="w-1 h-1 rounded-full bg-purple-500 shrink-0" />
        <span className="text-[10px] font-semibold text-purple-500 uppercase tracking-wide shrink-0">{t('work:task.requirementShort')}</span>
        <span className={`text-[10px] px-1.5 py-0.5 rounded-md shrink-0 ml-auto ${badge.cls}`}>{badge.label}</span>
      </div>
      <div className="text-[13px] font-medium leading-snug text-fg-primary line-clamp-2 mb-1" title={req.title}>{req.title}</div>
      {req.description && <div className="text-[11px] text-fg-tertiary line-clamp-1 mb-1.5">{req.description}</div>}
      <div className="flex items-center justify-between mt-auto pt-1.5 border-t border-border-default/20">
        <div className="flex items-center gap-1.5">
          {reqProjectName && <span className="text-[10px] px-1.5 py-0.5 bg-surface-overlay/60 text-fg-secondary rounded truncate max-w-[90px]" title={reqProjectName}>{reqProjectName}</span>}
          <span className="text-[10px] text-fg-tertiary">{req.priority}</span>
          <span className="text-[10px] text-fg-muted">{t('work:task.byCreator', { name: creatorName })}</span>
        </div>
        <div className="flex items-center gap-1">
          {req.goalConfig?.loopEnabled && <span className="text-[10px] text-brand-500/70 bg-brand-500/8 px-1.5 py-0.5 rounded-md" title={req.goalConfig.completionCriteria}><Icon name="target" size={10} className="inline-block align-[-0.125em]" /> {req.goalConfig.currentIteration}/{req.goalConfig.maxIterations}</span>}
          {req.taskIds.length > 0 && <span className="text-[10px] text-brand-500/70 bg-brand-500/8 px-1.5 py-0.5 rounded-md"><Icon name="clipboard" size={10} className="inline-block align-[-0.125em]" /> {req.taskIds.length}</span>}
        </div>
      </div>
      {needsReview && (
        <div className="flex items-center gap-2 mt-2 pt-2 border-t border-amber-500/15">
          <button onClick={e => { e.stopPropagation(); onApprove(req.id); }}
            className="flex-1 py-1 bg-green-600 hover:bg-green-500 text-white text-[10px] rounded-md font-medium transition-colors">{t('work:task.approve')}</button>
          <button onClick={e => { e.stopPropagation(); onReject(req.id); }}
            className="flex-1 py-1 border border-red-500/30 hover:bg-red-500/10 text-red-500 text-[10px] rounded-md font-medium transition-colors">{t('work:task.reject')}</button>
        </div>
      )}
    </div>
  );
});

const KanbanTaskCard = memo(function KanbanTaskCard({
  task, chipLabel, chipCls, schedLabel, taskProjName, taskReqTitle,
  taskCreatorName, assigneeName, assigneeDotClass, blockedReason, isSelected, t,
  onDragStart, onDragEnd, onSelect,
}: {
  task: TaskInfo;
  chipLabel?: string;
  chipCls?: string;
  schedLabel: string | null;
  taskProjName: string | null;
  taskReqTitle: string | null;
  taskCreatorName: string | null;
  assigneeName?: string;
  assigneeDotClass: string;
  blockedReason?: string;
  isSelected: boolean;
  t: TranslateFn;
  onDragStart: (e: DragEvent<HTMLDivElement>, task: TaskInfo) => void;
  onDragEnd: (e: DragEvent<HTMLDivElement>) => void;
  onSelect: (task: TaskInfo) => void;
}) {

  const subCount = task.subtasks?.length ?? 0;
  const isApprovalTask = task.status === 'pending';
  const isSchedTask = task.taskType === 'scheduled' && !!task.scheduleConfig;
  const cardNeedsHuman = blockedReason === 'hold';
  return (
    <div data-work-item-id={task.id} role="button" tabIndex={0} aria-label={task.title} draggable={!isApprovalTask}
      onDragStart={e => !isApprovalTask && onDragStart(e, task)} onDragEnd={onDragEnd}
      onClick={() => onSelect(task)} onKeyDown={e => e.key === 'Enter' && onSelect(task)}
      className={`group rounded-lg p-2.5 border border-transparent transition-all ${
        cardNeedsHuman
          ? `${BLOCKED_TONE.hold.card} cursor-pointer`
          : isApprovalTask
          ? 'bg-amber-500/[0.06] border-amber-500/30 ring-1 ring-amber-500/15 cursor-pointer'
          : isSchedTask
            ? 'bg-blue-500/[0.04] border-blue-500/20 hover:border-blue-400/40 cursor-pointer'
            : 'bg-surface-elevated/80 hover:bg-surface-elevated border-border-default/50 hover:border-brand-400/40 cursor-grab active:cursor-grabbing'
      } ${isSelected ? '!bg-brand-500/25 !border-brand-500/50 ring-1 ring-brand-500/40' : ''}`}>
      <div className="flex items-center gap-1.5 mb-1">
        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${PRIORITY_DOT[task.priority] ?? 'bg-gray-400'}`} title={task.priority} />
        {isSchedTask && <span className="text-blue-500 shrink-0" title={schedLabel ?? 'Scheduled'}><svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.3"/></svg></span>}
        {isSchedTask && schedLabel && <span className="text-[9px] px-1.5 py-0.5 rounded-md bg-blue-500/10 text-blue-500 whitespace-nowrap">{schedLabel}</span>}
        {chipLabel && <span className={`text-[10px] px-1.5 py-0.5 rounded-md ml-auto shrink-0 ${chipCls}`}>{chipLabel}</span>}
        {cardNeedsHuman && <span className={`text-[10px] px-1.5 py-0.5 rounded-md shrink-0 font-medium ${BLOCKED_TONE.hold.chip}`}><Icon name="alert-triangle" size={11} className="inline-block align-[-0.125em]" /></span>}
      </div>
      <div className="text-[13px] font-medium leading-snug text-fg-primary line-clamp-2 mb-1" title={task.title}>{task.title}</div>
      {task.description && <div className="text-[11px] text-fg-tertiary line-clamp-1 mb-1.5">{task.description}</div>}
      {(taskProjName || taskReqTitle || (task.blockedBy && task.blockedBy.length > 0)) && (
        <div className="flex flex-wrap gap-1 mb-1.5">
          {taskProjName && <span className="text-[10px] px-1.5 py-0.5 bg-surface-overlay/60 text-fg-secondary rounded-md truncate max-w-[100px]" title={taskProjName}>{taskProjName}</span>}
          {taskReqTitle && <span className="text-[10px] px-1.5 py-0.5 bg-brand-500/8 text-brand-500 rounded-md truncate max-w-[110px]" title={taskReqTitle}># {taskReqTitle}</span>}
          {task.blockedBy && task.blockedBy.length > 0 && <span className="text-[10px] px-1.5 py-0.5 bg-amber-500/10 text-amber-600 rounded-md"><Icon name="hourglass" size={10} className="inline-block align-[-0.125em]" /> {t('work:dag.depCount', { count: task.blockedBy.length })}</span>}
        </div>
      )}
      <div className="flex items-center justify-between mt-auto pt-1.5 border-t border-border-default/20">
        <div className="flex items-center gap-1.5">
          {taskCreatorName && <span className="text-[10px] text-fg-muted" title={t('work:task.byCreator', { name: taskCreatorName })}>{t('work:task.byCreator', { name: taskCreatorName })}</span>}
        </div>
        <div className="flex items-center gap-1.5">
          {subCount > 0 && <span className="text-[10px] text-fg-tertiary">⋮ {subCount}</span>}
          {task.notes && task.notes.length > 0 && <span className="text-[10px] text-fg-tertiary"><Icon name="pencil-line" size={10} className="inline-block align-[-0.125em]" /> {task.notes.length}</span>}
          {task.assignedAgentId && (
            <span className="text-[10px] text-brand-500 bg-brand-500/8 px-1.5 py-0.5 rounded-md flex items-center gap-1">
              <span className={`w-1.5 h-1.5 rounded-full ${assigneeDotClass}`} />
              {assigneeName}
            </span>
          )}
        </div>
      </div>
    </div>
  );
});

/**
 * 用 WS 事件 payload 里的整条 requirement 替换列表中的那一行（行身份 = id）。
 *
 * 事件 payload 来自 `requirementService.broadcast(type, req)` —— 与服务端
 * `GET /api/requirements` 的列表项是同一个对象 ⇒ 就地替换等价于重新拉全表。
 * 返回新数组；未命中（新需求 / 形状不认识）或内容没变时返回 null（调用方走回退路径）。
 */
function patchRequirementInList(prev: RequirementInfo[], p?: Record<string, unknown>): RequirementInfo[] | null {
  const id = (p?.id ?? p?.requirementId) as string | undefined;
  if (!id || typeof p?.status !== 'string' || typeof p?.title !== 'string') return null;
  const i = prev.findIndex(r => r.id === id);
  if (i < 0) return null;
  const cur = prev[i]!;
  if (cur.status === (p.status as string) && cur.updatedAt === (p.updatedAt as string | undefined)) return prev;
  const next = prev.slice();
  next[i] = { ...cur, ...(p as unknown as Partial<RequirementInfo>) } as RequirementInfo;
  return next;
}

export function WorkPage({ authUser, previewMode, previewData }: { authUser?: AuthUser; previewMode?: boolean; previewData?: WorkPreviewData } = {}) {
  const { t } = useTranslation(['work', 'common']);
  const isActive = usePageActive(PAGE.WORK);
  const boardColumns = useMemo(() => BOARD_COLUMNS_BASE.map(c => ({ ...c, label: t(`work:boardColumn.${c.id}`) })), [t]);
  const subStatusBadges = useMemo(() => buildSubStatusBadges(t), [t]);
  const reqStatusBadges = useMemo(() => buildReqStatusBadges(t), [t]);
  const isMobile = useIsMobile();
  const layout = useLayout();
  const layoutLeftCollapsed = layout?.leftCollapsed ?? false;

  // L1 project sidebar — W1: collapse has ONE owner (LayoutContext rails
  // two-layer, consumed as layoutLeftCollapsed above). No local mirror, no
  // sync effect — the old pair let Work's toggle and the panel-transition
  // effect fight over two copies (LN-4/LN-12). Preview/mobile force-expand
  // stays a page-local concern.
  const l1Collapsed = previewMode || isMobile ? false : layoutLeftCollapsed;

  const projectSidebar = useResizablePanel(L1_PANEL);

  const [mobileShowDetail, setMobileShowDetail] = useState(false);
  const mobileShowDetailRef = useRef(mobileShowDetail);
  mobileShowDetailRef.current = mobileShowDetail;
  // A task/requirement detail on a phone is a sub-page: the bottom nav belongs
  // to the board/list view, not to a full-screen detail.
  useEffect(() => {
    setMobileNavDepth(PAGE.WORK, isMobile && mobileShowDetail ? 1 : 0);
    return () => setMobileNavDepth(PAGE.WORK, 0);
  }, [isMobile, mobileShowDetail]);
  // ── State ──
  const [projects, setProjects] = useState<ProjectInfo[]>(previewData?.projects ?? []);
  const [viewMode, setViewMode] = useState<ViewMode>('all');
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [rightDetailMode, setRightDetailMode] = useState<RightDetailMode>('closed');
  const [navFocus, setNavFocus] = useState<NavFocus>('projects');
  const [board, setBoard] = useState<Record<string, TaskInfo[]>>(previewData?.board ?? {});
  /**
   * Authoritative per-status totals from the server, independent of any bucket cap.
   *
   * The board arrays are truncated server-side (terminal statuses keep only the
   * most recent DEFAULT_BOARD_TERMINAL_LIMIT rows) so a lifetime of archived work
   * cannot bloat every load. Deriving the displayed count from `board` therefore
   * under-reports it — measured: the "已归档" label said 100 while the org had
   * 1 611 archived tasks, which reads exactly like data loss.
   */
  const [boardCounts, setBoardCounts] = useState<Record<string, number>>({});
  /**
   * taskboard:delta 契约（docs/architecture/taskboard-delta.md）的本地状态：
   * - `boardRevRef`：最近一次**未过滤默认板** GET 返回的 epoch/seq（delta 的起点）。
   *   项目作用域板不接收 delta（契约 §5 范围）⇒ 置 null ⇒ delta 全忽略。
   * - `boardScopeRef`：板面当前持有数据的范围。task:update / task:create 处理器
   *   据此决定是否需要防抖全量重拉（默认板由 delta 治理，项目板 v1 沿用重拉）。
   * 唯一写者：refreshBoard（同一事实一个写者）。
   */
  const boardRevRef = useRef<TaskBoardRev | null>(null);
  const boardScopeRef = useRef<'default' | 'project'>('default');
  const [agents, setAgents] = useState<AgentInfo[]>(previewData?.agents ?? []);
  const [teams, setTeams] = useState<Array<{ id: string; name: string }>>([]);
  const [users, setUsers] = useState<HumanUserInfo[]>(previewData?.users ?? []);
  const [allRequirements, setAllRequirements] = useState<RequirementInfo[]>(previewData?.allRequirements ?? []);
  /** Milestones of the SELECTED project (progress derived server-side, never counted here). */
  const [milestones, setMilestones] = useState<MilestoneInfo[]>([]);
  /** Active milestone filter: MILESTONE_ALL | MILESTONE_NONE (未归属) | milestone id. */
  const [milestoneFilter, setMilestoneFilter] = useState<string>(MILESTONE_ALL);

  /** Load the selected project's milestones (progress is derived server-side). */
  const refreshMilestones = useCallback(async (projectId?: string | null) => {
    if (!projectId) { setMilestones([]); return; }
    try {
      const { milestones: list } = await api.milestones.list({ projectId });
      setMilestones(list ?? []);
    } catch {
      // A milestone list is supporting context, not the page — keep the previous list and let
      // the board's own error surface carry the message rather than blanking the section.
    }
  }, []);

  useEffect(() => {
    void refreshMilestones(viewMode === 'project' ? selectedProjectId : null);
  }, [viewMode, selectedProjectId, refreshMilestones]);
  const [loading, setLoading] = useState(previewData ? false : true);
  const [flash, setFlash] = useState('');
  const openCreateReq = useCallback(() => {
    setReqProjectId(selectedProjectId ?? '');
    setReqMilestoneId(milestoneFilter !== MILESTONE_ALL && milestoneFilter !== MILESTONE_NONE ? milestoneFilter : '');
    setShowCreateReq(true);
  }, [selectedProjectId, milestoneFilter]);

  // Quick capture from the todo-group placeholder row.
  // A requirement is an idea and humans create auto-approved requirements, so we
  // create it in place (seed the description with the title). A task needs an
  // assignee + reviewer, so we pre-fill the create dialog instead of creating a
  // half-specified task.
  const handleQuickCreateReq = async (title: string) => {
    if (!selectedProjectId) {
      // No project in scope → fall back to the full dialog with the title pre-filled.
      setReqTitle(title);
      openCreateReq();
      return;
    }
    try {
      const { requirement } = await api.requirements.create({
        title, description: title, priority: 'medium', projectId: selectedProjectId,
        // D2 requires criteria at the single creation point; quick capture seeds it with the
        // title — same quality bar as the seeded description above, refined later in the dialog.
        completionCriteria: title,
        milestoneId: milestoneFilter !== MILESTONE_ALL && milestoneFilter !== MILESTONE_NONE ? milestoneFilter : undefined,
      });
      msg(t('work:task.quickAddReqDone', { title }));
      // 新需求会由 WS `requirement:created` 触发一次全表刷新（新行不在本地列表里 ⇒
      // 就地替换不命中）。只有 WS 断开时才在这里主动补拉。
      if (!wsClient.isConnected()) void refreshRequirements();
      if (requirement) forceOpenReq(requirement);
    } catch (e) {
      msg(t('work:task.errorGeneric', { message: String(e) }));
    }
  };

  const handleQuickCreateTask = (title: string) => {
    setTaskTitle(title);
    setTaskProjectId(selectedProjectId ?? '');
    setShowCreateTask(true);
    msg(t('work:task.quickAddTaskHint'));
  };

  // Create modals
  const [showCreateProject, setShowCreateProject] = useState(false);
  /** Project detail modal (gear button). Pure UI state — not part of any route. */
  const [projectModalId, setProjectModalId] = useState<string | null>(null);

  const [showCreateTask, setShowCreateTask] = useState(false);
  const [taskTitle, setTaskTitle] = useState('');
  const [taskDesc, setTaskDesc] = useState('');
  const [taskPriority, setTaskPriority] = useState('medium');
  const [taskAssignTo, setTaskAssignTo] = useState('');
  const [taskReviewer, setTaskReviewer] = useState('');
  const [taskProjectId, setTaskProjectId] = useState<string>('');
  const [taskRequirementId, setTaskRequirementId] = useState<string>('');
  const [taskBlockedBy, setTaskBlockedBy] = useState<string[]>([]);
  const [taskType, setTaskType] = useState<'standard' | 'scheduled'>('standard');
  const [taskScheduleDraft, setTaskScheduleDraft] = useState<ScheduleDraft>(() => defaultScheduleDraft());
  const [taskCreateError, setTaskCreateError] = useState('');
  const [taskCreating, setTaskCreating] = useState(false);
  // Inline quick-create so the flow is never interrupted by a missing project/requirement.
  const [inlineProjectFor, setInlineProjectFor] = useState<null | 'task' | 'req'>(null);
  const [showInlineReq, setShowInlineReq] = useState(false);
  const [inlineReqTitle, setInlineReqTitle] = useState('');

  const [selectedTask, setSelectedTask] = useState<TaskInfo | null>(null);
  const [selectedReq, setSelectedReq] = useState<RequirementInfo | null>(() => {
    if (previewData?.initialSelectedReqId && previewData.allRequirements) {
      return previewData.allRequirements.find(r => r.id === previewData.initialSelectedReqId) ?? null;
    }
    return null;
  });
  // Sync preview selection into right panel on first paint
  useEffect(() => {
    if (previewData?.initialSelectedReqId && selectedReq) {
      setRightDetailMode('item');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [agentFilter, setAgentFilter] = useState<Set<string>>(new Set());
  const [myTasksOnly, setMyTasksOnly] = useState(false);
  const [projectFilter, setProjectFilter] = useState<Set<string>>(new Set());
  const projectFilterRef = useRef<Set<string>>(new Set());
  const [dragOverCol, setDragOverCol] = useState<string | null>(null);
  const [boardType, setBoardType] = useState<BoardType>(previewData?.initialBoardType ?? 'backlog');
  const [dagExpandReqId, setDagExpandReqId] = useState<string | null>(null);
  // A requirement the user explicitly asked to open. Held separately from the
  // filtered/paginated list so no filter can hide it (see openRequirementInDag).
  const [dagFocusReq, setDagFocusReq] = useState<RequirementInfo | null>(null);
  // …and its tasks: the board only carries active work, so an archived run's
  // tasks have to be fetched to draw its graph.
  const [dagFocusTasks, setDagFocusTasks] = useState<TaskInfo[]>([]);
  // Horizontal swipe at PAGE level belongs to the ring (lib/navRing.ts); the four
  // board views are four steps on that ring, so this page no longer runs its own
  // swipe recognisers. It registers a GETTER so the ring always reads the live
  // view (never a cached copy) and accepts a command to switch.
  useEffect(() => registerRingSubSource(PAGE.WORK, () => boardTypeRef.current), []);
  useEffect(() => onRingSubRequest((p, sub) => {
    if (p !== PAGE.WORK) return;
    if (!(BOARD_TYPE_ORDER as readonly string[]).includes(sub)) return;
    setBoardType(sub as BoardType);
  }), []);
  const kanbanScrollRef = useRef<HTMLDivElement>(null);
  const [showClosed, setShowClosed] = useState(false);
  const [statusFilter, setStatusFilter] = useState<string | null>(null);
  const [showFilterSheet, setShowFilterSheet] = useState(false);
  const dragTaskRef = useRef<TaskInfo | null>(null);
  const dragReqRef = useRef<RequirementInfo | null>(null);

  // Requirement create/reject modals
  const [showCreateReq, setShowCreateReq] = useState(false);
  const [reqTitle, setReqTitle] = useState('');
  const [reqDesc, setReqDesc] = useState('');
  const [reqCriteria, setReqCriteria] = useState('');
  /** D2 seed: criteria pre-fills from description/title until the user edits it by hand. */
  const [reqCriteriaTouched, setReqCriteriaTouched] = useState(false);
  const [reqPriority, setReqPriority] = useState('medium');
  const [reqProjectId, setReqProjectId] = useState('');
  /**
   * Milestone carried by the create-requirement dialog. Seeded from the ACTIVE milestone filter:
   * creating work while looking at "Phase 2" should land in Phase 2, not in "unassigned".
   */
  const [reqMilestoneId, setReqMilestoneId] = useState('');
  const [rejectReqId, setRejectReqId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [reqCreateError, setReqCreateError] = useState('');
  const [reqCreating, setReqCreating] = useState(false);
  const [rejectReqError, setRejectReqError] = useState('');

  const msg = useCallback((m: string) => { setFlash(m); setTimeout(() => setFlash(''), 3000); }, []);

  // Escape closes the top-most open modal/sheet, then the right detail pane.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (inlineProjectFor) { setInlineProjectFor(null); }
      else if (showInlineReq) { setShowInlineReq(false); setInlineReqTitle(''); }
      else if (rejectReqId) { setRejectReqId(null); setRejectReqError(''); }
      else if (showCreateTask) { setShowCreateTask(false); setTaskCreateError(''); }
      else if (showCreateReq) { setShowCreateReq(false); setReqTitle(''); setReqDesc(''); setReqCriteria(''); setReqCriteriaTouched(false); setReqCreateError(''); }
      else if (showFilterSheet) setShowFilterSheet(false);
      else if (rightDetailMode !== 'closed') {
        setRightDetailMode('closed');
        setSelectedTask(null);
        setSelectedReq(null);
        if (isMobile && mobileShowDetailRef.current) setMobileShowDetail(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [inlineProjectFor, showInlineReq, rejectReqId, showCreateTask, showCreateReq, showFilterSheet, rightDetailMode, isMobile]);

  const selectedProject = projects.find(p => p.id === selectedProjectId) ?? null;
  const selectedProjectTeamId = selectedProject?.teamIds?.[0] ?? null;
  const activeProjects = useMemo(
    () => projects.filter(p => p.status !== 'archived'),
    [projects],
  );

  /** ⌘J / mobile gear: the project detail is a MODAL now (Owner 2026-12-22) — toggle it. */
  const toggleProjectDetail = useCallback(() => {
    if (!selectedProjectId) return;
    setProjectModalId(prev => (prev === selectedProjectId ? null : selectedProjectId));
  }, [selectedProjectId]);

  useEffect(() => { projectFilterRef.current = projectFilter; }, [projectFilter]);

  // ── Data fetching ──

  /**
   * 各数据源最近一次成功同步的时间与「后台错过了刷新」标记。
   *
   * 切回任务页不再无条件三连请求：实测一次全量 = taskboard 2.2 MB + requirements
   * 656 KB + agents 85 KB，而且 /api/taskboard 在桌面端主进程里是同步组装（单次
   * ~140 ms），并发几条就把事件循环堵住、整窗转圈。以后只有过期（> FRESH_MS）
   * 或后台期间有 WS 事件 / 断线（stale）才补拉。
   */
  const FRESH_MS = 30_000;
  const lastSyncRef = useRef<{ board: number; agents: number; reqs: number }>({ board: 0, agents: 0, reqs: 0 });
  const staleRef = useRef<{ board: boolean; agents: boolean; reqs: boolean }>({ board: false, agents: false, reqs: false });
  const isActiveRef = useRef(false);
  // 下面的 WS 订阅与轮询用到的回调/状态一律走 ref，避免把长寿命订阅挂到会变的
  // useCallback 身份上（旧写法把 refreshBoard 放进依赖 ⇒ 切项目 / 切视图就整块
  // 拆除重装并立刻三连重拉，和挂载预取 effect 叠成两套请求）。
  // selectedProjectIdRef 复用本组件下方已有的那一份（渲染期同步）。
  const milestoneFilterRef = useRef<string>(MILESTONE_ALL);

  const refreshProjects = useCallback(async () => {
    try { const { projects: p } = await api.projects.list(); setProjects(p); } catch { /* */ }
  }, []);

  const refreshBoard = useCallback(async () => {
    const filters: { projectId?: string } = {};
    if (viewMode === 'project' && selectedProjectId) {
      filters.projectId = selectedProjectId;
    }
    // Deliberately NOT ?full=1. Measured: the uncapped board for this org is
    // 9.9 MB / 1 738 rows against 2.2 MB / 204 capped, and it would be re-fetched
    // on the 45 s poll and on every WS board event — plus 1 738 unvirtualized
    // rows in the DOM. The archive stays capped; the label now reports the true
    // total from `counts`, and a run's own tasks are loaded per requirement
    // (api.tasks.list({ requirementId }), verified complete: 32/32).
    // 板面范围（delta 决策用）：带 projectId 的板 v1 不发 delta（契约 §5 范围），
    // 只有未过滤的默认 org 板接收 taskboard:delta。
    boardScopeRef.current = filters.projectId ? 'project' : 'default';
    try {
      const { board: b, counts: c, boardRev } = await api.tasks.board(filters);
      // 身份保持合并（P1-3）：id+updatedAt 未变的行复用旧对象引用 ⇒ memo 卡片跳过重渲。
      setBoard(prev => mergeBoardPreservingIdentity(prev, b));
      setBoardCounts(c ?? {});
      // boardRev 只对默认板有效（delta 的起点 seq）；项目板 ⇒ null ⇒ delta 全忽略。
      boardRevRef.current = filters.projectId ? null : (boardRev ?? null);
      lastSyncRef.current.board = Date.now();
      staleRef.current.board = false;
    } catch { /* */ }
  }, [viewMode, selectedProjectId]);

  /**
   * Statuses the server truncated (board holds fewer rows than the true count).
   *
   * Derived rather than hard-coded: whichever buckets the server caps show up here
   * automatically, so this keeps working if DEFAULT_BOARD_TERMINAL_LIMIT changes.
   * `board` holds the raw rows; client-side filters apply at render, so this count
   * is "how many rows we have", which is exactly what the page offset needs.
   */
  const truncatedStatuses = useMemo(
    () => Object.keys(boardCounts).filter(s => (board[s]?.length ?? 0) < (boardCounts[s] ?? 0)),
    [board, boardCounts],
  );

  const [loadingMoreTasks, setLoadingMoreTasks] = useState(false);

  /**
   * Fetch the next page for every truncated status and append it.
   *
   * Why this exists: the board payload is capped per terminal status (100) so that
   * a lifetime of archived work does not bloat every poll. That cap is right, but
   * it left the list with no way to reach the rest — the reader scrolled to the
   * bottom and simply stopped. Loading one page on demand keeps the poll cheap and
   * still lets the whole history be reached.
   *
   * Pages by `board[status].length` (rows already held) and dedupes by id, so a
   * double-fire of the scroll listener cannot duplicate rows.
   */
  const loadMoreTasks = useCallback(async () => {
    if (loadingMoreTasks) return;
    const pending = truncatedStatuses;
    if (pending.length === 0) return;
    setLoadingMoreTasks(true);
    try {
      const pageSize = 100;
      const filtersBase: { projectId?: string } = {};
      if (viewMode === 'project' && selectedProjectId) filtersBase.projectId = selectedProjectId;
      const pages = await Promise.all(pending.map(async status => {
        const have = board[status]?.length ?? 0;
        const page = Math.floor(have / pageSize) + 1;
        try {
          const res = await api.tasks.list({ ...filtersBase, status, page, pageSize });
          return { status, tasks: res.tasks ?? [] };
        } catch { return { status, tasks: [] as TaskInfo[] }; }
      }));
      setBoard(prev => {
        const next = { ...prev };
        for (const { status, tasks } of pages) {
          if (!tasks.length) continue;
          const seen = new Set((next[status] ?? []).map(t => t.id));
          const add = tasks.filter(t => !seen.has(t.id));
          if (add.length) next[status] = [...(next[status] ?? []), ...add];
        }
        return next;
      });
    } finally {
      setLoadingMoreTasks(false);
    }
  }, [loadingMoreTasks, truncatedStatuses, board, viewMode, selectedProjectId]);

  const refreshAgents = useCallback(async () => {
    // 身份保持：轮询重拉但内容未变 ⇒ 保留旧数组引用 ⇒ 下游 useMemo/memo 全部跳过。
    try {
      const { agents: a } = await api.agents.list();
      setAgents(prev => preserveListIdentity(prev, a, ag => `${ag.id}|${ag.status}|${ag.name}|${ag.avatarUrl ?? ''}`));
      lastSyncRef.current.agents = Date.now();
      staleRef.current.agents = false;
    } catch { /* */ }
  }, []);

  const refreshTeams = useCallback(async () => {
    try { const { teams: t } = await api.teams.list(); setTeams(t.map(tm => ({ id: tm.id, name: tm.name }))); } catch { /* */ }
  }, []);

  const refreshUsers = useCallback(async () => {
    try { const { users: u } = await api.users.list(authUser?.orgId); setUsers(u); } catch { /* */ }
  }, [authUser?.orgId]);

  /**
   * Requirement refresh — also refreshes milestone progress.
   *
   * Milestone completion is DERIVED from requirement statuses, so a requirement create / status
   * change / delete silently invalidates every progress bar in the panel. Refreshing only on
   * milestone CRUD left the badges stale until a project switch (found in review 2026-11-28).
   */
  const refreshRequirements = useCallback(async () => {
    try {
      const { requirements: r } = await api.requirements.list({});
      setAllRequirements(prev => preserveListIdentity(prev, r, rq => `${rq.id}|${rq.status}|${rq.updatedAt}`));
      lastSyncRef.current.reqs = Date.now();
      staleRef.current.reqs = false;
    } catch { /* */ }
    void refreshMilestones(selectedProjectIdRef.current ?? undefined);
  }, [refreshMilestones]);

  const refresh = useCallback(async () => {
    await Promise.all([refreshProjects(), refreshBoard(), refreshAgents(), refreshUsers(), refreshRequirements(), refreshTeams()]);
    setLoading(false);
  }, [refreshProjects, refreshBoard, refreshAgents, refreshUsers, refreshRequirements, refreshTeams]);

  /**
   * 激活时的「新鲜度刷新」：只补拉过期或后台期间被标脏的数据源。
   *
   * 旧写法 isActive 一变 true 就无条件 `refreshBoard(); refreshAgents();
   * refreshRequirements();` —— 哪怕 5 秒前刚从同一个页面离开、数据一条没变，
   * 也要搬 3 MB 并把整页重渲一遍。现在默认板靠 taskboard:delta 常驻补丁
   * （见下面的 WS effect），requirements 的 WS 事件也在后台标脏，所以真正需要的
   * 只有「过期」或「后台错过事件」两种情形。
   */
  const refreshStaleOnActivate = useCallback(() => {
    const now = Date.now();
    if (staleRef.current.board || now - lastSyncRef.current.board > FRESH_MS) void refreshBoard();
    if (staleRef.current.agents || now - lastSyncRef.current.agents > FRESH_MS) void refreshAgents();
    if (staleRef.current.reqs || now - lastSyncRef.current.reqs > FRESH_MS) void refreshRequirements();
  }, [refreshBoard, refreshAgents, refreshRequirements]);

  // 长寿命 WS / 轮询 / 激活逻辑统一走 ref 读最新回调与作用域（见下），
  // 这样它们只随 previewMode / isActive 重装，不随 selectedProjectId / 视图切换重装。
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const refreshBoardRef = useRef(refreshBoard);
  refreshBoardRef.current = refreshBoard;
  const refreshAgentsRef = useRef(refreshAgents);
  refreshAgentsRef.current = refreshAgents;
  const refreshRequirementsRef = useRef(refreshRequirements);
  refreshRequirementsRef.current = refreshRequirements;
  const refreshMilestonesRef = useRef(refreshMilestones);
  refreshMilestonesRef.current = refreshMilestones;
  const refreshStaleOnActivateRef = useRef(refreshStaleOnActivate);
  refreshStaleOnActivateRef.current = refreshStaleOnActivate;
  milestoneFilterRef.current = milestoneFilter;
  isActiveRef.current = isActive;

  // Owner 12-27 Q3「重启后点任务页还要等」：页面在后台也预取一次（不 gate isActive）。
  // WorkPage 常驻挂载（App.tsx 全页映射），hash 切页不卸载组件 ⇒ 挂载即拉全量数据，
  // 之后点进任务页时数据已在手里，isActive effect 只做一次新鲜度刷新。
  // 只跑一次（挂载）：依赖 refresh 会随 viewMode/selectedProjectId 换身份 ⇒ 切项目
  // 时把 6 个接口又拉一遍（与 isActive effect 叠成两套请求）。
  useEffect(() => { if (previewMode) return; void refreshRef.current(); }, [previewMode]);

  useEffect(() => {
    if (!previewMode || !previewData) return;
    setProjects(previewData.projects ?? []);
    setBoard(previewData.board ?? {});
    setAgents(previewData.agents ?? []);
    setUsers(previewData.users ?? []);
    setAllRequirements(previewData.allRequirements ?? []);
  }, [previewMode, previewData]);

  /**
   * Enter the mobile detail layer — ONE implementation.
   *
   * On a phone the detail is a *level of navigation*, not merely a visible panel:
   * it must own a history entry, otherwise the back button pops the whole page
   * (Work -> whatever page you came from) instead of closing this layer and
   * returning to the focus. It used to live inline inside `handleSelectTask` /
   * `handleSelectReq` only, so every path that opened the detail through
   * `forceOpenTask` / `forceOpenReq` (the dependency graph's own selectors, deep
   * links) skipped it — and back escaped the page entirely.
   *
   * Guarded on `!mobileShowDetailRef.current`: switching entity *inside* the
   * detail must not stack entries, or back would need one press per entity viewed.
   *
   * Declared before its callers on purpose: it appears in their `useCallback`
   * dependency arrays, which are evaluated during render — a later `const` would
   * be in the temporal dead zone and throw before the first paint.
   */
  const enterMobileDetail = useCallback(() => {
    if (!isMobile || mobileShowDetailRef.current) return;
    setMobileShowDetail(true);
    history.pushState({ mobileDetail: PAGE.WORK }, '', window.location.hash);
  }, [isMobile]);

  const handleSelectTask = useCallback((task: TaskInfo) => {
    setNavFocus('items');
    setSelectedTask(prev => {
      if (prev?.id === task.id && rightDetailMode === 'item') {
        setRightDetailMode('closed');
        if (isMobile && mobileShowDetailRef.current) setMobileShowDetail(false);
        // P0-2: closing the detail must also drop the item from the URL.
        history.replaceState(null, '', selectedProjectId ? hashPath(PAGE.WORK, selectedProjectId) : hashPath(PAGE.WORK));
        return null;
      }
      setRightDetailMode('item');
      enterMobileDetail();
      // P0-2: the open task lives in the URL (`#tasks/t/<id>/<projectId?>`).
      history.replaceState(null, '', buildWorkTaskHash(task.id, task.projectId ?? undefined));
      return task;
    });
    setSelectedReq(null);
  }, [isMobile, rightDetailMode, enterMobileDetail, selectedProjectId]);

  const handleSelectReq = useCallback((req: RequirementInfo) => {
    setNavFocus('items');
    setSelectedReq(prev => {
      if (prev?.id === req.id && rightDetailMode === 'item') {
        setRightDetailMode('closed');
        if (isMobile && mobileShowDetailRef.current) setMobileShowDetail(false);
        history.replaceState(null, '', selectedProjectId ? hashPath(PAGE.WORK, selectedProjectId) : hashPath(PAGE.WORK));
        return null;
      }
      setRightDetailMode('item');
      enterMobileDetail();
      history.replaceState(null, '', buildWorkReqHash(req.id, req.projectId ?? undefined));
      return req;
    });
    setSelectedTask(null);
  }, [isMobile, rightDetailMode, enterMobileDetail, selectedProjectId]);

  const handleCloseDetail = useCallback(() => {
    setSelectedTask(null);
    setSelectedReq(null);
    setRightDetailMode('closed');
    if (isMobile && mobileShowDetailRef.current) {
      setMobileShowDetail(false);
    }
    history.replaceState(null, '', selectedProjectId ? hashPath(PAGE.WORK, selectedProjectId) : hashPath(PAGE.WORK));
  }, [isMobile, selectedProjectId]);

  const selectedTaskRef = useRef(selectedTask);
  selectedTaskRef.current = selectedTask;
  /** TaskDetailPanel 打开期间在此登记它的 Ctrl+Tab 循环函数（Owner 2026-12-27）：
   *  弹窗开着 ⇒ Ctrl+Tab 切弹窗内 tab；没开 ⇒ 切板面视图。 */
  const detailTabCycleRef = useRef<((dir: number) => void) | null>(null);
  const selectedReqRef = useRef(selectedReq);
  selectedReqRef.current = selectedReq;
  const rightDetailModeRef = useRef(rightDetailMode);
  rightDetailModeRef.current = rightDetailMode;
  const navFocusRef = useRef(navFocus);
  navFocusRef.current = navFocus;
  const l1CollapsedRef = useRef(l1Collapsed);
  l1CollapsedRef.current = l1Collapsed;
  const boardTypeRef = useRef(boardType);
  boardTypeRef.current = boardType;

  const handleCloseTask = useCallback(() => {
    setSelectedTask(null);
    if (!selectedReqRef.current) {
      setRightDetailMode('closed');
      if (isMobile && mobileShowDetailRef.current) {
        setMobileShowDetail(false);
      }
    }
  }, [isMobile]);

  useEffect(() => {
    if (!isMobile) return;
    const handler = () => {
      if (mobileShowDetailRef.current) {
        setMobileShowDetail(false);
        setSelectedTask(null);
        setSelectedReq(null);
        setRightDetailMode('closed');
      }
    };
    window.addEventListener('popstate', handler);
    return () => window.removeEventListener('popstate', handler);
  }, [isMobile]);

  // Refs for event handlers that need current state without re-registering
  const boardRef = useRef(board);
  boardRef.current = board;



  // ── WS 订阅（常驻；不 gate isActive、不随作用域/筛选重装）──
  // 旧写法把整块订阅挂在 [isActive, refreshBoard, refreshAgents, refreshRequirements,
  // selectedProjectId, milestoneFilter] 上：切去别的页面就全部退订（切回来整板 2.2 MB
  // 重拉）；切个项目 / 换里程碑筛选也要整块拆除、重装并立刻三连重拉。现在只装一次：
  //  - taskboard:delta 在后台照常打补丁（一条 ~3 KB），板面始终新鲜；
  //  - 其余要靠网络补的刷新在 !isActive 时只标脏（staleRef），回到页面由激活 effect 补拉。
  useEffect(() => {
    if (previewMode) return;
    let boardDebounce: ReturnType<typeof setTimeout> | null = null;
    const debouncedRefreshBoard = () => {
      if (boardDebounce) return;
      boardDebounce = setTimeout(() => { boardDebounce = null; void refreshBoardRef.current(); }, 800);
    };
    let reqDebounce: ReturnType<typeof setTimeout> | null = null;
    const debouncedRefreshReqs = () => {
      if (reqDebounce) return;
      reqDebounce = setTimeout(() => { reqDebounce = null; void refreshRequirementsRef.current(); }, 800);
    };
    /** 需要网络的刷新：页面不可见时只标脏（等激活 effect 补），可见才真发。 */
    const refreshBoardIfActive = () => {
      if (isActiveRef.current) { invalidateApiCache('/taskboard'); void refreshBoardRef.current(); }
      else staleRef.current.board = true;
    };
    const refreshReqsIfActive = () => {
      if (isActiveRef.current) debouncedRefreshReqs();
      else staleRef.current.reqs = true;
    };
    const unsub = wsClient.on('task:update', (event) => {
      invalidateApiCache('/taskboard');
      const p = event?.payload as Record<string, unknown> | undefined;
      if (p?.taskId) {
        // 板面状态由 taskboard:delta 权威治理（契约 §5）：默认板靠 delta 打补丁 ⇒
        // 这里不再全量重拉；项目作用域板 v1 不发 delta ⇒ 保留防抖全量重拉。
        if (boardScopeRef.current === 'project') debouncedRefreshBoard();
        setSelectedTask(prev => {
          if (!prev || prev.id !== p.taskId) return prev;
          const patch: Partial<TaskInfo> = {};
          if (typeof p.status === 'string') patch.status = p.status;
          if (Array.isArray(p.deliverables)) patch.deliverables = p.deliverables as TaskInfo['deliverables'];
          if (Array.isArray(p.notes)) patch.notes = p.notes as string[];
          if (p.result !== undefined) patch.result = p.result as TaskInfo['result'];
          return { ...prev, ...patch };
        });
        if (selectedTaskRef.current?.id === p.taskId) {
          invalidateApiCache('/tasks/' + (p.taskId as string));
          api.tasks.get(p.taskId as string).then(r => {
            if (r.task) setSelectedTask(prev => prev?.id === r.task.id ? r.task : prev);
          }).catch(() => {});
        }
      }
    });
    const unsubTaskCreate = wsClient.on('task:create', () => {
      // 新行经 delta upserts 到达（默认板）；项目作用域板保留防抖重拉。
      if (boardScopeRef.current === 'project') debouncedRefreshBoard();
    });
    // taskboard:delta —— 板面状态的唯一权威来源（契约 docs/architecture/taskboard-delta.md）。
    // 决策表 §5 = lib/boardDelta.decideDeltaAction；行语义 §4 = applyTaskBoardDelta。
    const unsubDelta = wsClient.on('taskboard:delta', (event) => {
      const p = event?.payload as unknown as TaskBoardDeltaPayload | undefined;
      if (!p) return;
      const action = decideDeltaAction(boardRevRef.current, DEFAULT_BOARD_ORG_ID, p);
      if (action === 'ignore') return;
      if (action === 'resync') {
        // epoch 变化 / seq 缺口 / resync=true ⇒ 丢弃缓存整板重拉（refreshBoard 带回新 boardRev）。
        refreshBoardIfActive();
        return;
      }
      // apply：先 removals 后 upserts（契约 §4）；行与 GET 板面同 normalize；
      // 未触及行保持对象引用 ⇒ memo 卡片跳过重渲；counts 整体替换（契约 §4）。
      const rows = (p.upserts ?? []).map(normalizeTask) as unknown as TaskInfo[];
      setBoard(prev => applyTaskBoardDelta(prev, rows, p.removals ?? []));
      setBoardCounts(p.counts ?? {});
      boardRevRef.current = { epoch: p.epoch, seq: p.seq };
      lastSyncRef.current.board = Date.now();
      staleRef.current.board = false;
    });
    // WS 重连 ⇒ 断线期间的 delta 已丢 ⇒ 整板重拉（契约 §5）；页面不可见时只标脏。
    const unsubState = wsClient.onStateChange((connected) => {
      if (connected) refreshBoardIfActive();
    });
    const reqEvents = [
      'requirement:created', 'requirement:approved', 'requirement:rejected',
      'requirement:updated', 'requirement:completed', 'requirement:cancelled',
      'requirement:resubmitted',
    ];
    const reqUnsubs = reqEvents.map(evt =>
      wsClient.on(evt, (event) => {
        invalidateApiCache('/requirements');
        const p = event?.payload as Record<string, unknown> | undefined;
        const reqId = (p?.id ?? p?.requirementId) as string | undefined;
        // 事件 payload 就是服务端的整条 requirement（requirement-service.broadcast(req)，
        // 与 GET /api/requirements 的列表项同源）⇒ 命中现有行时直接就地替换，不再为一次
        // 状态改动搬 656 KB 全表。形状不认识 / 新需求（不在列表里）⇒ 回退防抖全量刷新。
        const patched = patchRequirementInList(allRequirementsRef.current, p);
        if (patched) setAllRequirements(patched);
        else refreshReqsIfActive();
        // 里程碑进度派生自需求状态 ⇒ 需求事件后补贴一下里程碑列表（小请求）。
        if (patched && isActiveRef.current) {
          void refreshMilestonesRef.current(selectedProjectIdRef.current ?? undefined);
        }
        if (reqId && selectedReqRef.current?.id === reqId) {
          invalidateApiCache('/requirements/' + reqId);
          api.requirements.get(reqId).then(r => {
            if (r.requirement) setSelectedReq(prev => prev?.id === r.requirement.id ? r.requirement : prev);
          }).catch(() => {});
        }
      })
    );
    // Milestones: another window created / renamed / deleted a checkpoint. Progress is derived from
    // requirements, so a delete also invalidates the requirement list (its members get unlinked).
    let msDebounce: ReturnType<typeof setTimeout> | null = null;
    const debouncedRefreshMilestones = () => {
      if (!isActiveRef.current) { staleRef.current.reqs = true; return; }
      if (msDebounce) return;
      msDebounce = setTimeout(() => { msDebounce = null; void refreshMilestonesRef.current(selectedProjectIdRef.current ?? undefined); }, 800);
    };
    const msUnsubs = ['milestone:created', 'milestone:updated', 'milestone:deleted'].map(evt =>
      wsClient.on(evt, (event: { payload?: { id?: string } }) => {
        invalidateApiCache('/milestones');
        // Another window deleted the milestone this page is filtered on: the filter would match
        // nothing and read as "no work here". Reset it to ALL instead of showing an empty board.
        if (evt === 'milestone:deleted' && event?.payload?.id && event.payload.id === milestoneFilterRef.current) {
          setMilestoneFilter(MILESTONE_ALL);
        }
        debouncedRefreshMilestones();
        refreshReqsIfActive();
      })
    );
    const onDataChanged = () => {
      invalidateApiCache('/taskboard');
      invalidateApiCache('/tasks');
      invalidateApiCache('/requirements');
      refreshBoardIfActive();
      refreshReqsIfActive();
      if (selectedTaskRef.current) {
        api.tasks.get(selectedTaskRef.current.id).then(r => {
          if (r.task) setSelectedTask(prev => prev?.id === r.task.id ? r.task : prev);
        }).catch(() => {});
      }
      if (selectedReqRef.current) {
        api.requirements.get(selectedReqRef.current.id).then(r => {
          if (r.requirement) setSelectedReq(prev => prev?.id === r.requirement.id ? r.requirement : prev);
        }).catch(() => {});
      }
    };
    window.addEventListener('markus:data-changed', onDataChanged);
    return () => { unsub(); unsubTaskCreate(); unsubDelta(); unsubState(); reqUnsubs.forEach(u => u()); msUnsubs.forEach(u => u()); window.removeEventListener('markus:data-changed', onDataChanged); if (boardDebounce) clearTimeout(boardDebounce); if (reqDebounce) clearTimeout(reqDebounce); if (msDebounce) clearTimeout(msDebounce); };
  }, [previewMode]);

  // ── 轮询 + 激活时的新鲜度刷新（只随 previewMode / isActive 重装）──
  // 切回任务页不再无条件三连重拉：过期（> FRESH_MS）或后台被标脏才补拉。
  useEffect(() => {
    if (previewMode) return;
    if (!isActive) return;
    refreshStaleOnActivateRef.current();
    // 单一刷新入口（P2-2）：轮询与 data-changed/WS 都走同一个防抖 requirements
    // 刷新——800ms 内两个写点合并为一次请求（原来「requirements ×2」）。
    // 动态间隔（P2-3）：board 无活跃 run（无 in_progress/review）→ 120s；有活跃 → 45s；
    // 详情弹窗打开 → 120s（既有口径）。递归 setTimeout 每轮重新取间隔。
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    const nextPollMs = () => {
      if (selectedTaskRef.current) return 120000;
      const hasActive = Object.values(boardRef.current).some(
        rows => (rows ?? []).some(tk => tk.status === 'in_progress' || tk.status === 'review'),
      );
      return hasActive ? 45000 : 120000;
    };
    const schedulePoll = () => {
      pollTimer = setTimeout(() => {
        void refreshBoardRef.current();
        void refreshAgentsRef.current();
        void refreshRequirementsRef.current();
        schedulePoll();
      }, nextPollMs());
    };
    schedulePoll();
    return () => { if (pollTimer) clearTimeout(pollTimer); };
  }, [previewMode, isActive]);

  // 作用域变化（全部 ↔ 某项目 / 切项目）只重拉真正与作用域有关的那一份：board
  // （project-scoped）。requirements / agents 与项目无关；旧写法因为 refreshBoard
  // 身份变化把整块 WS effect 拆掉重装，顺手把 agents + requirements + milestones
  // 又各拉了一遍。
  const boardScopeKey = `${viewMode}|${selectedProjectId ?? ''}`;
  const prevBoardScopeKeyRef = useRef(boardScopeKey);
  useEffect(() => {
    if (previewMode) return;
    if (prevBoardScopeKeyRef.current === boardScopeKey) return;
    prevBoardScopeKeyRef.current = boardScopeKey;
    staleRef.current.board = true;
    if (isActiveRef.current) {
      invalidateApiCache('/taskboard');
      void refreshBoardRef.current();
    }
  }, [boardScopeKey, previewMode]);

  // Refs for event handlers that need current state without re-registering
  const allRequirementsRef = useRef(allRequirements);
  allRequirementsRef.current = allRequirements;

  // Auto-sync selectedTask when board data refreshes (from WS events, polling, or data-changed)
  useEffect(() => {
    const sel = selectedTaskRef.current;
    if (!sel) return;
    const allTasks = Object.values(board).flat();
    const updated = allTasks.find(t => t.id === sel.id);
    if (updated && updated.updatedAt !== sel.updatedAt) {
      // 看板项是 lean 的：它不带 evidence（证据只有详情接口 api.tasks.get 才返回）。
      // 直接 setSelectedTask(updated) 会把详情拿到的事实清空 —— 真机现象就是
      // 卡片刚刷新一下，「完成依据」从 2 条跳成 0 条（Owner 报的「点了没内容」之一）。
      // 所以这里只拿看板拥有的字段，evidence 保留上一次详情的结果；
      // 数据真变了时，markus:data-changed 处理器会重拉详情覆盖它（同一事实一个写者）。
      setSelectedTask(prev => (prev && prev.id === updated.id ? { ...updated, evidence: prev.evidence } : updated));
    }
  }, [board]);

  // Auto-sync selectedReq when requirements data refreshes
  useEffect(() => {
    const sel = selectedReqRef.current;
    if (!sel) return;
    const updated = allRequirements.find(r => r.id === sel.id);
    if (updated && updated.updatedAt !== sel.updatedAt) {
      setSelectedReq(updated);
    }
  }, [allRequirements]);

  // Ensure a navigated-to item's project is selected in L1.
  // Tasks without a project are only visible in the "All projects" view, so
  // fall back to it (and force a full-board reload, since the current board may
  // be scoped to a single project) instead of early-returning — otherwise the
  // task is created but invisible on the Tasks page (issue #294).
  const ensureProjectVisible = useCallback((projectId: string | undefined) => {
    if (!projectId) {
      setProjectFilter(new Set());
      setSelectedProjectId(null);
      setViewMode('all');
      history.replaceState(null, '', hashPath(PAGE.WORK));
      // Force a full reload so the unassigned task is visible in the list right
      // away, even if the board was previously scoped to another project.
      void api.tasks.board({}).then(r => setBoard(r.board)).catch(() => { /* ignore */ });
      return;
    }
    setSelectedProjectId(projectId);
    setViewMode('project');
    setProjectFilter(new Set());
    history.replaceState(null, '', hashPath(PAGE.WORK, projectId));
    // Make sure the board is scoped to this project (it may still hold data
    // from a previously selected project).
    void api.tasks.board({ projectId }).then(r => setBoard(r.board)).catch(() => { /* ignore */ });
  }, []);

  const [scrollToComments, setScrollToComments] = useState(false);

  const forceOpenTask = useCallback((task: TaskInfo, opts?: { scrollToComments?: boolean }) => {
    setSelectedTask(task);
    setSelectedReq(null);
    setRightDetailMode('item');
    setNavFocus('items');
    if (opts?.scrollToComments) setScrollToComments(true);
    enterMobileDetail();
    // UX review 2026-12-21 P0-2: the open item lives in the URL, same dialect
    // as Team chat (`#team/d/<convKey>`). replaceState — a click must not pile
    // up history entries; Back/forward still walks the items opened before.
    history.replaceState(null, '', buildWorkTaskHash(task.id, task.projectId ?? undefined));
  }, [enterMobileDetail]);
  const forceOpenReq = useCallback((req: RequirementInfo, opts?: { scrollToComments?: boolean }) => {
    setSelectedReq(req);
    setSelectedTask(null);
    setRightDetailMode('item');
    setNavFocus('items');
    if (opts?.scrollToComments) setScrollToComments(true);
    enterMobileDetail();
    history.replaceState(null, '', buildWorkReqHash(req.id, req.projectId ?? undefined));
  }, [enterMobileDetail]);

  /**
   * "Open this requirement's dependency graph" — one intent, one implementation.
   *
   * It used to be three setters written inline at each call site
   * (`forceOpenReq` + `setDagExpandReqId` + `setBoardType('dag')`), none of which
   * touched the scope the graph actually depends on. So `查看任务` from a workflow
   * run's drawer landed on a DAG that could not render: the board was scoped to
   * another project, and — for any finished run — every task was closed and
   * `showClosed` was off, so the graph came out empty.
   */
  const openRequirementInDag = useCallback((req: RequirementInfo) => {
    // 1. Scope: select the requirement's project so its tasks are loaded at all
    //    (this also refetches the board and rewrites the URL).
    ensureProjectVisible(req.projectId);
    // 2. Filters: never hide the thing the user explicitly asked to see.
    setStatusFilter(null);
    setAgentFilter(new Set());
    setProjectFilter(new Set());
    setMyTasksOnly(false);
    // 3. Closed items: a finished run's requirement/tasks are archived; reveal them.
    setShowClosed(true);
    // 4. The focus carries its own data. The requirement list is paginated
    //    (300+ requirements here) and the board only holds *active* work, so a
    //    finished run's requirement *and* its archived tasks are often absent —
    //    filters were the wrong lever. Fetch the requirement's tasks explicitly
    //    and hand both to the graph as focus data.
    setDagFocusReq(req);
    setDagFocusTasks([]);
    void api.tasks.list({ requirementId: req.id, pageSize: 200 })
      .then(({ tasks }) => {
        if (tasks?.length) setDagFocusTasks(tasks);
      })
      .catch(() => { /* the graph still shows the requirement node */ });
    // 5. Open it.
    forceOpenReq(req);
    setDagExpandReqId(`req-${req.id}`);
    setBoardType('dag');
  }, [ensureProjectVisible, forceOpenReq]);

  // Try to open a task from localStorage (set by other pages before mount).
  // Uses API fallback when the task isn't in the board yet.
  const pendingOpenTaskRef = useRef<string | null>(null);
  useEffect(() => {
    const navTaskId = pendingOpenTaskRef.current || localStorage.getItem('markus_nav_openTask');
    if (!navTaskId) return;
    const allTasks = Object.values(board).flat();
    const task = allTasks.find(t => t.id === navTaskId);
    if (task) {
      pendingOpenTaskRef.current = null;
      ensureProjectVisible(task.projectId);
      forceOpenTask(task);
      localStorage.removeItem('markus_nav_openTask');
    } else if (!pendingOpenTaskRef.current) {
      pendingOpenTaskRef.current = navTaskId;
      localStorage.removeItem('markus_nav_openTask');
      api.tasks.get(navTaskId).then(resp => {
        if (resp.task) {
          pendingOpenTaskRef.current = null;
          ensureProjectVisible(resp.task.projectId);
          forceOpenTask(resp.task);
        }
      }).catch(() => {
        pendingOpenTaskRef.current = null;
        // Never swallow this: a click that lands the user on Work with nothing
        // open looks broken. Say what happened (shortened id, or deleted task).
        msg(t('work:task.notFound', { id: navTaskId }));
      });
    }
  }, [board, forceOpenTask, ensureProjectVisible, isActive, msg, t]);

  const pendingOpenReqRef = useRef<string | null>(null);
  useEffect(() => {
    const navReqId = pendingOpenReqRef.current || localStorage.getItem('markus_nav_openRequirement');
    if (!navReqId) return;
    const req = allRequirements.find(r => r.id === navReqId);
    if (req) {
      pendingOpenReqRef.current = null;
      ensureProjectVisible(req.projectId);
      forceOpenReq(req);
      localStorage.removeItem('markus_nav_openRequirement');
    } else if (!pendingOpenReqRef.current) {
      pendingOpenReqRef.current = navReqId;
      localStorage.removeItem('markus_nav_openRequirement');
      api.requirements.get(navReqId).then(resp => {
        if (resp.requirement) {
          pendingOpenReqRef.current = null;
          ensureProjectVisible(resp.requirement.projectId);
          forceOpenReq(resp.requirement);
        }
      }).catch(() => { pendingOpenReqRef.current = null; });
    }
  }, [allRequirements, forceOpenReq, ensureProjectVisible, isActive]);

  const selectProject = useCallback((projectId: string, opts?: { keepItemDetail?: boolean }) => {
    setProjectFilter(new Set());
    setSelectedProjectId(projectId);
    setViewMode('project');
    // A milestone id belongs to exactly one project — switching project drops the filter.
    setMilestoneFilter(MILESTONE_ALL);
    setNavFocus(l1Collapsed ? 'items' : 'projects');
    if (!opts?.keepItemDetail) {
      setSelectedTask(null);
      setSelectedReq(null);
      // Owner 2026-12-22: clicking a project row now ONLY filters the board — the
      // project detail moved to a modal (gear button). An open item detail is kept.
    }
    history.replaceState(null, '', hashPath(PAGE.WORK, projectId));
  }, [l1Collapsed]);

  const selectAllProjects = useCallback((opts?: { keepItemDetail?: boolean }) => {
    setProjectFilter(new Set());
    setSelectedProjectId(null);
    setViewMode('all');
    setMilestoneFilter(MILESTONE_ALL);
    setNavFocus(l1Collapsed ? 'items' : 'projects');
    if (!opts?.keepItemDetail) {
      setSelectedTask(null);
      setSelectedReq(null);
      // No single project — drop to the empty shell if the item modal was open.
      setRightDetailMode(prev => (prev === 'closed' ? prev : 'empty'));
    }
    history.replaceState(null, '', hashPath(PAGE.WORK));
  }, [l1Collapsed]);

  // Initial project selection from hash / localStorage (runs once on mount).
  // An item deep link (`#tasks/t/<id>`) is handled by the hashchange effect
  // below (it dispatches itself), so only the project scope is resolved here.
  const didInitProject = useRef(false);
  useEffect(() => {
    if (didInitProject.current) return;
    const route = parseWorkHash(window.location.hash);
    if (route.pageIsWork && route.layer === 'item') {
      // The item effect owns this URL; mark init done without rewriting scope.
      didInitProject.current = true;
      return;
    }
    if (route.pageIsWork && route.projectId) {
      didInitProject.current = true;
      selectProject(route.projectId, { keepItemDetail: true });
      return;
    }
    const navProjectId = localStorage.getItem('markus_nav_projectId');
    if (navProjectId) {
      didInitProject.current = true;
      localStorage.removeItem('markus_nav_projectId');
      selectProject(navProjectId, { keepItemDetail: true });
      return;
    }
    // Default: All projects
    didInitProject.current = true;
    selectAllProjects({ keepItemDetail: true });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // If a selected project disappears (deleted), fall back to All.
  // Archived projects are still legitimately selectable — keep them selected
  // so the sidebar and right-hand detail panel can show the archived content.
  useEffect(() => {
    if (loading) return;
    if (!selectedProjectId) {
      didInitProject.current = true;
      if (viewMode !== 'all') setViewMode('all');
      return;
    }
    if (projects.some(p => p.id === selectedProjectId)) {
      didInitProject.current = true;
      return;
    }
    didInitProject.current = true;
    selectAllProjects({ keepItemDetail: true });
  }, [loading, projects, selectedProjectId, selectAllProjects, viewMode]);

  // Hash change & custom navigation events
  const prevHashPageRef = useRef(resolvePageId(window.location.hash.slice(1).split('/')[0]));
  useEffect(() => {
    if (previewMode) return;
    /**
     * Open the item named in the URL (`#tasks/t/<id>` / `#tasks/r/<id>`).
     * This is the single reader of the item part of the hash — the same
     * `forceOpen*` writers that put it there, so refresh / Back / a shared
     * link all land on the same detail panel (UX review 2026-12-21 P0-2).
     */
    const openHashItem = async (route: ReturnType<typeof parseWorkHash>) => {
      if (route.layer !== 'item' || !route.itemId) return;
      if (route.itemKind === 'task') {
        let task = Object.values(boardRef.current).flat().find(t => t.id === route.itemId);
        if (!task) {
          try { task = (await api.tasks.get(route.itemId)).task; } catch { /* fall through to notFound */ }
        }
        if (task) {
          ensureProjectVisible(task.projectId);
          forceOpenTask(task);
        } else {
          msg(t('work:task.notFound', { id: route.itemId }));
        }
        return;
      }
      let req = allRequirementsRef.current.find(r => r.id === route.itemId);
      if (!req) {
        try { req = (await api.requirements.get(route.itemId)).requirement; } catch { /* ignore */ }
      }
      if (req) {
        ensureProjectVisible(req.projectId);
        forceOpenReq(req);
      } else {
        msg(t('work:task.notFound', { id: route.itemId }));
      }
    };
    const onHashChange = () => {
      const route = parseWorkHash(window.location.hash);
      if (!route.pageIsWork) {
        // Owner 12-26: navigating AWAY from Work closes the item detail — the
        // page is kept mounted (PageSlot display:none) so state would otherwise
        // survive, and the stale detail modal would pop back on return. The URL
        // is the single source: leaving the item layer drops it, so close here.
        // In-page transitions (Work→Work) keep the detail (keepItemDetail).
        if (prevHashPageRef.current === PAGE.WORK) {
          setSelectedTask(null);
          setSelectedReq(null);
          setRightDetailMode('closed');
          if (isMobile && mobileShowDetailRef.current) setMobileShowDetail(false);
        }
        prevHashPageRef.current = resolvePageId(window.location.hash.slice(1).split('/')[0]);
        return;
      }
      prevHashPageRef.current = PAGE.WORK;
      // Item deep link: `ensureProjectVisible` (called by openHashItem) already
      // writes the project scope into the URL; do NOT pre-select the project
      // here or the two writers race over the same hash.
      if (route.layer === 'item') {
        void openHashItem(route);
        return;
      }
      if (route.projectId) {
        selectProject(route.projectId, { keepItemDetail: true });
      } else {
        selectAllProjects({ keepItemDetail: true });
      }
    };

    const handler = async (e: Event) => {
      const detail = (e as CustomEvent<{ page: string; params?: Record<string, string> }>).detail;
      const targetPage = resolvePageId(detail.page);
      // Owner 12-26: navigating AWAY from Work closes the item detail — the page
      // stays mounted (PageSlot display:none), so state would otherwise survive
      // and the stale detail modal would pop back on return. The URL is the
      // single source: leaving the item layer drops it, so close here.
      // Exception: a nav INTO Work that carries an open intent (openTask /
      // openRequirement) must not be closed by this — it re-opens right after.
      if (targetPage !== PAGE.WORK && prevHashPageRef.current === PAGE.WORK
          && !detail.params?.openTask && !detail.params?.openRequirement) {
        setSelectedTask(null);
        setSelectedReq(null);
        setRightDetailMode('closed');
        if (isMobile && mobileShowDetailRef.current) setMobileShowDetail(false);
      }
      if (targetPage === PAGE.WORK) {
        if (detail.params?.openTask) {
          const taskId = detail.params.openTask;
          const wantComments = detail.params.scrollToComments === 'true';
          localStorage.removeItem('markus_nav_openTask');
          let task = Object.values(boardRef.current).flat().find(t => t.id === taskId);
          if (!task) {
            try {
              const resp = await api.tasks.get(taskId);
              task = resp.task;
            } catch { /* ignore */ }
          }
          if (task) {
            ensureProjectVisible(task.projectId);
            forceOpenTask(task, { scrollToComments: wantComments });
          } else {
            // A reference that does not resolve must say so — silently landing on
            // Work with nothing open reads as a broken button, not as "not found".
            msg(t('work:task.notFound', { id: taskId }));
          }
        }
        if (detail.params?.openRequirement) {
          const reqId = detail.params.openRequirement;
          const wantComments = detail.params.scrollToComments === 'true';
          let req = allRequirementsRef.current.find(r => r.id === reqId);
          if (!req) {
            try {
              const resp = await api.requirements.get(reqId);
              req = resp.requirement;
            } catch { /* ignore */ }
          }
          if (req) {
            ensureProjectVisible(req.projectId);
            forceOpenReq(req, { scrollToComments: wantComments });
          }
        }
        if (detail.params?.projectId) selectProject(detail.params.projectId);
        if (detail.params?.statusFilter) {
          const sf = detail.params.statusFilter;
          localStorage.removeItem('markus_nav_statusFilter');
          if (CLOSED_STATUSES_SET.has(sf)) setShowClosed(true);
          setStatusFilter(sf);
        }
      }
    };
    window.addEventListener('markus:navigate', handler);
    window.addEventListener('hashchange', onHashChange);
    // Deep link on first paint: a hashchange event does not fire for the URL
    // the page mounted with, so run the same reader once (idempotent).
    onHashChange();
    return () => { window.removeEventListener('markus:navigate', handler); window.removeEventListener('hashchange', onHashChange); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewMode]);

  // ── Actions ──

  const handleProjectCreated = (project: ProjectInfo) => {
    setShowCreateProject(false);
    msg(t('work:task.projectCreated'));
    setProjects(prev => (prev.some(p => p.id === project.id) ? prev : [...prev, project]));
    selectProject(project.id);
    void refreshProjects();
  };

  const handleDeleteProject = async (id: string) => {
    // Confirmation is handled by an in-app modal in ProjectSettingsPanel — a
    // native confirm() does not render inside the desktop webview, which made
    // deletes appear to fire with no prompt.
    try {
      await api.projects.delete(id);
      if (selectedProjectId === id) {
        selectAllProjects();
      }
      msg(t('work:task.projectDeleted'));
      refreshProjects(); refreshBoard();
    } catch (e) { msg(t('work:task.errorGeneric', { message: String(e) })); }
  };


  const createTask = async () => {
    if (!taskTitle || !taskAssignTo || !taskReviewer || taskCreating) return;
    setTaskCreateError('');
    const reviewerIsHuman = taskReviewer.startsWith('human:');
    const reviewerId = taskReviewer.replace(/^(human|agent):/, '');
    if (taskAssignTo === reviewerId && !reviewerIsHuman) { msg(t('work:task.assignedReviewerDifferent')); return; }
    const projId = taskProjectId || undefined;
    const reqId = taskRequirementId || undefined;
    setTaskCreating(true);
    try {
      const { task } = await api.tasks.create(
        taskTitle, taskDesc,
        taskAssignTo,
        reviewerId,
        taskPriority,
        projId,
        taskBlockedBy.length > 0 ? taskBlockedBy : undefined,
        reqId,
        taskType !== 'standard' ? taskType : undefined,
        taskType === 'scheduled' ? draftToScheduleConfig(taskScheduleDraft) : undefined,
        reviewerIsHuman ? 'human' : 'agent',
      );
      setTaskTitle(''); setTaskDesc(''); setTaskBlockedBy([]); setTaskRequirementId(''); setTaskType('standard'); setTaskScheduleDraft(defaultScheduleDraft()); setShowCreateTask(false);
      afterWorkItemMutation('task');
      if (task) forceOpenTask(task);
    } catch (e) {
      const code = e instanceof ApiError ? e.code : undefined;
      const key = `work:task.errorCode_${code || 'unknown'}`;
      const localized = t(key, { defaultValue: '' });
      setTaskCreateError(localized || t('work:task.errorCreatingTask', { message: e instanceof Error ? e.message : String(e) }));
    } finally {
      setTaskCreating(false);
    }
  };

  // Quick-create a requirement from within the task dialog and link it to this task.
  const createInlineReq = async () => {
    if (!inlineReqTitle.trim() || !taskProjectId) return;
    try {
      const { requirement } = await api.requirements.create({
        title: inlineReqTitle.trim(), description: inlineReqTitle.trim(), priority: 'medium', projectId: taskProjectId,
        // D2 requires criteria at the single creation point; inline quick-create seeds it with
        // the title — same quality bar as the seeded description.
        completionCriteria: inlineReqTitle.trim(),
        // Same rule as the dialog: work created while a milestone is in scope lands in it.
        milestoneId: milestoneFilter !== MILESTONE_ALL && milestoneFilter !== MILESTONE_NONE ? milestoneFilter : undefined,
      });
      setInlineReqTitle(''); setShowInlineReq(false);
      msg(t('work:task.requirementCreated'));
      if (!wsClient.isConnected()) void refreshRequirements();
      if (requirement) setTaskRequirementId(requirement.id);
    } catch (e) {
      setTaskCreateError(e instanceof Error ? e.message : String(e));
    }
  };

  const markNotifRead = useCallback((ref: { taskId?: string; requirementId?: string }) => {
    window.dispatchEvent(new CustomEvent('markus:mark-read-by-ref', { detail: ref }));
  }, []);

  /**
   * 改完一条工作项后的「补拉策略」——不再无条件全量重拉。
   *
   *  - task 状态迁移：默认板由 `taskboard:delta` 打补丁（一条 ~3 KB）；只有项目作用域板
   *    （契约 §5：v1 不发 delta）才需要整板重拉。
   *  - requirement：WS `requirement:updated` 的 payload 就是整条需求，handler 会就地替换
   *    对应行；WS 断开时没有补丁来源，才回退成拉列表。
   *
   * 旧写法每次改状态都 `refreshBoard(); refreshRequirements();` —— 一次点击搬
   * 2.2 MB + 656 KB，并且紧跟着 WS 又触发一轮，页面自然卡。
   */
  const afterWorkItemMutation = useCallback((kind: 'task' | 'req') => {
    if (kind === 'task') {
      if (boardScopeRef.current === 'project' || !wsClient.isConnected()) void refreshBoard();
      return;
    }
    if (!wsClient.isConnected()) void refreshRequirements();
  }, [refreshBoard, refreshRequirements]);

  // BacklogRowView 是 memo 组件 ⇒ 传进去的回调必须是稳定身份，否则 memo 白做。
  const onBacklogTaskClick = useCallback((task: TaskInfo) => { handleSelectTask(task); }, [handleSelectTask]);
  const onBacklogReqClick = useCallback((req: RequirementInfo) => { handleSelectReq(req); }, [handleSelectReq]);

  const handleTaskRefresh = () => {
    invalidateApiCache('/taskboard');
    afterWorkItemMutation('task');
    if (selectedTask) {
      markNotifRead({ taskId: selectedTask.id });
      invalidateApiCache('/tasks/' + selectedTask.id);
      api.tasks.get(selectedTask.id).then(r => {
        if (r.task) setSelectedTask(prev => prev?.id === r.task.id ? r.task : prev);
      }).catch(() => {});
    }
  };

  const handleReqRefresh = useCallback(() => {
    invalidateApiCache('/requirements');
    afterWorkItemMutation('req');
    const sel = selectedReqRef.current;
    if (sel) {
      invalidateApiCache('/requirements/' + sel.id);
      api.requirements.get(sel.id).then(r => {
        if (r.requirement) setSelectedReq(prev => prev?.id === r.requirement.id ? r.requirement : prev);
      }).catch(() => {});
    }
  }, [afterWorkItemMutation]);

  // ── Requirement actions ──

  const handleCreateReq = async () => {
    if (reqCreating) return;
    if (!reqTitle.trim()) { setReqCreateError(t('work:task.pleaseReqTitle')); return; }
    if (!reqDesc.trim()) { setReqCreateError(t('work:task.pleaseReqDesc')); return; }
    if (!reqCriteria.trim()) { setReqCreateError(t('work:task.pleaseReqCriteria')); return; }
    if (!reqProjectId) { setReqCreateError(t('work:task.pleaseReqProject')); return; }
    setReqCreateError('');
    setReqCreating(true);
    try {
      const { requirement } = await api.requirements.create({ title: reqTitle.trim(), description: reqDesc.trim(), completionCriteria: reqCriteria.trim(), priority: reqPriority, projectId: reqProjectId, milestoneId: reqMilestoneId || undefined });
      msg(t('work:task.requirementCreated'));
      setReqTitle(''); setReqDesc(''); setReqCriteria(''); setReqCriteriaTouched(false); setShowCreateReq(false);
      if (!wsClient.isConnected()) void refreshRequirements();
      if (requirement) forceOpenReq(requirement);
    } catch (e) { setReqCreateError(e instanceof Error ? e.message : String(e)); }
    finally { setReqCreating(false); }
  };

  const handleApproveReq = useCallback(async (id: string) => {
    try { await api.requirements.approve(id); msg(t('work:task.requirementApproved')); markNotifRead({ requirementId: id }); handleReqRefresh(); } catch (e) { msg(t('work:task.errorGeneric', { message: String(e) })); }
  }, [msg, t, markNotifRead, handleReqRefresh]);

  const handleRejectReq = async () => {
    if (!rejectReqId) return;
    setRejectReqError('');
    try { await api.requirements.reject(rejectReqId, rejectReason); msg(t('work:task.requirementRejected')); markNotifRead({ requirementId: rejectReqId }); setRejectReqId(null); setRejectReason(''); setRejectReqError(''); handleReqRefresh(); } catch (e) { setRejectReqError(e instanceof Error ? e.message : String(e)); }
  };

  const handleDeleteReq = async (id: string) => {
    try { await api.requirements.cancel(id); msg(t('work:task.requirementCancelled')); markNotifRead({ requirementId: id }); handleReqRefresh(); } catch (e) { msg(t('work:task.errorGeneric', { message: String(e) })); }
  };

  // ── Drag handlers (tasks + requirements) ──

  // useCallback：卡片 memo 的 props 稳定性要求（P1-3）。
  const onDragStartTask = useCallback((e: DragEvent<HTMLDivElement>, task: TaskInfo) => {
    dragTaskRef.current = task; dragReqRef.current = null;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', `task:${task.id}`);
    (e.currentTarget as HTMLElement).style.opacity = '0.4';
  }, []);
  const onDragStartReq = useCallback((e: DragEvent<HTMLDivElement>, req: RequirementInfo) => {
    dragReqRef.current = req; dragTaskRef.current = null;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', `req:${req.id}`);
    (e.currentTarget as HTMLElement).style.opacity = '0.4';
  }, []);
  const onDragEnd = useCallback((e: DragEvent<HTMLDivElement>) => {
    (e.currentTarget as HTMLElement).style.opacity = '1';
    dragTaskRef.current = null; dragReqRef.current = null; setDragOverCol(null);
  }, []);
  const onDragOver = (e: DragEvent<HTMLDivElement>, col: string) => {
    e.preventDefault(); e.dataTransfer.dropEffect = 'move';
    if (dragOverCol !== col) setDragOverCol(col);
  };
  const onDragLeave = (e: DragEvent<HTMLDivElement>, col: string) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const { clientX: x, clientY: y } = e;
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) {
      if (dragOverCol === col) setDragOverCol(null);
    }
  };
  const onDrop = async (e: DragEvent<HTMLDivElement>, colId: string) => {
    e.preventDefault(); setDragOverCol(null);

    const task = dragTaskRef.current;
    const req = dragReqRef.current;

    if (task) {
      const targetCol = boardColumns.find((c: { id: string; dropStatus: string }) => c.id === colId);
      if (!targetCol) return;
      const targetStatus = targetCol.dropStatus;
      if (task.status === targetStatus) return;
      if (task.status === 'pending') return;
      try { await api.tasks.updateStatus(task.id, targetStatus); afterWorkItemMutation('task'); } catch { /* */ }
    } else if (req) {
      const targetReqStatus = REQ_DROP_STATUS[colId];
      if (!targetReqStatus) return;
      if (req.status === targetReqStatus) return;
      try { await api.requirements.updateStatus(req.id, targetReqStatus); afterWorkItemMutation('req'); } catch { /* */ }
    }
  };

  const toggleAgentFilter = (id: string) => {
    setAgentFilter(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const toggleProjectFilter = (id: string) => {
    selectProject(id);
  };

  // ── Filter & display helpers ──

  const CLOSED_STATUSES = new Set(['rejected', 'cancelled', 'archived']);
  const isClosed = (t: { status: string }) => CLOSED_STATUSES.has(t.status);

  /**
   * Visibility for the board. The rules themselves live in `lib/boardFilters`
   * (pure + tested) because the previous inline copy ignored its own
   * `includeArchived` argument — which is exactly why "查看任务" on a finished
   * run opened an empty dependency graph.
   */
  /** Milestone scope, resolved once per (requirements, filter) — see lib/milestoneScope.ts. */
  const milestoneScope = useMemo(() => resolveMilestoneScope(allRequirements, milestoneFilter), [allRequirements, milestoneFilter]);

  const filterTasks = (tasks: TaskInfo[], includeArchived = false) => {
    const base = filterBoardTasks(tasks, {
      showClosed,
      includeClosed: includeArchived,
      statusFilter,
      viewMode,
      selectedProjectId,
      projectFilter,
      agentFilter,
      myTasksOnly,
      currentUserId: authUser?.id,
    });
    // Milestone scope: a task belongs to milestone M iff its requirement does (derived — the
    // task model carries no milestone column). ONE helper, used by columns / backlog / counts.
    return milestoneScope ? base.filter(t => taskInScope(t, milestoneScope)) : base;
  };

  const boardTaskMap = useMemo(() => {
    const m = new Map<string, TaskInfo>();
    for (const tasks of Object.values(board)) for (const t of tasks) m.set(t.id, t);
    return m;
  }, [board]);

  const agentIds = useMemo(() => new Set(agents.map(a => a.id)), [agents]);

  // Owner 12-27：板面可见性过滤**每个 (板面, 过滤条件) 组合只算一次**。
  // 旧实现里 getColumnTasks / BacklogTable / 空态判断各自在每次渲染对每列重跑
  // filterTasks（200+ 行 × 9 列 × 每次渲染），切项目/键盘导航的卡顿来自这里，
  // 不来自那次项目板请求（请求本身不阻塞渲染）。
  const boardVisibility = useMemo(() => ({
    showClosed,
    statusFilter,
    viewMode,
    selectedProjectId,
    projectFilter,
    agentFilter,
    myTasksOnly,
    currentUserId: authUser?.id,
  }), [showClosed, statusFilter, viewMode, selectedProjectId, projectFilter, agentFilter, myTasksOnly, authUser?.id]);

  const filteredTasksFlat = useMemo(() => {
    const base = filterBoardTasks(Object.values(board).flat(), boardVisibility);
    return milestoneScope ? base.filter(t => taskInScope(t, milestoneScope)) : base;
  }, [board, boardVisibility, milestoneScope]);

  const getColumnTasks = useCallback((col: typeof BOARD_COLUMNS_BASE[number] & { label: string }) =>
    filteredTasksFlat.filter(t => (col.statuses as readonly string[]).includes(t.status)), [filteredTasksFlat]);

  const filteredReqs = useMemo(() => {
    let list = allRequirements;
    if (!showClosed) list = list.filter(r => !isClosed(r));
    if (viewMode === 'project' && selectedProjectId) list = list.filter(r => r.projectId === selectedProjectId);
    if (projectFilter.size > 0) list = list.filter(r => r.projectId && projectFilter.has(r.projectId));
    if (milestoneScope) list = list.filter(r => requirementInScope(r, milestoneScope));
    if (agentFilter.size > 0) {
      list = list.filter(r => agentFilter.has(r.createdBy));
    }
    if (myTasksOnly && authUser?.id) list = list.filter(r => r.createdBy === authUser.id);
    return list;
  }, [allRequirements, showClosed, viewMode, selectedProjectId, projectFilter, agentFilter, myTasksOnly, authUser?.id, agentIds, milestoneScope]);

  const getColumnReqs = useCallback((col: typeof BOARD_COLUMNS_BASE[number] & { label: string }) =>
    filteredReqs.filter(r => REQ_COLUMN_MAP[r.status] === col.id), [filteredReqs]);

  const visibleColumns = boardColumns.filter((col: typeof BOARD_COLUMNS_BASE[number] & { label: string }) => {
    if (col.id === 'failed' || col.id === 'closed') {
      const tasks = getColumnTasks(col);
      const reqs = getColumnReqs(col);
      return tasks.length + reqs.length > 0;
    }
    return true;
  });

  // Count closed work from the server's authoritative totals, not from `board`:
  // the board's terminal buckets are capped (DEFAULT_BOARD_TERMINAL_LIMIT), so
  // counting them reported "100 archived" for an org that has 1 611. Fall back to
  // the board length only when no counts are available yet (first paint / offline).
  const closedTaskCount =
    (boardCounts['archived'] ?? 0) + (boardCounts['rejected'] ?? 0) + (boardCounts['cancelled'] ?? 0);
  const closedCount = (closedTaskCount || Object.values(board).flat().filter(t => isClosed(t)).length)
    + allRequirements.filter(r => isClosed(r)).length;

  const sortedAgents = useMemo(() => {
    const allTasks = Object.values(board).flat();
    const activeAgentIds = new Set<string>();
    for (const t of allTasks) {
      if (t.assignedAgentId && !isTerminalStatus(t.status)) {
        if (!selectedProjectId || t.projectId === selectedProjectId) {
          activeAgentIds.add(t.assignedAgentId);
        }
      }
    }
    return [...agents].sort((a, b) => {
      const aActive = activeAgentIds.has(a.id) ? 0 : 1;
      const bActive = activeAgentIds.has(b.id) ? 0 : 1;
      return aActive - bActive;
    });
  }, [agents, board, selectedProjectId]);

  type TeamFilterItem = { kind: 'team'; id: string; name: string; agentIds: string[] } | { kind: 'agent'; agent: AgentInfo };
  const teamFilterItems = useMemo<TeamFilterItem[]>(() => {
    const teamMap = new Map<string, string[]>();
    const ungrouped: AgentInfo[] = [];
    for (const a of sortedAgents) {
      if (a.teamId) {
        const arr = teamMap.get(a.teamId) ?? [];
        arr.push(a.id);
        teamMap.set(a.teamId, arr);
      } else {
        ungrouped.push(a);
      }
    }
    const items: TeamFilterItem[] = [];
    for (const a of ungrouped) items.push({ kind: 'agent', agent: a });
    for (const tm of teams) {
      const agentIds = teamMap.get(tm.id);
      if (agentIds && agentIds.length > 0) {
        items.push({ kind: 'team', id: tm.id, name: tm.name, agentIds });
      }
    }
    return items;
  }, [sortedAgents, teams]);

  const sortedProjects = useMemo(() => {
    const allTasks = Object.values(board).flat();
    const activeProjectIds = new Set<string>();
    for (const t of allTasks) {
      if (t.projectId && !isTerminalStatus(t.status)) {
        activeProjectIds.add(t.projectId);
      }
    }
    const filtered = showClosed ? projects : projects.filter(p => p.status !== 'archived');
    return [...filtered].sort((a, b) => {
      const aArchived = a.status === 'archived' ? 1 : 0;
      const bArchived = b.status === 'archived' ? 1 : 0;
      if (aArchived !== bArchived) return aArchived - bArchived;
      const aActive = activeProjectIds.has(a.id) ? 0 : 1;
      const bActive = activeProjectIds.has(b.id) ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      return a.name.localeCompare(b.name);
    });
  }, [projects, board, showClosed]);

  // For the sidebar/rail: always include archived projects (sorted to the
  // bottom) so an archived project can be selected and its content shown,
  // regardless of the `showClosed` toggle (which governs the task/requirement list).
  const sidebarProjects = useMemo(
    () => [...projects].sort((a, b) => {
      const aArch = a.status === 'archived' ? 1 : 0;
      const bArch = b.status === 'archived' ? 1 : 0;
      if (aArch !== bArch) return aArch - bArch;
      return a.name.localeCompare(b.name);
    }),
    [projects],
  );

  // Count tasks per project — computed locally from existing board data
  const allTaskCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const tasks of Object.values(board)) {
      for (const t of tasks) {
        const key = t.projectId ?? '__none__';
        counts[key] = (counts[key] ?? 0) + 1;
      }
    }
    return counts;
  }, [board]);

  const totalTaskCount = Object.values(allTaskCounts).reduce((a, b) => a + b, 0);
  const projectTaskCount = selectedProjectId ? (allTaskCounts[selectedProjectId] ?? 0) : totalTaskCount;

  // Flat navigable items for j/k — matches visual order (mixed req+task by status/time).
  const navigableItems = useMemo(() => {
    const tasks = filteredTasksFlat;
    type NavItem = { kind: 'req'; data: RequirementInfo } | { kind: 'task'; data: TaskInfo };
    const items: NavItem[] = [];

    if (boardType === 'kanban') {
      // Column order, then newest-first within each column (same as kanban render).
      for (const col of BOARD_COLUMNS_BASE) {
        const colTasks = col.statuses.flatMap(s => tasks.filter(t => t.status === s));
        const colReqs = filteredReqs.filter(r => REQ_COLUMN_MAP[r.status] === col.id);
        type Mixed =
          | { kind: 'req'; data: RequirementInfo; time: number }
          | { kind: 'task'; data: TaskInfo; time: number };
        const mixed: Mixed[] = [
          ...colReqs.map(r => ({ kind: 'req' as const, data: r, time: new Date(r.updatedAt ?? r.createdAt).getTime() })),
          ...colTasks.map(t => ({ kind: 'task' as const, data: t, time: new Date(t.updatedAt ?? t.createdAt ?? 0).getTime() })),
        ];
        mixed.sort((a, b) => b.time - a.time);
        for (const m of mixed) {
          if (m.kind === 'req') items.push({ kind: 'req', data: m.data });
          else items.push({ kind: 'task', data: m.data });
        }
      }
      return items;
    }

    // Backlog (and fallback): status group order, then updatedAt desc — same as BacklogTable.
    type Row =
      | { kind: 'req'; data: RequirementInfo; groupOrder: number; time: number }
      | { kind: 'task'; data: TaskInfo; groupOrder: number; time: number };
    const rows: Row[] = [];
    for (const t of tasks) {
      const group = taskToGroup(t.status);
      rows.push({
        kind: 'task', data: t,
        groupOrder: GROUP_ORDER[group] ?? 5,
        time: new Date(t.updatedAt ?? t.createdAt ?? 0).getTime(),
      });
    }
    for (const r of filteredReqs) {
      const group = REQ_COLUMN_MAP[r.status] ?? 'todo';
      rows.push({
        kind: 'req', data: r,
        groupOrder: GROUP_ORDER[group] ?? 5,
        time: new Date(r.updatedAt ?? r.createdAt).getTime(),
      });
    }
    rows.sort((a, b) => {
      if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
      return b.time - a.time;
    });
    return rows.map((r): NavItem =>
      r.kind === 'req' ? { kind: 'req', data: r.data } : { kind: 'task', data: r.data },
    );
  }, [filteredTasksFlat, filteredReqs, boardType]);

  const navigableItemsRef = useRef(navigableItems);
  navigableItemsRef.current = navigableItems;
  const sortedProjectsRef = useRef(sidebarProjects);
  sortedProjectsRef.current = sidebarProjects;
  const selectedProjectIdRef = useRef(selectedProjectId);
  selectedProjectIdRef.current = selectedProjectId;

  const openItemDetail = useCallback((item: { kind: 'req'; data: RequirementInfo } | { kind: 'task'; data: TaskInfo }) => {
    if (item.kind === 'req') {
      setSelectedReq(item.data);
      setSelectedTask(null);
    } else {
      setSelectedTask(item.data);
      setSelectedReq(null);
    }
    setRightDetailMode('item');
    setNavFocus('items');
  }, []);

  const openItemDetailOrEmpty = useCallback(() => {
    if (rightDetailModeRef.current === 'item' || rightDetailModeRef.current === 'empty') {
      setRightDetailMode('closed');
      setSelectedTask(null);
      setSelectedReq(null);
      return;
    }
    if (selectedTaskRef.current || selectedReqRef.current) {
      setRightDetailMode('item');
      setNavFocus('items');
      return;
    }
    const items = navigableItemsRef.current;
    if (items.length > 0) {
      openItemDetail(items[0]!);
      return;
    }
    setSelectedTask(null);
    setSelectedReq(null);
    setRightDetailMode('empty');
  }, [openItemDetail]);

  // When L1 collapses: force items focus. The project detail is a modal now —
  // collapsing the rail no longer has to move it anywhere.
  useEffect(() => {
    if (isMobile) return;
    if (l1Collapsed) {
      setNavFocus('items');
    } else if (navFocusRef.current === 'items' && rightDetailModeRef.current === 'closed') {
      // keep items if user already tabbed; otherwise default projects when reopening L1
    } else if (!l1Collapsed && rightDetailModeRef.current === 'closed') {
      setNavFocus('projects');
    }
  }, [l1Collapsed, isMobile]);

  // Entering L1 from L0 (App H/L): expand project rail only on pane *entry* — never fight Cmd+B.
  const keyboardPane = layout?.keyboardPane ?? 'content';
  const prevWorkKeyboardPaneRef = useRef(keyboardPane);
  useEffect(() => {
    if (previewMode || isMobile || !isActive) return;
    const prev = prevWorkKeyboardPaneRef.current;
    prevWorkKeyboardPaneRef.current = keyboardPane;
    if (keyboardPane !== 'l1') return;
    setNavFocus('projects');
    if (prev === 'l1') return; // already on L1 — allow Cmd+B collapse to stick
    if (l1CollapsedRef.current) layout?.setLeftCollapsed(false);
  }, [keyboardPane, previewMode, isMobile, isActive, layout]);

  // Tasks-page keyboard: Cmd+J/L, Ctrl+Tab, H/L focus panes (content↔L1↔L0), j/k navigation
  useEffect(() => {
    if (previewMode || isMobile || !isActive) return;
    const isMac = navigator.platform.toUpperCase().includes('MAC');
    const onKey = (e: KeyboardEvent) => {
      // L0 app-rail owns j/k/h/l while focused
      if (layout?.keyboardPane === 'l0') return;

      const mod = isMac ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);

      // Ctrl+Tab (always Ctrl, even on Mac): while the task detail modal is open
      // it cycles the MODAL's tabs (details/activity/deliverables/history);
      // only with no modal open does it cycle the page's board views.
      if (e.ctrlKey && !e.metaKey && e.key === 'Tab') {
        e.preventDefault();
        if (selectedTaskRef.current && detailTabCycleRef.current) {
          detailTabCycleRef.current(e.shiftKey ? -1 : 1);
          return;
        }
        const order = BOARD_TYPE_ORDER;
        const idx = order.indexOf(boardTypeRef.current);
        const next = e.shiftKey
          ? order[(idx - 1 + order.length) % order.length]!
          : order[(idx + 1) % order.length]!;
        setBoardType(next);
        return;
      }

      if (mod && !e.altKey && !e.shiftKey) {
        const key = e.key.toLowerCase();
        if (key === 'j') {
          e.preventDefault();
          toggleProjectDetail();
          return;
        }
        if (key === 'l') {
          e.preventDefault();
          openItemDetailOrEmpty();
          return;
        }
      }

      if (mod || e.altKey || e.ctrlKey || e.metaKey) return;
      if (isEditableTarget(e.target)) return;

      const bare = e.key.length === 1 ? e.key.toLowerCase() : e.key;

      // H / ← : items → L1 → L0
      // L / → / Tab : L1 → items
      if (bare === 'h' || bare === 'ArrowLeft') {
        if (l1CollapsedRef.current) {
          e.preventDefault();
          layout?.setLeftCollapsed(false);
          setNavFocus('projects');
          layout?.setKeyboardPane('l1');
          return;
        }
        if (navFocusRef.current === 'items') {
          e.preventDefault();
          setNavFocus('projects');
          layout?.setKeyboardPane('l1');
          return;
        }
        // Already on L1 → focus app rail (L0)
        e.preventDefault();
        layout?.setL0FocusPageId(PAGE.WORK);
        layout?.setLeftCollapsed(false);
        layout?.setKeyboardPane('l0');
        return;
      }
      // L from L1 → item list (JK-capable). Item list is deepest — L there is ignored.
      if (
        (bare === 'l' || bare === 'ArrowRight' || (bare === 'Tab' && !e.shiftKey))
        && !l1CollapsedRef.current
        && navFocusRef.current === 'projects'
      ) {
        e.preventDefault();
        setNavFocus('items');
        layout?.setKeyboardPane('content');
        return;
      }
      if (
        (bare === 'l' || bare === 'ArrowRight')
        && (l1CollapsedRef.current || navFocusRef.current === 'items')
      ) {
        e.preventDefault();
        return;
      }

      const move = bare === 'j' || bare === 'ArrowDown' ? 1
        : bare === 'k' || bare === 'ArrowUp' ? -1
        : 0;
      if (!move) return;

      const focus = l1CollapsedRef.current ? 'items' : navFocusRef.current;
      if (focus === 'projects') {
        e.preventDefault();
        layout?.setKeyboardPane('l1');
        const list = sortedProjectsRef.current;
        // Index 0 = All, then each project
        const len = list.length + 1;
        if (list.length === 0) return;
        const cur = selectedProjectIdRef.current == null
          ? 0
          : list.findIndex(p => p.id === selectedProjectIdRef.current) + 1;
        const base = cur < 0 ? 0 : cur;
        const nextIdx = Math.max(0, Math.min(len - 1, base + move));
        if (nextIdx === 0) {
          selectAllProjects();
          requestAnimationFrame(() => {
            document.querySelector('[data-project-id="__all__"]')?.scrollIntoView({ block: 'nearest' });
          });
        } else {
          const next = list[nextIdx - 1]!;
          selectProject(next.id);
          requestAnimationFrame(() => {
            document.querySelector(`[data-project-id="${next.id}"]`)?.scrollIntoView({ block: 'nearest' });
          });
        }
        return;
      }

      // items focus — only backlog / kanban
      const bt = boardTypeRef.current;
      if (bt !== 'backlog' && bt !== 'kanban') return;
      e.preventDefault();
      layout?.setKeyboardPane('content');
      const items = navigableItemsRef.current;
      if (items.length === 0) {
        setRightDetailMode(prev => (prev === 'closed' ? 'empty' : prev));
        return;
      }
      const curId = selectedTaskRef.current?.id ?? selectedReqRef.current?.id ?? null;
      let idx = curId
        ? items.findIndex(it => it.data.id === curId)
        : -1;
      if (idx < 0) idx = move > 0 ? -1 : 0;
      const nextIdx = Math.max(0, Math.min(items.length - 1, idx + move));
      openItemDetail(items[nextIdx]!);
      requestAnimationFrame(() => {
        document.querySelector(`[data-work-item-id="${items[nextIdx]!.data.id}"]`)?.scrollIntoView({ block: 'nearest' });
      });
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [
    previewMode, isMobile, isActive, toggleProjectDetail, openItemDetailOrEmpty,
    selectProject, selectAllProjects, openItemDetail, layout,
  ]);

  if (loading) return <PageLoading label={t('work:task.loadingPage')} />;

  // Which slot is open — ONE derivation (lib/workDetailLayout.ts). The old gate was
  // `mode !== 'closed'`, which also mounted the RIGHT container while the project panel was open
  // on the LEFT, leaving an empty column (Owner report 2026-11-28).
  const hasSelectedItem = !!(selectedTask || selectedReq);
  const { showDetailSlot } = resolveDetailSlots({
    isMobile,
    mode: rightDetailMode,
    hasSelectedItem,
    mobileShowDetail,
  });

  return (
    <div className="flex-1 overflow-hidden flex bg-surface-primary">
      {/* ── L1 Projects sidebar (desktop) ── */}
      {!isMobile && (
        <ProjectSidebar
          projects={sidebarProjects}
          selectedProjectId={selectedProjectId}
          allSelected={viewMode === 'all' && !selectedProjectId}
          taskCounts={allTaskCounts}
          totalTaskCount={totalTaskCount}
          onSelectAll={() => {
            selectAllProjects();
            setNavFocus('projects');
          }}
          onSelectProject={(id) => {
            selectProject(id);
            setNavFocus('projects');
          }}
          onEditProject={(id) => {
            // Gear button = open the project detail MODAL. Selection/filter is not
            // touched — the modal is a peek, not a navigation (Owner 2026-12-22).
            setProjectModalId(id);
            setNavFocus('projects');
          }}
          onCreateProject={() => setShowCreateProject(true)}
          onCollapse={() => layout?.setLeftCollapsed(!l1Collapsed)}
          width={projectSidebar.width}
          onResizeStart={projectSidebar.onResizeStart}
          hidden={l1Collapsed}
          focused={keyboardPane === 'l1' && navFocus === 'projects' && !l1Collapsed}
          onActivate={() => setNavFocus('projects')}
        />
      )}

      {/* W54（Owner 2026-12-08）：项目详情不再在主体左侧单独占一列 ——
          统一走右下那个详情槽，与需求/任务详情同一个落点。 */}

      {/* ── Task Board + Project Context (main) ── */}
      <div
        data-keyboard-pane="content"
        onPointerDown={() => setNavFocus('items')}
        className="flex-1 min-w-0 overflow-hidden flex flex-col bg-surface-primary"
      >
        {/* Flash */}
        {flash && <div className="mx-6 mt-2 px-3 py-1.5 bg-green-500/15 text-green-600 text-xs rounded-lg">{flash}</div>}

        {/* Top bar */}
        {isMobile ? (
          <div className="shrink-0">
            {/* Mobile Row 1: title + action buttons */}
            <div className="flex items-center gap-2 px-3 h-11">
              <MobileMenuButton />
              {selectedProject ? (
                <div className="flex items-center gap-1 min-w-0 flex-1">
                  <span className="text-sm font-semibold text-fg-primary truncate">{selectedProject.name}</span>
                  <button onClick={toggleProjectDetail}
                    className={`w-6 h-6 flex items-center justify-center rounded-md transition-colors shrink-0 ${projectModalId === selectedProject.id ? 'bg-surface-overlay text-fg-primary' : 'text-fg-tertiary'}`}>
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>
                  </button>
                </div>
              ) : (
                <h2 className="text-sm font-semibold text-fg-primary min-w-0 flex-1 truncate">
                  {t('work:task.projectsCount', { count: projects.length })}
                </h2>
              )}
              <div className="flex items-center gap-1 shrink-0">
                <button onClick={() => setShowCreateProject(true)} className="px-2 py-1 text-[11px] bg-brand-600 text-on-brand rounded-md">{t('work:task.shortProject')}</button>
                <button onClick={openCreateReq} className="px-2 py-1 text-[11px] bg-brand-600 text-on-brand rounded-md">{t('work:task.shortReq')}</button>
                <button onClick={() => { setTaskProjectId(selectedProjectId ?? ''); setShowCreateTask(true); }} className="px-2 py-1 text-[11px] border border-amber-500/60 text-amber-600 rounded-md">{t('work:task.shortTask')}</button>
              </div>
            </div>
            {/* Mobile Row 2: view toggle + filter. This row must never clip a
                control: measured at a real 315px viewport, `Filter` ended 31px past
                the right edge (the view toggle alone is 184px, the archive button
                ~90). Wrapping is the only rule that holds at every width without
                magic breakpoints: it costs a line only when the content genuinely
                does not fit, and 360px+ still renders a single row. */}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 min-h-9">
              <div className="flex items-center border border-border-default/60 rounded-md overflow-hidden shrink-0">
                {/* Mobile view toggle. This row listed only backlog/kanban/dag, so
                    on a phone the workflow board — its templates, run history and
                    cards — had no entry point at all. Measured at a real 315px
                    viewport: three buttons rendered, 'workflows' was not in the
                    DOM. Four now, matching the desktop toggle and the swipe order. */}
                {(['backlog', 'kanban', 'dag', 'workflows'] as const).map(v => (
                  <button key={v} onClick={() => setBoardType(v)}
                    className={`px-2 py-0.5 text-[10px] font-medium whitespace-nowrap transition-colors ${boardType === v ? 'bg-brand-600/25 text-brand-500' : 'text-fg-tertiary'}`}
                  >{v === 'backlog' ? t('work:task.backlog') : v === 'kanban' ? t('work:task.kanban') : v === 'dag' ? t('work:task.dag') : t('work:task.workflows', 'Workflows')}</button>
                ))}
              </div>
              {closedCount > 0 && (
                <button onClick={() => setShowClosed(v => !v)} className={`text-[10px] shrink-0 px-2 py-0.5 rounded-md transition-colors ${showClosed ? 'bg-surface-overlay text-fg-secondary' : 'text-fg-tertiary'}`}>
                  {showClosed ? t('work:task.hideArchived') : t('work:task.archivedCount', { count: closedCount })}
                </button>
              )}
              <div className="flex-1" />
              {statusFilter && (
                <button onClick={() => setStatusFilter(null)}
                  className="px-2 py-0.5 text-[11px] rounded-md font-medium bg-brand-600/20 text-brand-500 ring-1 ring-brand-500/30 flex items-center gap-1">
                  {t(`common:status.${statusFilter === 'in_progress' ? 'inProgress' : statusFilter}`)}
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
                </button>
              )}
              {(activeProjects.length > 1 || agents.length > 0 || authUser?.id) && (
                <button onClick={() => setShowFilterSheet(true)}
                  className={`px-2 py-1 text-[11px] rounded-md font-medium transition-colors flex items-center gap-1 ${
                    agentFilter.size > 0 || myTasksOnly
                      ? 'bg-brand-600/20 text-brand-500 ring-1 ring-brand-500/30'
                      : 'border border-border-default text-fg-secondary'
                  }`}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" /></svg>
                  <span>{(agentFilter.size + (myTasksOnly ? 1 : 0)) > 0 ? t('work:task.filterWithCount', { count: agentFilter.size + (myTasksOnly ? 1 : 0) }) : t('work:task.filter')}</span>
                </button>
              )}
            </div>
          </div>
        ) : (
        <div data-electron-drag className="electron-mac-top-safe flex items-center gap-3 px-6 pt-3 pb-3 shrink-0">
          {/* Toggle projects sidebar (L1) */}
          <button
            data-no-drag
            type="button"
            onClick={() => {
              layout?.setLeftCollapsed(!l1Collapsed);
              setNavFocus('projects');
            }}
            className={`w-7 h-7 flex items-center justify-center rounded-md transition-colors shrink-0 ${
              l1Collapsed ? 'bg-brand-500/15 text-brand-500 hover:bg-brand-500/25' : 'text-fg-tertiary hover:bg-surface-elevated hover:text-fg-secondary'
            }`}
            title={l1Collapsed ? t('work:task.expand') : t('work:task.collapse')}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
              <line x1="9" y1="3" x2="9" y2="21" />
            </svg>
          </button>
          {/* Project title + settings */}
          {selectedProject ? (
            <div data-no-drag className="flex items-center gap-1 shrink-0 min-w-0">
              <InlineEditableText
                value={selectedProject.name}
                onSave={async (name) => { await api.projects.update(selectedProject.id, { name } as Partial<ProjectInfo>); refreshProjects(); }}
                className="text-sm font-semibold text-fg-primary"
              />
              <button
                onClick={() => setProjectModalId(selectedProject.id)}
                className="w-6 h-6 flex items-center justify-center rounded-md text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated transition-colors"
                title={t('work:project.settingsTitle')}
                aria-label={t('work:project.settingsTitle')}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>
              </button>
            </div>
          ) : (
            <h2 className="text-sm font-semibold text-fg-primary shrink-0">
              {t('work:task.projectsCount', { count: projects.length })}
            </h2>
          )}
          {closedCount > 0 && (
            <button onClick={() => setShowClosed(v => !v)} className={`text-[10px] shrink-0 px-2 py-0.5 rounded-md transition-colors ${showClosed ? 'bg-surface-overlay text-fg-secondary' : 'text-fg-tertiary hover:text-fg-secondary'}`}>
                {showClosed ? t('work:task.hideArchivedWithCount', { count: closedCount }) : t('work:task.archivedCount', { count: closedCount })}
            </button>
          )}

          <div data-no-drag className="flex items-center border border-border-default/60 rounded-md overflow-hidden shrink-0">
            {(['backlog', 'kanban', 'dag', 'workflows'] as const).map(v => (
              <button key={v} onClick={() => setBoardType(v)}
                className={`px-2.5 py-1 text-[10px] font-medium transition-colors ${boardType === v ? 'bg-brand-600/25 text-brand-500' : 'text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated'}`}
              >{v === 'backlog' ? t('work:task.backlog') : v === 'kanban' ? t('work:task.kanban') : v === 'dag' ? t('work:task.dag') : t('work:task.workflows', 'Workflows')}</button>
            ))}
          </div>

          {/* Actions */}
          <div data-no-drag className="flex items-center gap-1.5 shrink-0">
            <button onClick={() => setShowCreateProject(true)} className="px-3 py-1.5 border border-border-default text-fg-secondary hover:bg-surface-elevated text-xs rounded-lg font-medium transition-colors">{t('work:task.newProjectBtn')}</button>
            <button onClick={openCreateReq} className="px-3 py-1.5 bg-brand-600 hover:bg-brand-500 text-on-brand text-xs rounded-lg font-medium transition-colors">{t('work:task.newRequirement')}</button>
            <button onClick={() => { setTaskProjectId(selectedProjectId ?? ''); setShowCreateTask(true); }} className="px-3 py-1.5 border border-amber-500/60 text-amber-600 hover:bg-amber-500/10 text-xs rounded-lg font-medium transition-colors">{t('work:task.newTaskBtn')}</button>
          </div>

          <div className="flex-1" />

        </div>
        )}

        {/* P1-7（review 2026-12-21）：每页一个 h1。Tasks 页此前只有项目名（h2），
            没有页面标题；补一个视觉隐藏的 h1 给读屏与文档大纲。 */}
        <h1 className="sr-only">{t('work:title')}</h1>

        {/* Team/agent filter bar — desktop only (hidden in workflows view) */}
        {!isMobile && boardType !== 'workflows' && (teamFilterItems.length > 0 || authUser?.id) && (projectTaskCount > 0 || filteredReqs.length > 0 || agentFilter.size > 0 || myTasksOnly) && (
          <div className="px-6 py-1.5 flex items-center gap-1.5 overflow-x-auto scrollbar-hide shrink-0">
            <button type="button" onClick={() => { setAgentFilter(new Set()); setMyTasksOnly(false); }}
              className={`text-[10px] text-fg-tertiary hover:text-fg-secondary px-2 py-1 rounded-md bg-surface-elevated/60 hover:bg-surface-overlay shrink-0 transition-all ${agentFilter.size > 0 || myTasksOnly ? 'visible opacity-100' : 'invisible opacity-0'}`}>{t('work:task.clear')}</button>
            {authUser?.id && (
              <button
                type="button"
                onClick={() => setMyTasksOnly(v => !v)}
                className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] shrink-0 transition-all ${
                  myTasksOnly ? 'bg-green-600/20 text-green-500 ring-1 ring-green-500/40' : 'text-fg-tertiary hover:bg-surface-elevated hover:text-fg-secondary'
                }`}
              >
                {t('work:task.myTasks')}
              </button>
            )}
            {teamFilterItems.map(item => {
              if (item.kind === 'team') {
                const selected = item.agentIds.every(id => agentFilter.has(id));
                const partial = !selected && item.agentIds.some(id => agentFilter.has(id));
                return (
                  <button key={`team-${item.id}`} onClick={() => {
                    setAgentFilter(prev => {
                      const next = new Set(prev);
                      if (selected) { for (const id of item.agentIds) next.delete(id); }
                      else { for (const id of item.agentIds) next.add(id); }
                      return next;
                    });
                  }}
                    className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] shrink-0 transition-all ${
                      selected ? 'bg-brand-600/20 text-brand-500 ring-1 ring-brand-500/40'
                      : partial ? 'bg-brand-600/10 text-brand-400 ring-1 ring-brand-500/20'
                      : 'text-fg-tertiary hover:bg-surface-elevated hover:text-fg-secondary'
                    }`}>
                    <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2"><path strokeLinecap="round" strokeLinejoin="round" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
                    {item.name}
                    <span className="text-[9px] text-fg-muted">{item.agentIds.length}</span>
                  </button>
                );
              }
              const a = item.agent;
              const selected = agentFilter.has(a.id);
              return (
                <button key={a.id} onClick={() => toggleAgentFilter(a.id)}
                  className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] shrink-0 transition-all ${
                    selected ? 'bg-brand-600/20 text-brand-500 ring-1 ring-brand-500/40' : 'text-fg-tertiary hover:bg-surface-elevated hover:text-fg-secondary'
                  }`}>
                  <span className={`w-4 h-4 rounded-full flex items-center justify-center text-[9px] font-bold shrink-0 ${selected ? 'bg-brand-600 text-on-brand' : 'bg-surface-overlay text-fg-secondary'}`}>{a.name[0]?.toUpperCase()}</span>
                  {a.name}
                </button>
              );
            })}
          </div>
        )}

        {projects.length === 0 ? (
          <div className="flex-1 flex items-center justify-center p-8">
            <div className="max-w-sm w-full text-center space-y-3">
              <div className="w-12 h-12 mx-auto rounded-xl bg-brand-500/10 flex items-center justify-center">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="text-brand-500"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" /></svg>
              </div>
              <h3 className="text-sm font-medium text-fg-secondary">{t('work:task.emptyNoProjectsTitle')}</h3>
              <p className="text-xs text-fg-tertiary leading-relaxed">{t('work:task.emptyNoProjectsHint')}</p>
              <button onClick={() => setShowCreateProject(true)} className="inline-flex items-center gap-1.5 px-4 py-2 text-xs bg-brand-600 hover:bg-brand-500 text-on-brand rounded-lg font-medium transition-colors">
                {t('work:project.newProject')}
              </button>
            </div>
          </div>
        ) : filteredTasksFlat.length === 0 && filteredReqs.length === 0 ? (
          <div className="flex-1 flex items-center justify-center p-8">
            <div className="max-w-sm w-full text-center space-y-3">
              <div className="w-12 h-12 mx-auto rounded-xl bg-brand-500/10 flex items-center justify-center">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="text-brand-500"><path d="M9 11l3 3L22 4" /><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" /></svg>
              </div>
              {(agentFilter.size > 0 || myTasksOnly) ? (
                <>
                  <h3 className="text-sm font-medium text-fg-secondary">{t('work:task.emptyFilteredTitle', { defaultValue: 'No matching work' })}</h3>
                  <p className="text-xs text-fg-tertiary leading-relaxed">{t('work:task.emptyFilteredHint', { defaultValue: 'Nothing matches the current assignee filter. Clear filters to see all items in this project.' })}</p>
                  <button type="button" onClick={() => { setAgentFilter(new Set()); setMyTasksOnly(false); }}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs border border-border-default text-fg-secondary hover:bg-surface-elevated rounded-lg font-medium transition-colors">
                    {t('work:task.clear')}
                  </button>
                </>
              ) : (
                <>
                  <h3 className="text-sm font-medium text-fg-secondary">{t('work:task.emptyNoReqsTitle')}</h3>
                  <p className="text-xs text-fg-tertiary leading-relaxed whitespace-pre-line">{t('work:task.emptyNoReqsHint')}</p>
                  <div className="flex items-center justify-center gap-2 pt-1">
                    <button onClick={openCreateReq} className="inline-flex items-center gap-1.5 px-4 py-2 text-xs bg-brand-600 hover:bg-brand-500 text-on-brand rounded-lg font-medium transition-colors">
                      {t('work:task.createRequirementCta')}
                    </button>
                    <button onClick={() => { setTaskProjectId(selectedProjectId ?? ''); setShowCreateTask(true); }}
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-xs border border-amber-500/60 text-amber-600 hover:bg-amber-500/10 rounded-lg font-medium transition-colors">
                      {t('work:task.newTaskBtn')}
                    </button>
                  </div>
                  {viewMode === 'project' && (
                    <p className="pt-3 text-[11px] text-fg-tertiary leading-relaxed">
                      {t('work:task.emptyNoReqsUnassignedHint')}{' '}
                      <button type="button" onClick={() => selectAllProjects()}
                        className="inline text-brand-500 hover:text-brand-500 hover:underline">
                        {t('work:allProjects')}
                      </button>
                    </p>
                  )}
                </>
              )}
            </div>
          </div>
        ) : boardType === 'backlog' ? (
          <div className="flex-1 min-h-0 flex flex-col">
          <BacklogTable
            tasks={filteredTasksFlat}
            requirements={filteredReqs}
            agents={agents}
            projects={projects}
            hideProjectColumn={!!selectedProjectId}
            onTaskClick={onBacklogTaskClick}
            onReqClick={onBacklogReqClick}
            onRefresh={afterWorkItemMutation}
            selectedTaskId={selectedTask?.id}
            selectedReqId={selectedReq?.id}
            onQuickCreateReq={handleQuickCreateReq}
            onQuickCreateTask={handleQuickCreateTask}
            onLoadMore={() => void loadMoreTasks()}
            hasMore={truncatedStatuses.length > 0}
            loadingMore={loadingMoreTasks}
          />
          </div>
        ) : boardType === 'workflows' ? (
          <div
            className="flex-1 min-h-0 flex flex-col relative"
          >
          <WorkflowsPanel teamId={null} defaultTeamId={selectedProjectTeamId} projectId={selectedProjectId} agents={agents} users={users} projects={projects} onViewRunTasks={(reqId) => {
            const req = allRequirements.find(r => r.id === reqId);
            if (req) {
              openRequirementInDag(req);
            } else {
              api.requirements.get(reqId).then(resp => {
                if (resp.requirement) {
                  setAllRequirements(prev => [...prev, resp.requirement]);
                  openRequirementInDag(resp.requirement);
                }
              }).catch(() => {});
            }
          }} />
          {/* No button here on purpose: leaving this view is a gesture (left swipe),
              decided by the owner. The wrapper above owns the touch handlers; the
              graph keeps its own right-chevron button to come the other way. */}
          </div>
        ) : boardType === 'dag' ? (
          <div className="flex-1 min-h-0 flex flex-col relative">
          <TaskDAG
            tasks={(() => {
              const allDagTasks = filterTasks(Object.values(board).flat(), true);
              if (previewMode && selectedReq) {
                const reqTaskIds = new Set(selectedReq.taskIds ?? []);
                return allDagTasks.filter(t => reqTaskIds.has(t.id));
              }
              // Focus data: the board only carries active work, so an archived
              // run's tasks are merged in explicitly (deduped by id).
              if (dagFocusTasks.length === 0) return allDagTasks;
              const byId = new Map(allDagTasks.map(t => [t.id, t]));
              for (const task of dagFocusTasks) byId.set(task.id, task);
              return [...byId.values()];
            })()}
            requirements={(() => {
              const base = previewMode && selectedReq ? [selectedReq] : filteredReqs;
              // The focus requirement must render even when it is archived, and
              // even when it is not in the (paginated) requirement list.
              if (!dagFocusReq || base.some(r => r.id === dagFocusReq.id)) return base;
              return [dagFocusReq, ...base];
            })()}
            agents={agents}
            users={users}
            showArchived={showClosed}
            onShowArchivedChange={setShowClosed}
            // The graph owns the click semantics (see lib/dagFocus.ts), so it gets
            // *idempotent* selectors instead of the board's "click the same card
            // again = deselect" toggles. With a toggle, a click that the graph
            // means as "select" would close a panel that already shows that
            // entity, and "re-click = leave the focus" could never be told apart
            // from "re-click = deselect".
            onTaskClick={forceOpenTask}
            onReqClick={forceOpenReq}
            mobile={isMobile}
            onCollapseDAG={() => { setDagExpandReqId(null); setDagFocusReq(null); setDagFocusTasks([]); }}
            /* 「查看所有」的第二半：清掉选中并关详情。onCollapseDAG 只清图上的
               聚焦态；选中不清，弹窗还挂着（Owner 2026-12-23）。 */
            onShowAll={handleCloseDetail}
            onDependencyChange={refreshBoard}
            selectedTaskId={selectedTask?.id}
            selectedReqId={selectedReq?.id}
            defaultExpandedNodeId={dagExpandReqId ?? (previewMode && selectedReq ? `req-${selectedReq.id}` : undefined)}
            previewMode={previewMode}
          />
          {isMobile && (
            <button onClick={() => setBoardType('kanban')} className="absolute left-3 top-1/2 -translate-y-1/2 w-11 h-11 rounded-full bg-brand-500 border border-brand-400/60 shadow-xl shadow-brand-500/30 flex items-center justify-center text-on-brand active:bg-brand-400 backdrop-blur-sm z-10" title={t('work:task.backToKanban')}>
              <svg className="w-5 h-5" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M12.79 5.23a.75.75 0 01-.02 1.06L8.832 10l3.938 3.71a.75.75 0 11-1.04 1.08l-4.5-4.25a.75.75 0 010-1.08l4.5-4.25a.75.75 0 011.06.02z" clipRule="evenodd" /></svg>
            </button>
          )}
          {/* Onward to the workflows board. The dependency graph used to be the
              last view a thumb could reach; adding a fourth view left it with no
              way forward except the header toggle. Mirrors the button on the left. */}
          {isMobile && (
            <button onClick={() => setBoardType('workflows')} className="absolute right-3 top-1/2 -translate-y-1/2 w-11 h-11 rounded-full bg-brand-500 border border-brand-400/60 shadow-xl shadow-brand-500/30 flex items-center justify-center text-on-brand active:bg-brand-400 backdrop-blur-sm z-10" title={t('work:task.toWorkflows', 'Workflows')}>
              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg>
            </button>
          )}
          </div>
        ) : (
          <div
            ref={kanbanScrollRef}
            className="flex-1 min-h-0 overflow-auto px-4 py-5"
            onScroll={e => {
              // Columns are rendered inside this one vertical scroller, so reaching
              // its bottom means every truncated column was scrolled to its end.
              if (truncatedStatuses.length === 0) return;
              const el = e.currentTarget;
              if (el.scrollTop + el.clientHeight >= el.scrollHeight - 240) void loadMoreTasks();
            }}
          >
            <div className="flex gap-3 items-stretch">
              {visibleColumns.map(col => {
                const colTasks = getColumnTasks(col);
                const colReqs = getColumnReqs(col);
                const itemCount = colTasks.length + colReqs.length;
                const isOver = dragOverCol === col.id;
                return (
                  <div key={col.id}
                    className={`w-[280px] shrink-0 rounded-xl flex flex-col transition-colors ${isOver ? 'bg-surface-elevated/60 ring-1 ring-brand-500/30' : 'bg-surface-secondary/50'}`}
                    onDragOver={e => onDragOver(e, col.id)} onDragLeave={e => onDragLeave(e, col.id)} onDrop={e => void onDrop(e, col.id)}>
                    <div className={`flex justify-between items-center px-3 py-2.5 shrink-0 border-b border-border-default/30 sticky top-0 z-10 rounded-t-xl ${isOver ? 'bg-surface-elevated/60' : 'bg-surface-secondary/50'}`}>
                      <div className="flex items-center gap-2">
                        <span className={`w-2 h-2 rounded-full ${col.accent.replace('border-t-', 'bg-')}`} />
                        <span className="text-xs font-semibold text-fg-secondary uppercase tracking-wider">{col.label}</span>
                      </div>
                      <span className="text-[11px] text-fg-tertiary font-medium tabular-nums">{itemCount}</span>
                    </div>
                    <div className="space-y-2 px-2 py-2">
                      {(() => {
                        type CardItem = { kind: 'req'; data: RequirementInfo; time: number } | { kind: 'task'; data: TaskInfo; time: number };
                        const items: CardItem[] = [
                          ...colReqs.map(r => ({ kind: 'req' as const, data: r, time: new Date(r.updatedAt ?? r.createdAt).getTime() })),
                          ...colTasks.map(tk => ({ kind: 'task' as const, data: tk, time: new Date(tk.updatedAt ?? tk.createdAt ?? 0).getTime() })),
                        ];
                        items.sort((a, b) => b.time - a.time);
                        return items.map(item => {
                          if (item.kind === 'req') {
                            const req = item.data;
                            // blocked 需求同样按缘由显示（等待依赖项完成 / 被暂停，等待恢复），与任务卡同一条词表。
                            const badge = blockedChipFor(t, req) ?? reqStatusBadges[req.status] ?? { label: req.status, cls: 'bg-gray-500/15 text-fg-secondary' };
                            const reqProject = viewMode === 'all' && req.projectId ? projects.find(p => p.id === req.projectId) ?? null : null;
                            const creatorName = resolveActorName(req.createdBy, agents, users) ?? req.createdBy.slice(0, 10);
                            return (
                              <KanbanReqCard key={`req-${req.id}`} req={req} badge={badge}
                                reqProjectName={reqProject?.name} creatorName={creatorName}
                                isSelected={selectedReq?.id === req.id} t={t}
                                onDragStart={onDragStartReq} onDragEnd={onDragEnd} onSelect={handleSelectReq}
                                onApprove={handleApproveReq} onReject={setRejectReqId} />
                            );
                          }
                          const task = item.data;
                          // blocked 闭态 chip 走词表（带缘由）；静态 subStatusBadges 是菜单词兜底。
                          const chip = taskStatusChip(task.status, t, task.status === 'blocked' ? blockedReasonOf(task, id => boardTaskMap.get(id)) : undefined) ?? subStatusBadges[task.status];
                          const isSchedTask = task.taskType === 'scheduled' && !!task.scheduleConfig;
                          const schedLabel = isSchedTask ? (task.scheduleConfig!.every ? t('work:task.everyInterval', { interval: task.scheduleConfig!.every }) : task.scheduleConfig!.cron ? t('work:task.cronLabel') : t('work:task.scheduledShort')) : null;
                          const taskProjName = viewMode === 'all' && task.projectId ? (() => { const n = projects.find(p => p.id === task.projectId)?.name; return n && n !== 'default' ? n : null; })() : null;
                          const taskReqTitle = task.requirementId ? allRequirements.find(r => r.id === task.requirementId)?.title ?? null : null;
                          const taskCreatorName = task.createdBy ? (resolveActorName(task.createdBy, agents, users) ?? task.createdBy) : null;
                          const assignee = task.assignedAgentId ? agents.find(a => a.id === task.assignedAgentId) : undefined;
                          return (
                            <KanbanTaskCard key={task.id} task={task}
                              chipLabel={chip?.label} chipCls={chip?.cls}
                              schedLabel={schedLabel} taskProjName={taskProjName} taskReqTitle={taskReqTitle}
                              taskCreatorName={taskCreatorName}
                              assigneeName={assignee?.name ?? (task.assignedAgentId ? task.assignedAgentId.slice(0, 8) : undefined)}
                              assigneeDotClass={STATUS_DOT[assignee?.status ?? ''] ?? 'bg-gray-500'}
                              isSelected={selectedTask?.id === task.id} t={t}
                              onDragStart={onDragStartTask} onDragEnd={onDragEnd} onSelect={handleSelectTask} />
                          );
                        });
                      })()}
                    </div>
                    {isOver && (
                      <div className="sticky bottom-2 mx-2 mb-2 border-2 border-dashed border-brand-500/25 rounded-lg h-10 flex items-center justify-center shrink-0 bg-surface-secondary/80 backdrop-blur-sm">
                        <span className="text-[11px] text-brand-500/50">{t('work:task.dropHere')}</span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Resize handle — desktop only, when detail is open */}
      {/* ── Item detail modals (Owner 2026-12-22): the right-side detail slot is gone —
          task / requirement / empty details are modals on every viewport. The task wins
          when both are selected; closing it reveals the requirement behind (old dual view). ── */}
      {showDetailSlot && selectedTask ? (
        <DetailModalShell onClose={handleCloseDetail} ariaLabel={selectedTask.title}>
          <TaskDetailPanel
            task={selectedTask}
            agents={agents}
            projects={projects}
            requirements={allRequirements}
            allTasks={Object.values(board).flat()}
            users={users}
            onClose={handleCloseTask}
            onRefresh={handleTaskRefresh}
            authUser={authUser}
            scrollToComments={scrollToComments}
            onScrollToCommentsDone={() => setScrollToComments(false)}
            onReqClick={req => { setSelectedReq(req); setSelectedTask(null); setRightDetailMode('item'); }}
            onProjectClick={toggleProjectFilter}
            tabCycleRef={detailTabCycleRef}
          />
        </DetailModalShell>
      ) : showDetailSlot && selectedReq ? (
        <DetailModalShell onClose={handleCloseDetail} ariaLabel={selectedReq.title}>
          <RequirementDetailPanel
            req={selectedReq}
            agents={agents}
            projects={projects}
            allTasks={Object.values(board).flat()}
            users={users}
            onClose={handleCloseDetail}
            onApprove={handleApproveReq}
            onReject={id => { setRejectReqId(id); }}
            onCancel={async id => { await handleDeleteReq(id); handleCloseDetail(); }}
            onStatusChange={async (id, status) => {
              try { await api.requirements.updateStatus(id, status); msg(t(`work:status.requirement.${status}`, status)); markNotifRead({ requirementId: id }); handleReqRefresh(); } catch (e) { msg(`Error: ${e}`); }
            }}
            scrollToComments={scrollToComments}
            onScrollToCommentsDone={() => setScrollToComments(false)}
            onRefresh={handleReqRefresh}
            authUser={authUser}
            onTaskClick={task => {
              setSelectedTask(task);
              setSelectedReq(null);
              setRightDetailMode('item');
              enterMobileDetail();
            }}
            onCreateTask={(reqId, projectId) => {
              setTaskRequirementId(reqId);
              if (projectId) setTaskProjectId(projectId);
              // 实体转移，不是同实体动作：先关需求详情再显示新建弹窗，
              // 不让两个 modal 叠着（Owner 2026-12-26：分情况）。
              handleCloseDetail();
              setShowCreateTask(true);
            }}
            onProjectClick={toggleProjectFilter}
            previewMode={previewMode}
          />
        </DetailModalShell>
      ) : showDetailSlot ? (
        <DetailModalShell onClose={handleCloseDetail} ariaLabel={t('work:task.emptyDetailTitle')} compact>
          <div className="flex items-center justify-center p-8">
            <div className="max-w-xs w-full text-center space-y-3">
              <div className="w-12 h-12 mx-auto rounded-xl bg-surface-elevated flex items-center justify-center">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="text-fg-tertiary"><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M9 12h6" /></svg>
              </div>
              <h3 className="text-sm font-medium text-fg-secondary">{t('work:task.emptyDetailTitle', { defaultValue: 'No item selected' })}</h3>
              <p className="text-xs text-fg-tertiary leading-relaxed">{t('work:task.emptyDetailHint', { defaultValue: 'Select a requirement or task from the list, or create one to get started.' })}</p>
              <div className="flex items-center justify-center gap-2">
                <button onClick={openCreateReq} className="px-3 py-1.5 text-[11px] bg-brand-600 hover:bg-brand-500 text-on-brand rounded-lg font-medium">{t('work:task.newRequirement')}</button>
                <button onClick={() => { setTaskProjectId(selectedProjectId ?? ''); setShowCreateTask(true); }}
                  className="px-3 py-1.5 text-[11px] border border-amber-500/60 text-amber-600 rounded-lg font-medium">{t('work:task.newTaskBtn')}</button>
              </div>
              <button type="button" onClick={handleCloseDetail} className="text-[11px] text-fg-tertiary hover:text-fg-secondary">{t('common:close')}</button>
            </div>
          </div>
        </DetailModalShell>
      ) : null}

      {showCreateProject && (
        <NewProjectModal
          orgId={authUser?.orgId}
          onCreated={handleProjectCreated}
          onClose={() => setShowCreateProject(false)}
        />
      )}

      {/* ── Project detail modal (gear button / top-bar settings icon) ── */}
      {projectModalId && (() => {
        const modalProject = projects.find(p => p.id === projectModalId);
        if (!modalProject) return null;
        return (
          <ProjectDetailModal
            project={modalProject}
            tasks={Object.values(board).flat().filter(t => t.projectId === modalProject.id)}
            requirements={allRequirements.filter(r => r.projectId === modalProject.id)}
            agents={agents}
            onClose={() => setProjectModalId(null)}
            onDeleteProject={() => { handleDeleteProject(modalProject.id); setProjectModalId(null); }}
            onUpdateProject={async (data) => { await api.projects.update(modalProject.id, data); refreshProjects(); }}
            // The milestone panel drives the BOARD's milestone filter, which is scoped to the
            // selected project — it only makes sense while the modal shows that same project.
            milestoneSlot={modalProject.id === selectedProjectId ? (
              <MilestonePanel
                projectId={selectedProjectId}
                milestones={milestones}
                selected={milestoneFilter}
                onSelect={setMilestoneFilter}
                onChanged={() => { void refreshMilestones(selectedProjectId); }}
                onDeleted={(id) => { if (milestoneFilter === id) setMilestoneFilter(MILESTONE_ALL); }}
                previewMode={previewMode}
              />
            ) : undefined}
          />
        );
      })()}

      {/* Nested quick-create: create a project without leaving the task/requirement dialog */}
      {inlineProjectFor && (
        <NewProjectModal
          orgId={authUser?.orgId}
          onCreated={p => {
            setProjects(prev => (prev.some(x => x.id === p.id) ? prev : [...prev, p]));
            if (inlineProjectFor === 'task') { setTaskProjectId(p.id); setTaskRequirementId(''); }
            else setReqProjectId(p.id);
            setInlineProjectFor(null);
            msg(t('work:task.projectCreated'));
          }}
          onClose={() => setInlineProjectFor(null)}
        />
      )}

      {/* ── Create Task Modal ── */}
      {/* Portal 到 body + 顶层档位（z-50）：详情内「+ Task」已改为先关详情
          再开本弹窗（实体转移，见 onCreateTask）；portal 是防御——本弹窗也从
          工具栏打开，任何未来路径都不该再与 portal 弹窗同 z 竞争。 */}
      {showCreateTask && createPortal(
        <div className="fixed inset-0 z-[10050] flex items-center justify-center bg-black/60 p-3" onClick={() => { setShowCreateTask(false); setTaskCreateError(''); }}>
          <div className={`bg-surface-secondary border border-border-default rounded-xl p-6 space-y-4 max-h-[90dvh] overflow-y-auto ${isMobile ? 'w-full' : 'w-[28rem]'}`} onClick={e => e.stopPropagation()}>
            <h3 className="text-base font-semibold text-fg-primary">{t('work:task.newTask')}</h3>
            <div className={ROW_GRID_CLS}>
              <label className={ROW_LABEL_CLS}>{t('work:task.taskType')}</label>
              <div className="inline-flex w-full p-0.5 bg-surface-elevated border border-border-default rounded-lg">
                {(['standard', 'scheduled'] as const).map(v => (
                  <button key={v} type="button" onClick={() => setTaskType(v)} aria-pressed={taskType === v}
                    className={`flex-1 px-3 py-1.5 text-sm rounded-md transition-colors ${taskType === v ? 'bg-brand-600 text-on-brand font-medium' : 'text-fg-secondary hover:text-fg-primary'}`}>
                    {v === 'standard' ? t('work:task.taskTypeStandard') : t('work:task.taskTypeScheduled')}
                  </button>
                ))}
              </div>
              <label className={ROW_LABEL_CLS}>{t('work:task.titleLabel')}</label>
              <input autoFocus={!isMobile} value={taskTitle} onChange={e => setTaskTitle(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') void createTask(); }}
                className={ROW_INPUT_CLS} />
              <label className={ROW_LABEL_CLS}>{t('work:task.descriptionField')}</label>
              <textarea value={taskDesc} onChange={e => setTaskDesc(e.target.value)} rows={2}
                className={`${ROW_INPUT_CLS} resize-none`} />
              <label className={ROW_LABEL_CLS}>{t('work:task.priorityField')}</label>
              <PriorityChips value={taskPriority} onChange={setTaskPriority} />
              <label className={ROW_LABEL_CLS}>{t('work:task.projectLabel')}</label>
              <div className="flex items-center gap-2 min-w-0">
                <SearchableSelect className="flex-1"
                  options={[{ value: '', label: t('work:task.noProject') }, ...projects.map(p => ({ value: p.id, label: p.name }))]}
                  value={taskProjectId}
                  onChange={v => { setTaskProjectId(v); setTaskRequirementId(''); }}
                  placeholder={t('work:task.noProject')}
                  noMatchesText={t('work:task.noMatches')}
                />
                <button type="button" onClick={() => setInlineProjectFor('task')} className={ROW_ADD_BTN_CLS}>{t('work:task.newProjectInline')}</button>
              </div>
              <label className={ROW_LABEL_CLS}>{t('work:task.requirementLabel')}</label>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <SearchableSelect className="flex-1"
                    options={[
                      { value: '', label: t('work:task.selectRequirement') },
                      ...allRequirements
                        .filter(r => r.status === 'in_progress' && (!taskProjectId || r.projectId === taskProjectId))
                        .map(r => ({ value: r.id, label: r.title })),
                    ]}
                    value={taskRequirementId}
                    onChange={setTaskRequirementId}
                    placeholder={t('work:task.selectRequirement')}
                    noMatchesText={t('work:task.noMatches')}
                  />
                  <button type="button" onClick={() => { setShowInlineReq(true); setTaskCreateError(''); }} className={ROW_ADD_BTN_CLS}>{t('work:task.newRequirementInline')}</button>
                </div>
                {showInlineReq && (
                  <div className="mt-2 space-y-1.5">
                    <div className="flex gap-2">
                      <input autoFocus value={inlineReqTitle} onChange={e => setInlineReqTitle(e.target.value)}
                        placeholder={t('work:task.newReqInlinePlaceholder')}
                        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void createInlineReq(); } }}
                        className="flex-1 px-3 py-2 bg-surface-elevated border border-border-default rounded-lg text-sm focus:border-brand-500 outline-none" />
                      <button type="button" onClick={() => void createInlineReq()} disabled={!inlineReqTitle.trim()}
                        className="px-3 py-2 text-sm bg-brand-600 hover:bg-brand-500 rounded-lg text-on-brand disabled:opacity-40">{t('common:create')}</button>
                    </div>
                    <p className="text-[11px] text-fg-tertiary">{taskProjectId ? t('work:task.newReqInlineHint') : t('work:task.newReqInlineNeedProject')}</p>
                  </div>
                )}
              </div>
              <label className={ROW_LABEL_CLS}>{t('work:task.assignToRequired')}<span className="text-red-500"> *</span></label>
              <SearchableSelect
                options={agents.map(a => ({ value: a.id, label: `${a.name} (${a.status})` }))}
                value={taskAssignTo}
                onChange={setTaskAssignTo}
                placeholder={t('work:task.selectAgent')}
                noMatchesText={t('work:task.noMatches')}
              />
              <label className={ROW_LABEL_CLS}>{t('work:task.reviewerRequired')}<span className="text-red-500"> *</span></label>
              <SearchableSelect
                options={[
                  ...users.map(u => ({ value: `human:${u.id}`, label: u.name })),
                  ...agents.filter(a => a.id !== taskAssignTo).map(a => ({ value: `agent:${a.id}`, label: `${a.name} (${a.status})` })),
                ]}
                value={taskReviewer}
                onChange={setTaskReviewer}
                placeholder={t('work:task.selectReviewer')}
                noMatchesText={t('work:task.noMatches')}
              />
              {taskType === 'scheduled' && (
                <div className="col-span-2"><TaskScheduleFields value={taskScheduleDraft} onChange={setTaskScheduleDraft} /></div>
              )}
              <label className={ROW_LABEL_CLS}>{t('work:task.blockedBy')}</label>
              <div className="min-w-0">
                <MultiSearchableSelect
                  options={Object.values(board).flat()
                    .filter(tk => tk.status !== 'completed' && tk.status !== 'cancelled')
                    .map(tk => ({ value: tk.id, label: tk.title }))}
                  selected={taskBlockedBy}
                  onAdd={id => setTaskBlockedBy([...taskBlockedBy, id])}
                  placeholder={t('work:task.selectDependency')}
                  noMatchesText={t('work:task.noMatches')}
                />
                {taskBlockedBy.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {taskBlockedBy.map(id => {
                      const dep = Object.values(board).flat().find(tk => tk.id === id);
                      return (
                        <span key={id} className="inline-flex items-center gap-1 text-[11px] px-2 py-1 bg-amber-500/10 text-amber-600 rounded-full">
                          {dep ? dep.title.slice(0, 30) : id.slice(-8)}
                          <button onClick={() => setTaskBlockedBy(taskBlockedBy.filter(x => x !== id))} className="ml-0.5 text-amber-600/60 hover:text-amber-600"><Icon name="x" size={10} className="inline-block align-[-0.125em]" /></button>
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
            {taskCreateError && <div className="px-3 py-2 bg-red-500/15 text-red-500 text-xs rounded-lg">{taskCreateError}</div>}
            <div className="flex justify-end gap-3 pt-1">
              <button onClick={() => { setShowCreateTask(false); setTaskCreateError(''); }} className="px-4 py-2 text-sm border border-border-default rounded-lg hover:bg-surface-elevated text-fg-secondary">{t('common:cancel')}</button>
              <button onClick={() => void createTask()} disabled={!taskTitle.trim() || !taskAssignTo || !taskReviewer || taskCreating} className="px-4 py-2 text-sm bg-brand-600 hover:bg-brand-500 rounded-lg text-on-brand disabled:opacity-50">{taskCreating ? t('common:creating') : t('common:create')}</button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {/* Portal 到 body + 顶层档位（z-[10050]，与 ConfirmModal 同档）：本弹窗也可
          从空详情弹窗（portal, z-50）内打开（empty-detail 的「+ 需求」按钮），
          页内手写 overlay 与 portal 同 z 竞争时恒败（DOM 序在 #root 内）。 */}
      {showCreateReq && createPortal(
        <div className="fixed inset-0 z-[10050] flex items-center justify-center bg-black/60 p-3" onClick={() => { setShowCreateReq(false); setReqTitle(''); setReqDesc(''); setReqCriteria(''); setReqCriteriaTouched(false); setReqCreateError(''); }}>
          <div className={`bg-surface-secondary border border-border-default rounded-xl p-6 space-y-4 max-h-[90dvh] overflow-y-auto ${isMobile ? 'w-full' : 'w-[28rem]'}`} onClick={e => e.stopPropagation()}>
            <div>
              <h3 className="text-base font-semibold text-fg-primary">{t('work:task.newRequirementModalTitle')}</h3>
              <p className="text-xs text-fg-tertiary mt-1">{t('work:task.newRequirementModalHint')}</p>
            </div>
            <div className={ROW_GRID_CLS}>
              <label className={ROW_LABEL_CLS}>{t('work:task.projectLabel')}<span className="text-red-500"> *</span></label>
              <div className="flex items-center gap-2 min-w-0">
                <SearchableSelect className="flex-1"
                  options={projects.map(p => ({ value: p.id, label: p.name }))}
                  value={reqProjectId}
                  onChange={setReqProjectId}
                  placeholder={t('work:task.selectProject')}
                  noMatchesText={t('work:task.noMatches')}
                />
                <button type="button" onClick={() => setInlineProjectFor('req')} className={ROW_ADD_BTN_CLS}>{t('work:task.newProjectInline')}</button>
              </div>
              <label className={ROW_LABEL_CLS}>{t('work:task.titleField')}<span className="text-red-500"> *</span></label>
              <input value={reqTitle} onChange={e => { setReqTitle(e.target.value); if (!reqCriteriaTouched && !reqDesc.trim()) setReqCriteria(e.target.value); }} placeholder={t('work:task.reqTitleExample')}
                className={ROW_INPUT_CLS} autoFocus={!isMobile}
                onKeyDown={e => { if (e.key === 'Enter' && reqTitle.trim()) void handleCreateReq(); }} />
              <label className={ROW_LABEL_CLS}>{t('work:task.descriptionField')}<span className="text-red-500"> *</span></label>
              <textarea value={reqDesc} onChange={e => { setReqDesc(e.target.value); if (!reqCriteriaTouched) setReqCriteria(e.target.value); }} placeholder={t('work:task.reqDescPlaceholder')}
                rows={3} className={`${ROW_INPUT_CLS} resize-none`} />
              {/* D2: the backend's single creation point requires completion criteria — "Done" is the
                  acceptor's judgment over criteria. The field pre-fills from description/title (Owner
                  12-26: seed + editable, not forced hand-typing); user edits win until the form resets. */}
              <label className={ROW_LABEL_CLS}>{t('work:task.criteriaField')}<span className="text-red-500"> *</span></label>
              <textarea value={reqCriteria} onChange={e => { setReqCriteria(e.target.value); setReqCriteriaTouched(true); }} placeholder={t('work:task.reqCriteriaExample')}
                rows={2} className={`${ROW_INPUT_CLS} resize-none`} />
              <label className={ROW_LABEL_CLS}>{t('work:task.priorityField')}</label>
              <PriorityChips value={reqPriority} onChange={setReqPriority} />
            </div>
            {reqCreateError && <div className="px-3 py-2 bg-red-500/15 text-red-500 text-xs rounded-lg">{reqCreateError}</div>}
            <div className="flex justify-end gap-3 pt-1">
              <button onClick={() => { setShowCreateReq(false); setReqTitle(''); setReqDesc(''); setReqCriteria(''); setReqCriteriaTouched(false); setReqCreateError(''); }} className="px-4 py-2 text-sm border border-border-default rounded-lg hover:bg-surface-elevated text-fg-secondary">{t('common:cancel')}</button>
              <button onClick={() => void handleCreateReq()} disabled={!reqTitle.trim() || !reqDesc.trim() || !reqCriteria.trim() || !reqProjectId || reqCreating} className="px-4 py-2 text-sm bg-brand-600 hover:bg-brand-500 rounded-lg text-on-brand disabled:opacity-40 disabled:cursor-not-allowed">{reqCreating ? t('common:creating') : t('common:create')}</button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {/* ── Reject Requirement Modal ── */}
      {/* Portal 到 body + 顶层档位（z-[10050]，与 ConfirmModal 同档）：本弹窗从
          RequirementDetailPanel（portal, z-50）内打开，页内手写 overlay 与 portal
          同 z 竞争时恒败（DOM 序在 #root 内）。Owner 2026-12-26 复现。 */}
      {rejectReqId && createPortal(
        <div className="fixed inset-0 z-[10050] flex items-center justify-center bg-black/60 p-3" onClick={() => { setRejectReqId(null); setRejectReqError(''); }}>
          <div className={`bg-surface-secondary border border-border-default rounded-xl p-6 space-y-4 ${isMobile ? 'w-full' : 'w-96'}`} onClick={e => e.stopPropagation()}>
            <h3 className="text-base font-semibold text-fg-primary">{t('work:task.rejectRequirementTitle')}</h3>
            <div>
              <label className="block text-sm text-fg-secondary mb-1.5">{t('work:task.rejectReasonLabel')}</label>
              <textarea value={rejectReason} onChange={e => setRejectReason(e.target.value)} placeholder={t('work:task.rejectReasonPlaceholder')}
                rows={3} className="w-full px-3 py-2 bg-surface-elevated border border-border-default rounded-lg text-sm text-fg-primary focus:border-red-500 outline-none resize-none" autoFocus={!isMobile} />
            </div>
            {rejectReqError && <div className="px-3 py-2 bg-red-500/15 text-red-500 text-xs rounded-lg">{rejectReqError}</div>}
            <div className="flex justify-end gap-3">
              <button onClick={() => { setRejectReqId(null); setRejectReqError(''); }} className="px-4 py-2 text-sm border border-border-default rounded-lg hover:bg-surface-elevated text-fg-secondary">{t('common:cancel')}</button>
              <button onClick={() => void handleRejectReq()} className="px-4 py-2 text-sm bg-red-600 hover:bg-red-500 rounded-lg text-white">{t('work:task.reject')}</button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {/* ── Mobile Filter Bottom Sheet ── */}
      {showFilterSheet && (
        <div className="fixed inset-0 z-[60] flex flex-col justify-end" onClick={() => setShowFilterSheet(false)}>
          <div className="absolute inset-0 bg-black/50" />
          <div className="relative bg-surface-secondary rounded-t-2xl border-t border-border-default max-h-[70vh] overflow-y-auto pb-16" onClick={e => e.stopPropagation()}>
            <div className="sticky top-0 bg-surface-secondary z-10 px-4 pt-3 pb-2 flex items-center justify-between border-b border-border-default/60">
              <h3 className="text-sm font-semibold text-fg-primary">{t('work:task.filtersSheetTitle')}</h3>
              <div className="flex items-center gap-2">
                {(agentFilter.size > 0 || myTasksOnly) && (
                  <button onClick={() => { setAgentFilter(new Set()); setMyTasksOnly(false); }}
                    className="text-[11px] text-brand-500 font-medium">{t('work:task.clearAll')}</button>
                )}
                <button onClick={() => setShowFilterSheet(false)}
                  className="w-7 h-7 flex items-center justify-center rounded-full bg-surface-elevated text-fg-tertiary">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
                </button>
              </div>
            </div>
            {projects.length > 0 && (
              <div className="px-4 py-3">
                <div className="text-[11px] text-fg-tertiary font-medium uppercase tracking-wider mb-2">{t('work:task.projectsFilterGroup')}</div>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => { selectAllProjects(); setShowFilterSheet(false); }}
                    className={`flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] rounded-lg transition-all ${
                      viewMode === 'all' && !selectedProjectId ? 'bg-brand-500/15 text-brand-600 ring-1 ring-brand-500/30' : 'bg-surface-elevated text-fg-secondary'
                    }`}
                  >
                    {t('work:task.all')}
                    {totalTaskCount > 0 && <span className="text-[9px] text-fg-tertiary">{totalTaskCount}</span>}
                  </button>
                  {sidebarProjects.map(p => {
                    const selected = selectedProjectId === p.id;
                    const count = allTaskCounts[p.id] ?? 0;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => { selectProject(p.id); setShowFilterSheet(false); }}
                        className={`flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] rounded-lg transition-all ${
                          selected ? 'bg-brand-500/15 text-brand-600 ring-1 ring-brand-500/30' : 'bg-surface-elevated text-fg-secondary'
                        }`}
                      >
                        <span className={`w-4 h-4 rounded-sm flex items-center justify-center text-[9px] font-bold shrink-0 ${selected ? 'bg-brand-600 text-on-brand' : 'bg-surface-overlay text-fg-tertiary'}`}>{p.name[0]?.toUpperCase()}</span>
                        {p.name}
                        {count > 0 && <span className="text-[9px] text-fg-tertiary">{count}</span>}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {authUser?.id && (
              <div className="px-4 py-3 border-t border-border-default/40">
                <button
                  type="button"
                  onClick={() => setMyTasksOnly(v => !v)}
                  className={`w-full text-left px-2.5 py-1.5 rounded-lg text-[11px] transition-all ${
                    myTasksOnly ? 'bg-green-600/20 text-green-500 ring-1 ring-green-500/40' : 'bg-surface-elevated text-fg-secondary'
                  }`}
                >
                  {t('work:task.myTasks')}
                </button>
              </div>
            )}
            {teamFilterItems.length > 0 && (
              <div className="px-4 py-3 border-t border-border-default/40">
                <div className="text-[11px] text-fg-tertiary font-medium uppercase tracking-wider mb-2">{t('work:task.agentsFilterGroup')}</div>
                <div className="flex flex-wrap gap-1.5">
                  {teamFilterItems.map(item => {
                    if (item.kind === 'team') {
                      const selected = item.agentIds.every(id => agentFilter.has(id));
                      const partial = !selected && item.agentIds.some(id => agentFilter.has(id));
                      return (
                        <button key={`team-${item.id}`} onClick={() => {
                          setAgentFilter(prev => {
                            const next = new Set(prev);
                            if (selected) { for (const id of item.agentIds) next.delete(id); }
                            else { for (const id of item.agentIds) next.add(id); }
                            return next;
                          });
                        }}
                          className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] transition-all ${
                            selected ? 'bg-brand-600/20 text-brand-500 ring-1 ring-brand-500/40'
                            : partial ? 'bg-brand-600/10 text-brand-400 ring-1 ring-brand-500/20'
                            : 'bg-surface-elevated text-fg-secondary'
                          }`}>
                          <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2"><path strokeLinecap="round" strokeLinejoin="round" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
                          {item.name}
                          <span className="text-[9px] text-fg-muted">{item.agentIds.length}</span>
                        </button>
                      );
                    }
                    const a = item.agent;
                    const selected = agentFilter.has(a.id);
                    return (
                      <button key={a.id} onClick={() => toggleAgentFilter(a.id)}
                        className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] transition-all ${
                          selected ? 'bg-brand-600/20 text-brand-500 ring-1 ring-brand-500/40' : 'bg-surface-elevated text-fg-secondary'
                        }`}>
                        <span className={`w-4 h-4 rounded-full flex items-center justify-center text-[9px] font-bold shrink-0 ${selected ? 'bg-brand-600 text-on-brand' : 'bg-surface-overlay text-fg-tertiary'}`}>{a.name[0]?.toUpperCase()}</span>
                        {a.name}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            <div className="h-[env(safe-area-inset-bottom,0px)]" />
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Requirement Comment Thread ─────────────────────────────────────────────────

function RequirementCommentThread({ requirementId, createdBy, agents, users, authUser }: {
  requirementId: string;
  createdBy?: string;
  agents: AgentInfo[];
  users?: HumanUserInfo[];
  authUser?: { id: string; name: string };
}) {
  const { t } = useTranslation(['work', 'common']);
  const [comments, setComments] = useState<RequirementComment[]>([]);
  const [thinkingAgents, setThinkingAgents] = useState<Array<{ id: string; name: string; avatarUrl?: string }>>([]);
  const thinkingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [agentActivities, setAgentActivities] = useState<Map<string, ExecutionStreamEntryUI[]>>(new Map());

  useEffect(() => {
    setThinkingAgents([]);
    setAgentActivities(new Map());
    if (thinkingTimeoutRef.current) { clearTimeout(thinkingTimeoutRef.current); thinkingTimeoutRef.current = null; }
    const key = `/requirements/${requirementId}/comments`;
    const hit = swrRead<{ comments: RequirementComment[] }>(key);
    if (hit) setComments(hit.data.comments);
    if (!hit?.fresh) {
      api.requirements.getComments(requirementId).then(r => { swrWrite(key, r); setComments(r.comments); }).catch(() => {});
    }
  }, [requirementId]);

  useEffect(() => {
    const unsub = wsClient.on('requirement:comment', (msg: { payload?: { requirementId?: string; comment?: RequirementComment } }) => {
      if (msg.payload?.requirementId === requirementId && msg.payload.comment) {
        const c = msg.payload.comment;
        setComments(prev => {
          if (prev.some(x => x.id === c.id)) return prev;
          return [...prev, c];
        });
        if (c.authorType === 'agent' || c.authorId?.startsWith('agt_')) {
          setThinkingAgents(prev => {
            const next = prev.filter(a => a.id !== c.authorId);
            if (next.length === 0 && thinkingTimeoutRef.current) {
              clearTimeout(thinkingTimeoutRef.current);
              thinkingTimeoutRef.current = null;
            }
            return next;
          });
          setAgentActivities(prev => {
            const next = new Map(prev);
            next.delete(c.authorId);
            return next;
          });
        }
      }
    });
    return unsub;
  }, [requirementId]);

  useEffect(() => {
    if (thinkingAgents.length === 0) return;
    const thinkingIds = new Set(thinkingAgents.map(a => a.id));
    const unsub = wsClient.on('agent:activity_log', (event: { payload?: Record<string, unknown> }) => {
      const p = event.payload as Record<string, unknown> | undefined;
      if (!p) return;
      const agentId = p['agentId'] as string;
      if (!thinkingIds.has(agentId)) return;
      // Keep the FULL live stream (text, thinking, tool args/results, errors),
      // not just tool names, so the compact card can expand into the same rich
      // timeline used in Team Chat and the historical "view log" view.
      const entry = wsPayloadToStreamEntry(p);
      if (entry) {
        setAgentActivities(prev => appendLiveEntry(prev, agentId, entry));
      }
    });
    return unsub;
  }, [thinkingAgents]);

  const [replyTo, setReplyTo] = useState<{ id: string; authorName: string; content: string } | null>(null);

  const handleSubmit = async (content: string, mentions: string[], images: PendingImage[], replyToId?: string) => {
    let attachments: Array<{ type: string; url: string; name: string }> | undefined;
    if (images.length > 0) {
      const uploaded = await api.uploads.upload(images.map(img => ({ dataUrl: img.dataUrl, name: img.name })), 'comments');
      attachments = uploaded.files.map(f => ({ type: 'image', url: f.url, name: f.name }));
    }
    const result = await api.requirements.addComment(
      requirementId,
      content,
      authUser?.name,
      attachments,
      authUser?.id,
      mentions.length > 0 ? mentions : undefined,
      replyToId,
    );
    // Server truth only — see agentsFromIds().
    const notified = agentsFromIds(result.notifiedAgentIds, agents);
    if (notified.length > 0) {
      if (thinkingTimeoutRef.current) clearTimeout(thinkingTimeoutRef.current);
      setThinkingAgents(notified);
      thinkingTimeoutRef.current = setTimeout(() => setThinkingAgents([]), 120_000);
    }
  };

  const handleReply = useCallback((c: TaskComment | RequirementComment) => {
    setReplyTo({ id: c.id, authorName: c.authorName, content: c.content.slice(0, 100) });
  }, []);

  return (
    <div>
      <label className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider mb-2 block">
        {comments.length > 0 ? t('work:task.commentsWithCount', { count: comments.length }) : t('work:task.comments')}
      </label>
      <div className="space-y-0.5 mb-3">
        {comments.length === 0 && (
          <p className="text-xs text-fg-tertiary text-center py-4">{t('work:task.noCommentsYet')}</p>
        )}
        {comments.map(c => (
          <CommentBubble key={c.id} comment={c} agents={agents} onReply={handleReply} />
        ))}
        {thinkingAgents.length > 0 && (
          <div className="flex flex-col gap-1.5 pt-1">
            {thinkingAgents.map(a => {
              const activities = agentActivities.get(a.id) ?? [];
              return (
                <div
                  key={a.id}
                  className="px-2 py-1.5 rounded-lg cursor-pointer hover:bg-surface-elevated/60 transition-colors"
                  onClick={() => navBus.navigate(PAGE.TEAM, { agentId: a.id, profileTab: 'mind' })}
                >
                  <div className="flex items-center gap-2">
                    <div className="relative shrink-0">
                      <Avatar name={a.name} avatarUrl={a.avatarUrl} size={22} bgClass="bg-brand-500/15 text-brand-600" />
                      <span className="absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full bg-blue-500 animate-pulse ring-2 ring-surface-primary" />
                    </div>
                    <span className="text-xs font-medium text-fg-secondary">{a.name}</span>
                    {activities.length === 0 && (
                      <span className="flex items-center gap-0.5">
                        <span className="w-1 h-1 rounded-full bg-blue-400 animate-bounce" />
                        <span className="w-1 h-1 rounded-full bg-blue-400 animate-bounce" style={{ animationDelay: '0.15s' }} />
                        <span className="w-1 h-1 rounded-full bg-blue-400 animate-bounce" style={{ animationDelay: '0.3s' }} />
                      </span>
                    )}
                    <span className="text-[10px] text-fg-tertiary">{t('work:task.agentProcessing')}</span>
                    <span className="ml-auto text-[10px] text-fg-tertiary"><Icon name="arrow-right" size={10} className="inline-block align-[-0.125em]" /></span>
                  </div>
                  {activities.length > 0 && (
                    <div className="ml-8 mt-1">
                      <LiveExecutionStream entries={activities} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
      <CommentInput agents={agents} humans={users} onSubmit={handleSubmit} replyTo={replyTo} onCancelReply={() => setReplyTo(null)} />
    </div>
  );
}

// ─── Requirement Detail Modal ────────────────────────────────────────────────────

export function RequirementDetailPanel({
  req, agents, projects, allTasks, users, onClose, onApprove, onReject, onCancel, onStatusChange, onRefresh, authUser, scrollToComments, onScrollToCommentsDone, onTaskClick, onCreateTask, onProjectClick, previewMode,
}: {
  req: RequirementInfo;
  agents: AgentInfo[];
  projects: ProjectInfo[];
  allTasks: TaskInfo[];
  users: HumanUserInfo[];
  onClose: () => void;
  onApprove: (id: string) => void | Promise<void>;
  onReject: (id: string) => void | Promise<void>;
  onCancel: (id: string) => void | Promise<void>;
  onStatusChange?: (id: string, status: string) => void | Promise<void>;
  onRefresh?: () => void;
  authUser?: { id: string; name: string };
  scrollToComments?: boolean;
  onScrollToCommentsDone?: () => void;
  onTaskClick?: (task: TaskInfo) => void;
  onCreateTask?: (reqId: string, projectId?: string) => void;
  onProjectClick?: (projectId: string) => void;
  previewMode?: boolean;
}) {
  const { t } = useTranslation(['work', 'common']);
  const reqBadges = useMemo(() => buildReqStatusBadges(t), [t]);
  const subBadges = useMemo(() => buildSubStatusBadges(t), [t]);
  const isMobile = useIsMobile();
  const [editingDesc, setEditingDesc] = useState(false);
  const [descDraft, setDescDraft] = useState(req.description);
  const [savingDesc, setSavingDesc] = useState(false);
  /**
   * Milestones of this requirement's project — loaded by the panel itself.
   *
   * Self-contained because the panel mounts in two layouts (single + dual detail) and the list
   * is tiny; the WRITE still goes through `api.requirements.update`, so the server stays the
   * single writer of `milestone_id`.
   */
  const [reqMilestones, setReqMilestones] = useState<MilestoneInfo[]>([]);
  useEffect(() => {
    const projectId = req.projectId;
    if (!projectId) { setReqMilestones([]); return; }
    let cancelled = false;
    const key = `/milestones?projectId=${projectId}`;
    const hit = swrRead<{ milestones: MilestoneInfo[] }>(key);
    if (hit) setReqMilestones(hit.data.milestones ?? []);
    if (!hit?.fresh) {
      void api.milestones.list({ projectId })
        .then(r => { swrWrite(key, r); if (!cancelled) setReqMilestones(r.milestones ?? []); })
        .catch(() => { if (!cancelled) setReqMilestones([]); });
    }
    return () => { cancelled = true; };
  }, [req.projectId]);
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  /** 状态下拉改成"按钮 + 合法流转菜单"（原生 select 看不出后果，也会展示一堆禁用项） */
  const [statusMenuOpen, setStatusMenuOpen] = useState(false);
  useEffect(() => {
    if (!statusMenuOpen) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setStatusMenuOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [statusMenuOpen]);
  const [showWorkflowModal, setShowWorkflowModal] = useState(false);
  /**
   * ONE pending flag for every status-changing action on this panel.
   *
   * Before this, approve / reject / cancel / status-change had no pending state at
   * all: the click fired a request, the button stayed enabled and unchanged until the
   * async list refresh landed, so a second click fired a second POST and the panel
   * looked dead. The handler may return a promise (`void | Promise<void>`) — callers
   * in both layouts pass the real one, so the flag clears when the request settles,
   * not on the next tick.
   */
  const [pendingAction, setPendingAction] = useState<null | 'approve' | 'reject' | 'cancel' | 'status'>(null);
  const runAction = async (
    kind: 'approve' | 'reject' | 'cancel' | 'status',
    fn: () => void | Promise<void>,
  ) => {
    if (pendingAction) return;
    setPendingAction(kind);
    try { await fn(); } finally { setPendingAction(null); }
  };
  /**
   * Who this review is actually waiting on. The acceptor is whoever approved the
   * requirement; before this the panel showed a green "approve" button and nothing
   * that said whose turn it was.
   */
  const acceptorName = useMemo(() => {
    const id = req.approvedBy ?? req.createdBy;
    return users.find(u => u.id === id)?.name;
  }, [req.approvedBy, req.createdBy, users]);

  // ── 批量批准（需求级一次决策） ───────────────────────────────────────────
  // 批准即开始执行（标准任务没有"已批准但未启动"的状态），所以弹窗必须把
  // "将同时启动 N 个任务"讲清楚；预检数字来自后端 dryRun，不是前端估算。
  const [bulkApprove, setBulkApprove] = useState<null | {
    phase: 'preview' | 'result';
    approved: Array<{ id: string; title: string }>;
    skipped: Array<{ id: string; title: string; reason: string }>;
    failed: Array<{ id: string; title: string; error: string }>;
  }>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const pendingTaskCount = useMemo(
    () => allTasks.filter((task) => task.requirementId === req.id && task.status === 'pending').length,
    [allTasks, req.id],
  );

  const openBulkPreview = async () => {
    setBulkError(null);
    setBulkBusy(true);
    try {
      const result = await api.requirements.approveTasksBulk(req.id, { dryRun: true });
      setBulkApprove({ phase: 'preview', ...result });
    } catch (err) {
      setBulkError(err instanceof Error ? err.message : String(err));
    } finally {
      setBulkBusy(false);
    }
  };

  const confirmBulkApprove = async () => {
    setBulkError(null);
    setBulkBusy(true);
    try {
      const result = await api.requirements.approveTasksBulk(req.id, { runNow: true });
      setBulkApprove({ phase: 'result', ...result });
      onRefresh?.();
    } catch (err) {
      setBulkError(err instanceof Error ? err.message : String(err));
    } finally {
      setBulkBusy(false);
    }
  };
  const [sendToChatOpen, setSendToChatOpen] = useState(false);
  const reqScrollRef = useRef<HTMLDivElement>(null);
  const [scrollState, setScrollState] = useState<'top' | 'bottom' | 'middle' | 'none'>('none');
  const descRef = useRef<HTMLDivElement>(null);
  const descTextareaRef = useRef<HTMLTextAreaElement>(null);
  const descHeightRef = useRef(80);
  useEffect(() => {
    const el = reqScrollRef.current;
    if (!el) return;
    const update = () => {
      const { scrollTop, scrollHeight, clientHeight } = el;
      const scrollable = scrollHeight > clientHeight + 50;
      if (!scrollable) { setScrollState('none'); return; }
      const atTop = scrollTop < 30;
      const atBottom = scrollTop + clientHeight >= scrollHeight - 30;
      setScrollState(atTop ? 'top' : atBottom ? 'bottom' : 'middle');
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => { el.removeEventListener('scroll', update); ro.disconnect(); };
  }, []);
  useEffect(() => {
    if (editingDesc && descTextareaRef.current) {
      const el = descTextareaRef.current;
      el.style.height = 'auto';
      el.style.height = Math.max(el.scrollHeight, descHeightRef.current) + 'px';
      el.focus();
    }
  }, [editingDesc]);

  useEffect(() => {
    if (!scrollToComments) return;
    const timer = setTimeout(() => {
      const el = reqScrollRef.current;
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      onScrollToCommentsDone?.();
    }, 300);
    return () => clearTimeout(timer);
  }, [scrollToComments, onScrollToCommentsDone]);
  const badge = blockedChipFor(t, req) ?? reqBadges[req.status] ?? { label: req.status, cls: 'bg-gray-500/15 text-fg-secondary' };
  const isAgent = req.source === 'agent';
  const needsReview = isAgent && req.status === 'pending';
  const canCancel = req.status === 'pending' || req.status === 'in_progress';
  const isTerminal = TERMINAL_REQUIREMENT_STATUSES.has(req.status);
  const reqProject = req.projectId ? projects.find(p => p.id === req.projectId) : null;
  const creatorName = resolveActorName(req.createdBy, agents, users) ?? req.createdBy.slice(0, 12);
  const linkedTasks = allTasks.filter(t => req.taskIds.includes(t.id));
  const reqTeamId = reqProject?.teamIds?.[0] ?? null;
  const linkedTaskMap = useMemo(() => new Map(linkedTasks.map(t => [t.id, t])), [linkedTasks]);
  const canSaveAsWorkflow = linkedTasks.length >= 2;

  useEffect(() => { setDescDraft(req.description); setEditingDesc(false); }, [req.id, req.description]);

  // Inline-edit state for the title / project / priority / tags config rows.
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(req.title);
  const [editingTags, setEditingTags] = useState(false);
  const [tagsDraft, setTagsDraft] = useState((req.tags ?? []).join(', '));
  const titleInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => { setTitleDraft(req.title); setEditingTitle(false); }, [req.id, req.title]);
  useEffect(() => { setTagsDraft((req.tags ?? []).join(', ')); setEditingTags(false); }, [req.id, req.tags]);
  useEffect(() => { if (editingTitle) titleInputRef.current?.focus(); }, [editingTitle]);

  const updateReq = async (patch: { title?: string; description?: string; priority?: string; tags?: string[]; projectId?: string | null; milestoneId?: string | null }) => {
    try { await api.requirements.update(req.id, patch); onRefresh?.(); }
    catch { /* keep the current value on failure */ }
  };

  return (
    <div className={`flex flex-col w-full overflow-hidden bg-surface-primary shadow-xl shadow-black/8 ring-1 ring-border-default/20 ${isMobile ? 'h-dvh' : 'h-full'}`}>
      {/* Header */}
      <div className="flex items-start justify-between gap-4 p-5 pb-0 border-b border-border-default">
        <div className="flex items-center gap-2 flex-1 min-w-0">
          {isMobile && (
            <button onClick={() => history.back()} className="touch-hot text-fg-secondary hover:text-fg-primary transition-colors p-1 -ml-1 shrink-0">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
            </button>
          )}
          <h2 className="flex-1 min-w-0 pb-4 text-lg font-semibold text-fg-primary leading-snug">
            {editingTitle ? (
              <input
                ref={titleInputRef}
                value={titleDraft}
                onChange={e => setTitleDraft(e.target.value)}
                onBlur={() => {
                  const next = titleDraft.trim();
                  if (next && next !== req.title) void updateReq({ title: next });
                  setEditingTitle(false);
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                  if (e.key === 'Escape') { setTitleDraft(req.title); setEditingTitle(false); }
                }}
                className="w-full bg-transparent border-b border-brand-500/40 text-lg font-semibold text-fg-primary focus:border-brand-500 outline-none"
              />
            ) : (
              <span
                className={`align-middle rounded px-0.5 -mx-0.5 transition-colors ${!isTerminal ? 'cursor-text hover:bg-surface-elevated/60' : ''}`}
                onClick={!isTerminal ? () => setEditingTitle(true) : undefined}
                role={!isTerminal ? 'button' : undefined}
                tabIndex={!isTerminal ? 0 : undefined}
                onKeyDown={!isTerminal ? e => e.key === 'Enter' && setEditingTitle(true) : undefined}
                title={!isTerminal ? t('work:task.clickToEdit', { defaultValue: '点击编辑' }) : undefined}
              >
                {req.title}
              </span>
            )}
            {' '}
            <span className="text-[10px] font-bold text-brand-500 bg-brand-500/15 px-2 py-0.5 rounded align-middle">{t('work:task.requirementShort')}</span>
            {' '}
            <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium align-middle ${badge.cls}`}>{badge.label}</span>
            {' '}
            {req.priority === 'high' || req.priority === 'urgent' ? (
              <span className={`text-[10px] font-medium align-middle ${req.priority === 'urgent' ? 'text-red-500' : 'text-amber-600'}`}>{t('common:priority.' + req.priority, { defaultValue: req.priority })}</span>
            ) : (
              <span className="text-[10px] text-fg-tertiary align-middle">{t('common:priority.' + req.priority, { defaultValue: req.priority })}</span>
            )}
          </h2>
        </div>
        <div className="flex items-center gap-2 shrink-0 mb-4">
          <SendToChatButton
            onClick={() => setSendToChatOpen(true)}
            label={t('work:task.sendToChat', { defaultValue: '发送到对话' })}
          />
          <button onClick={onClose} className="text-fg-tertiary hover:text-fg-secondary text-xl leading-none shrink-0">&times;</button>
        </div>
      </div>

      {sendToChatOpen && (
        <SendToChatModal
          kind="requirement"
          entity={req}
          agents={agents}
          users={users}
          projects={projects}
          onClose={() => setSendToChatOpen(false)}
        />
      )}
      {/* Body */}
      <div className="flex-1 min-h-0 relative">
      <div ref={reqScrollRef} className="h-full overflow-y-auto p-5 space-y-4">
          <div>
            <label className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider mb-1 block">{t('work:task.requirementDetailDescription')}</label>
            {editingDesc ? (
              <textarea
                ref={descTextareaRef}
                value={descDraft}
                onChange={e => {
                  setDescDraft(e.target.value);
                  const el = e.target;
                  el.style.height = 'auto';
                  el.style.height = el.scrollHeight + 'px';
                }}
                onBlur={async () => {
                  if (descDraft !== req.description) {
                    setSavingDesc(true);
                    try {
                      await api.requirements.update(req.id, { description: descDraft });
                      onRefresh?.();
                    } catch { /* keep editing */ }
                    finally { setSavingDesc(false); }
                  }
                  setEditingDesc(false);
                }}
                onKeyDown={e => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setDescDraft(req.description);
                    setEditingDesc(false);
                  }
                }}
                className="w-full bg-transparent border border-brand-500/30 rounded-lg text-sm text-fg-primary focus:border-brand-500 outline-none resize-none -mx-2 px-2 -my-1 py-1"
                placeholder={t('work:task.requirementDetailDescription')}
              />
            ) : (
              <div
                ref={descRef}
                className={`group relative rounded-lg -mx-2 px-2 -my-1 py-1 transition-colors ${!isTerminal ? 'cursor-pointer hover:bg-surface-elevated/50' : ''}`}
                onClick={!isTerminal ? (e: React.MouseEvent) => { if ((e.target as HTMLElement).closest('a, button, [data-entity-link]')) return; descHeightRef.current = Math.max(descRef.current?.offsetHeight ?? 80, 60); setDescDraft(req.description); setEditingDesc(true); } : undefined}
                role={!isTerminal ? 'button' : undefined}
                tabIndex={!isTerminal ? 0 : undefined}
                onKeyDown={!isTerminal ? e => e.key === 'Enter' && (setDescDraft(req.description), setEditingDesc(true)) : undefined}
              >
                {req.description ? (
                  <MarkdownMessage content={req.description} className="text-sm text-fg-secondary leading-relaxed" />
                ) : (
                  <p className="text-sm text-fg-tertiary italic">{t('work:task.requirementNoDescription')}</p>
                )}
              </div>
            )}
          </div>

          {/* Config — editable fields, two pairs per row on wide panels */}
          <div className="border-t border-border-default/60 pt-4">
            <div className={ROW_GRID_2COL_CLS}>
              <label className={ROW_LABEL_CLS}>{t('work:milestone.fieldLabel')}</label>
              <SearchableSelect
                size="sm"
                disabled={isTerminal || !req.projectId}
                options={[{ value: '', label: t('work:milestone.fieldNone') }, ...reqMilestones.map(m => ({ value: m.id, label: m.name }))]}
                value={req.milestoneId ?? ''}
                onChange={v => { void updateReq({ milestoneId: v || null }); }}
              />
              <label className={ROW_LABEL_CLS}>{t('work:task.projectLabel')}</label>
              <SearchableSelect
                size="sm"
                disabled={isTerminal}
                options={[{ value: '', label: t('work:task.noProject') }, ...projects.map(p => ({ value: p.id, label: p.name }))]}
                value={req.projectId ?? ''}
                onChange={v => void updateReq({ projectId: v || null })}
                placeholder={t('work:task.noProject')}
                noMatchesText={t('work:task.noMatches')}
              />

              <label className={ROW_LABEL_CLS}>{t('work:task.priority')}</label>
              <PriorityChips value={req.priority} onChange={v => void updateReq({ priority: v })} />

              <label className={ROW_LABEL_CLS}>{t('work:task.tagsLabel')}</label>
              {editingTags && !isTerminal ? (
                <input
                  autoFocus
                  value={tagsDraft}
                  onChange={e => setTagsDraft(e.target.value)}
                  onBlur={() => {
                    const tags = tagsDraft.split(',').map(s => s.trim()).filter(Boolean);
                    const cur = req.tags ?? [];
                    if (tags.join('\u0000') !== cur.join('\u0000')) void updateReq({ tags });
                    setEditingTags(false);
                  }}
                  onKeyDown={e => {
                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                    if (e.key === 'Escape') { setTagsDraft((req.tags ?? []).join(', ')); setEditingTags(false); }
                  }}
                  placeholder={t('work:task.tagsPlaceholder')}
                  className={`${ROW_INPUT_CLS} !py-1.5 !text-xs`}
                />
              ) : (
                <div
                  className={`flex flex-wrap items-center gap-1.5 rounded-lg -mx-2 px-2 py-1 transition-colors ${!isTerminal ? 'cursor-pointer hover:bg-surface-elevated/50' : ''}`}
                  onClick={!isTerminal ? () => setEditingTags(true) : undefined}
                  role={!isTerminal ? 'button' : undefined}
                  tabIndex={!isTerminal ? 0 : undefined}
                  onKeyDown={!isTerminal ? e => e.key === 'Enter' && setEditingTags(true) : undefined}
                >
                  {req.tags && req.tags.length > 0 ? req.tags.map(tag => (
                    <span key={tag} className="text-[10px] bg-surface-elevated text-fg-secondary px-2 py-0.5 rounded-full">#{tag}</span>
                  )) : <span className="text-xs text-fg-tertiary italic">{t('work:task.noTags')}</span>}
                </div>
              )}
            </div>

            {/* Read-only provenance */}
            <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-fg-tertiary">
              <span>{t('work:task.createdByLabel')}: <span className="text-fg-secondary">{creatorName}</span>{isAgent && <span className="text-brand-500 ml-1">{t('work:task.agentTag')}</span>}</span>
              <span>{new Date(req.createdAt).toLocaleString()}</span>
              {onProjectClick && reqProject && (
                <button onClick={() => onProjectClick(reqProject.id)} className="hover:text-fg-secondary transition-colors">
                  {t('work:task.projectLabel')}: {reqProject.name}
                </button>
              )}
              {req.approvedBy && (
                <span>{t('work:task.approvedBy')}: <span className="text-fg-secondary">{resolveActorName(req.approvedBy, agents, users) ?? req.approvedBy.slice(0, 12)}</span>{req.approvedAt && <span className="ml-1">{new Date(req.approvedAt).toLocaleDateString()}</span>}</span>
              )}
            </div>
          </div>

          {req.rejectedReason && (
            <div className="bg-red-500/10 border border-red-500/20 rounded-lg p-3">
              <span className="text-[10px] font-semibold text-red-500 uppercase tracking-wider block mb-1">{t('work:task.rejectionReason')}</span>
              <p className="text-sm text-red-500/80">{req.rejectedReason}</p>
            </div>
          )}

          {req.goalConfig?.loopEnabled && (
            <div className="bg-brand-500/8 border border-brand-500/20 rounded-lg p-3">
              <div className="flex items-center gap-2 mb-2">
                <span className="text-[10px] font-semibold text-brand-500 uppercase tracking-wider">{t('work:requirement.goal')}</span>
                <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${
                  req.goalConfig.currentIteration >= req.goalConfig.maxIterations
                    ? 'bg-amber-500/15 text-amber-600'
                    : 'bg-green-500/15 text-green-600'
                }`}>
                  {req.goalConfig.currentIteration >= req.goalConfig.maxIterations
                    ? t('work:requirement.goalMaxReached')
                    : t('work:requirement.goalActive')}
                </span>
              </div>
              <p className="text-xs text-fg-secondary mb-2">{req.goalConfig.completionCriteria}</p>
              <div className="flex items-center gap-4 text-[10px] text-fg-tertiary">
                <span>{t('work:requirement.goalIteration', { current: req.goalConfig.currentIteration, max: req.goalConfig.maxIterations })}</span>
                {req.goalConfig.lastCheckedAt && <span>{t('work:requirement.goalLastChecked', { time: new Date(req.goalConfig.lastCheckedAt).toLocaleString() })}</span>}
                {req.goalConfig.autoResume && <span className="text-brand-500">{t('work:requirement.goalAutoResume')}</span>}
              </div>
            </div>
          )}

          {Array.isArray(req.tags) && req.tags.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {req.tags.map(tag => <span key={tag} className="text-[10px] bg-surface-elevated text-fg-secondary px-2 py-0.5 rounded-full">#{tag}</span>)}
            </div>
          )}

          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider">{t('work:task.linkedTasks', { count: linkedTasks.length })}</label>
              <div className="flex items-center gap-2">
                {canSaveAsWorkflow && reqTeamId && (
                  <button onClick={() => setShowWorkflowModal(true)} className="text-[11px] text-brand-500 hover:text-brand-400 font-medium flex items-center gap-1">
                    <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
                    {t('work:task.saveAsWorkflow')}
                  </button>
                )}
                {!isTerminal && onCreateTask && (
                  <button onClick={() => onCreateTask(req.id, req.projectId)} className="text-[11px] text-amber-500 hover:text-amber-400 font-medium flex items-center gap-1">
                    <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" /></svg>
                    {t('work:requirement.createTask')}
                  </button>
                )}
              </div>
            </div>
            {linkedTasks.length > 0 ? (() => {
              const taskMap = new Map(linkedTasks.map(t => [t.id, t]));
              const hasDeps = linkedTasks.some(t => t.blockedBy?.some(id => taskMap.has(id)));
              if (!hasDeps) {
                return (
                  <div className="space-y-1.5">
                    {linkedTasks.map(lt => {
                      const sb = subBadges[lt.status];
                      return (
                        <div key={lt.id} onClick={() => onTaskClick?.(lt)} className={`flex items-center gap-2 bg-surface-elevated/60 rounded-lg px-3 py-2 ${onTaskClick ? 'cursor-pointer hover:bg-surface-elevated transition-colors' : ''}`}>
                          <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${STATUS_DOT[lt.status] ?? 'bg-gray-500'}`} />
                          <span className="text-xs text-fg-secondary flex-1 truncate" title={lt.title}>{lt.title}</span>
                          {sb && <span className={`text-[10px] px-1.5 py-0.5 rounded shrink-0 ${sb.cls}`}>{sb.label}</span>}
                        </div>
                      );
                    })}
                  </div>
                );
              }
              const childrenOf = new Map<string, string[]>();
              const hasParent = new Set<string>();
              for (const t of linkedTasks) {
                for (const dep of t.blockedBy ?? []) {
                  if (taskMap.has(dep)) {
                    hasParent.add(t.id);
                    const arr = childrenOf.get(dep) ?? [];
                    arr.push(t.id);
                    childrenOf.set(dep, arr);
                  }
                }
              }
              const roots = linkedTasks.filter(t => !hasParent.has(t.id));
              const renderNode = (task: TaskInfo, depth: number): React.ReactNode => {
                const sb = subBadges[task.status];
                const children = (childrenOf.get(task.id) ?? []).map(id => taskMap.get(id)!).filter(Boolean);
                return (
                  <div key={task.id}>
                    <div
                      onClick={() => onTaskClick?.(task)}
                      className={`flex items-center gap-2 bg-surface-elevated/60 rounded-lg px-3 py-2 ${onTaskClick ? 'cursor-pointer hover:bg-surface-elevated transition-colors' : ''}`}
                      style={depth > 0 ? { marginLeft: depth * 20 } : undefined}
                    >
                      {depth > 0 && <span className="text-fg-muted text-[10px] shrink-0">↳</span>}
                      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${STATUS_DOT[task.status] ?? 'bg-gray-500'}`} />
                      <span className="text-xs text-fg-secondary flex-1 truncate" title={task.title}>{task.title}</span>
                      {sb && <span className={`text-[10px] px-1.5 py-0.5 rounded shrink-0 ${sb.cls}`}>{sb.label}</span>}
                    </div>
                    {children.map(c => renderNode(c, depth + 1))}
                  </div>
                );
              };
              return <div className="space-y-1.5">{roots.map(r => renderNode(r, 0))}</div>;
            })() : (
              <div className="text-xs text-fg-tertiary italic py-2">{t('work:requirement.noLinkedTasks')}</div>
            )}
          </div>

          {/* Requirement Comments Thread */}
          {!previewMode && <RequirementCommentThread requirementId={req.id} createdBy={req.createdBy} agents={agents} users={users} authUser={authUser} />}

          {/* Status History */}
          {!previewMode && <StatusHistoryTimeline entityType="requirement" entityId={req.id} statusLabel={(s) => reqBadges[s]?.label ?? s} />}
        </div>
        {scrollState !== 'none' && scrollState !== 'top' && (
          <button
            onClick={() => reqScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}
            className="absolute bottom-20 right-4 md:bottom-14 md:right-3 z-10 w-12 h-12 md:w-8 md:h-8 rounded-full bg-brand-500 md:bg-brand-600/90 border border-brand-400/60 shadow-xl shadow-brand-500/30 md:shadow-lg md:shadow-brand-500/20 flex items-center justify-center text-on-brand hover:bg-brand-400 transition-colors backdrop-blur-sm"
            title={t('work:task.scrollToTop')}
          >
            <svg className="w-6 h-6 md:w-4 md:h-4" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M14.77 12.79a.75.75 0 01-1.06-.02L10 8.832l-3.71 3.938a.75.75 0 11-1.08-1.04l4.25-4.5a.75.75 0 011.08 0l4.25 4.5a.75.75 0 01-.02 1.06z" clipRule="evenodd" /></svg>
          </button>
        )}
        {scrollState !== 'none' && scrollState !== 'bottom' && (
          <button
            onClick={() => { const el = reqScrollRef.current; if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }); }}
            className="absolute bottom-6 right-4 md:bottom-4 md:right-3 z-10 w-12 h-12 md:w-8 md:h-8 rounded-full bg-brand-500 md:bg-brand-600/90 border border-brand-400/60 shadow-xl shadow-brand-500/30 md:shadow-lg md:shadow-brand-500/20 flex items-center justify-center text-on-brand hover:bg-brand-400 transition-colors backdrop-blur-sm"
            title={t('work:task.scrollToBottom')}
          >
            <svg className="w-6 h-6 md:w-4 md:h-4" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" /></svg>
          </button>
        )}
        </div>

        {/* Actions */}
        <div className="flex items-center gap-2 p-5 pt-3 border-t border-border-default">
          {pendingTaskCount > 0 && (
            <>
              <button
                onClick={() => void openBulkPreview()}
                disabled={bulkBusy}
                className="px-3 py-2 bg-brand-600 hover:bg-brand-500 text-on-brand text-sm rounded-lg font-medium transition-colors disabled:opacity-60"
              >
                {t('work:requirement.bulkApprove', '批量批准待批任务 ({{count}})', { count: pendingTaskCount })}
              </button>
              {bulkApprove && (
                <div
                  className="fixed inset-0 z-[10050] flex items-center justify-center bg-black/60 p-4"
                  onClick={() => { if (!bulkBusy) setBulkApprove(null); }}
                >
                  <div
                    className="w-full max-w-lg max-h-[80vh] flex flex-col rounded-2xl border border-border-default bg-surface-primary shadow-2xl overflow-hidden"
                    onClick={(e) => e.stopPropagation()}
                    role="dialog"
                    aria-modal="true"
                    aria-label={t('work:requirement.bulkApproveTitle', '批量批准待批任务')}
                  >
                    <div className="px-5 pt-4 pb-3 border-b border-border-default shrink-0">
                      <h3 className="text-sm font-semibold text-fg-primary">
                        {bulkApprove.phase === 'preview'
                          ? t('work:requirement.bulkApproveTitle', '批量批准待批任务')
                          : t('work:requirement.bulkApproveDone', '批量批准结果')}
                      </h3>
                      {bulkApprove.phase === 'preview' && (
                        <p className="mt-1 text-xs text-amber-600 dark:text-amber-400 leading-relaxed">
                          {t(
                            'work:requirement.bulkApproveWarning',
                            '批准后立即开始执行：将同时启动 {{count}} 个任务，各自占用对应 agent。',
                            { count: bulkApprove.approved.length },
                          )}
                        </p>
                      )}
                      {bulkApprove.phase === 'result' && (
                        <p className="mt-1 text-xs text-fg-secondary">
                          {t('work:requirement.bulkApproveSummary', '成功 {{ok}} · 跳过 {{skip}} · 失败 {{fail}}', {
                            ok: bulkApprove.approved.length,
                            skip: bulkApprove.skipped.length,
                            fail: bulkApprove.failed.length,
                          })}
                        </p>
                      )}
                    </div>

                    <div className="flex-1 min-h-0 overflow-y-auto px-5 py-3 space-y-3">
                      {bulkApprove.approved.length > 0 && (
                        <div>
                          <p className="text-[10px] font-semibold uppercase tracking-wider text-fg-tertiary mb-1">
                            {bulkApprove.phase === 'preview'
                              ? t('work:requirement.bulkApproveWillApprove', '将批准')
                              : t('work:requirement.bulkApproveApproved', '已批准')}
                          </p>
                          <ul className="space-y-0.5">
                            {bulkApprove.approved.map((item) => (
                              <li key={item.id} className="text-xs text-fg-secondary truncate">· {item.title}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {bulkApprove.skipped.length > 0 && (
                        <div>
                          <p className="text-[10px] font-semibold uppercase tracking-wider text-fg-tertiary mb-1">
                            {t('work:requirement.bulkApproveSkipped', '跳过（不满足批准条件）')}
                          </p>
                          <ul className="space-y-0.5">
                            {bulkApprove.skipped.map((item) => (
                              <li key={item.id} className="text-xs text-fg-tertiary truncate">
                                · {item.title || item.id} — {item.reason}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {bulkApprove.failed.length > 0 && (
                        <div>
                          <p className="text-[10px] font-semibold uppercase tracking-wider text-red-500 mb-1">
                            {t('work:requirement.bulkApproveFailed', '失败')}
                          </p>
                          <ul className="space-y-0.5">
                            {bulkApprove.failed.map((item) => (
                              <li key={item.id} className="text-xs text-red-500 truncate">
                                · {item.title} — {item.error}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {bulkApprove.approved.length === 0 && bulkApprove.skipped.length === 0 && (
                        <p className="text-xs text-fg-tertiary">
                          {t('work:requirement.bulkApproveNothing', '没有可批准的待批任务。')}
                        </p>
                      )}
                      {bulkError && <p className="text-xs text-red-500">{bulkError}</p>}
                    </div>

                    <div className="px-5 py-3 border-t border-border-default flex justify-end gap-2 shrink-0">
                      <button
                        onClick={() => setBulkApprove(null)}
                        disabled={bulkBusy}
                        className="px-3 py-1.5 text-xs rounded-lg border border-border-default text-fg-secondary hover:bg-surface-elevated transition-colors disabled:opacity-60"
                      >
                        {bulkApprove.phase === 'preview' ? t('common:cancel') : t('common:close')}
                      </button>
                      {bulkApprove.phase === 'preview' && (
                        <button
                          onClick={() => void confirmBulkApprove()}
                          disabled={bulkBusy || bulkApprove.approved.length === 0}
                          className="px-3 py-1.5 text-xs rounded-lg bg-green-600 hover:bg-green-500 text-white font-medium transition-colors disabled:opacity-60"
                        >
                          {bulkBusy
                            ? t('work:requirement.bulkApproving', '批准中…')
                            : t('work:requirement.bulkApproveConfirm', '确认批准并开始')}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
          {needsReview && (
            <>
              <button
                onClick={() => void runAction('approve', () => onApprove(req.id))}
                disabled={pendingAction !== null}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-green-600 hover:bg-green-500 text-white text-sm rounded-lg font-medium transition-colors disabled:opacity-60"
              >
                {pendingAction === 'approve' && (
                  <span className="w-3 h-3 border-2 border-white/40 border-t-white rounded-full animate-spin" aria-hidden="true" />
                )}
                {t('work:requirement.approveRequirement')}
              </button>
              <button
                onClick={() => void runAction('reject', () => onReject(req.id))}
                disabled={pendingAction !== null}
                className="px-4 py-2 border border-red-500/30 hover:bg-red-500/10 text-red-500 text-sm rounded-lg font-medium transition-colors disabled:opacity-60"
              >
                {t('work:requirement.rejectRequirement')}
              </button>
              {/* 谁在等谁：需求停在这里等的是受理人，不是「等人随便点一下」。 */}
              <span className="text-[11px] text-fg-tertiary">
                {t('work:requirement.awaitingAcceptor', { name: acceptorName ?? t('work:requirement.acceptorFallback') })}
              </span>
            </>
          )}
          {!needsReview && onStatusChange && !isTerminal && (
            <div className="relative">
              <button
                type="button"
                onClick={() => setStatusMenuOpen(v => !v)}
                aria-haspopup="menu"
                aria-expanded={statusMenuOpen}
                aria-label={t('work:requirement.changeStatus', '切换状态')}
                data-testid="requirement-status-menu"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg bg-surface-elevated border border-border-default text-fg-secondary hover:border-gray-500 hover:text-fg-primary transition-colors"
              >
                <span className={`w-1.5 h-1.5 rounded-full ${STATUS_DOT[req.status] ?? 'bg-fg-muted'}`} aria-hidden="true" />
                {badge.label}
                <svg className="w-3 h-3 text-fg-tertiary" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M18 15l-6-6-6 6" />
                </svg>
              </button>
              {statusMenuOpen && (
                <>
                  <div className="fixed inset-0 z-20" onClick={() => setStatusMenuOpen(false)} aria-hidden="true" />
                  <div
                    role="menu"
                    className="absolute bottom-full left-0 mb-1 z-30 w-52 overflow-hidden rounded-xl border border-border-default bg-surface-secondary py-1 shadow-xl"
                  >
                    {(() => {
                      // 只列出**当前合法**的流转；"取消"由右侧那个红色按钮独占
                      // （一个动作一个控件，避免两条写路径）。needsReview 时
                      // 拒绝由 Approve/Reject 按钮负责，这里也不重复给。
                      const options = [...(REQ_ALLOWED_TRANSITIONS[req.status] ?? [])]
                        .filter(s => s !== 'cancelled' && !(needsReview && s === 'rejected'));
                      if (options.length === 0) {
                        return (
                          <p className="px-3 py-2 text-[11px] text-fg-tertiary">
                            {t('work:requirement.noStatusChange', '暂无可用状态变更')}
                          </p>
                        );
                      }
                      return options.map(next => (
                        <button
                          key={next}
                          type="button"
                          role="menuitem"
                          disabled={pendingAction !== null}
                          onClick={() => { setStatusMenuOpen(false); void runAction('status', () => onStatusChange!(req.id, next)); }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-fg-secondary transition-colors hover:bg-surface-elevated hover:text-fg-primary focus:bg-surface-elevated focus:outline-none"
                        >
                          <span className={`w-1.5 h-1.5 rounded-full ${STATUS_DOT[next] ?? 'bg-fg-muted'}`} aria-hidden="true" />
                          <span className="flex-1">{reqBadges[next]?.label ?? next}</span>
                          {next === 'completed' && (
                            <span className="text-[10px] text-fg-muted">{t('work:requirement.terminalHint', '终态')}</span>
                          )}
                        </button>
                      ));
                    })()}
                  </div>
                </>
              )}
            </div>
          )}
          {/* review 状态：不急着重写按钮，但必须说清是谁的回合。
              `needsReview` 只覆盖「agent 提的 pending 需求」，review（交付待裁决）走的是这一支。 */}
          {req.status === 'review' && (
            <span className="text-[11px] text-fg-tertiary">
              {t('work:requirement.awaitingAcceptor', { name: acceptorName ?? t('work:requirement.acceptorFallback') })}
            </span>
          )}
          {isTerminal && onStatusChange && (
            <button
              onClick={() => void runAction('status', () => onStatusChange(req.id, 'in_progress'))}
              disabled={pendingAction !== null}
              className="px-3 py-1.5 text-xs border border-border-default hover:bg-surface-elevated rounded-lg text-fg-secondary transition-colors disabled:opacity-60"
            >{t('work:task.reopen')}</button>
          )}
          <div className="flex-1" />
          {canCancel && !needsReview && (
            <button onClick={() => setShowCancelConfirm(true)} className="px-3 py-1.5 text-xs text-red-500/70 hover:text-red-500 hover:bg-red-500/10 border border-transparent hover:border-red-500/20 rounded-lg transition-colors">{t('work:task.cancelRequirement')}</button>
          )}
        </div>
      {showCancelConfirm && (
        <ConfirmModal
          title={t('work:requirement.cancelConfirmTitle', 'Cancel Requirement')}
          message={t('work:requirement.cancelConfirmMessage', 'Are you sure you want to cancel this requirement? This action cannot be undone.')}
          confirmLabel={t('work:requirement.cancelConfirmLabel', 'Cancel Requirement')}
          onConfirm={() => { setShowCancelConfirm(false); void runAction('cancel', () => onCancel(req.id)); }}
          onCancel={() => setShowCancelConfirm(false)}
        />
      )}
      {showWorkflowModal && reqTeamId && (
        <SaveAsWorkflowModal
          req={req}
          tasks={linkedTasks}
          agents={agents}
          teamId={reqTeamId}
          onClose={() => setShowWorkflowModal(false)}
          onSaved={() => setShowWorkflowModal(false)}
        />
      )}
    </div>
  );
}

// ─── Shared mini-components ─────────────────────────────────────────────────────

/**
 * 状态历史的时间线配色 —— 按**结果状态**着色（Owner 12-27 重设计）：
 * 圆点与目标状态徽章跟着 toStatus 的语义走（失败=红、阻塞=琥珀、
 * 进行中=蓝、评审=brand、完成=绿），演员信息交给演员徽章，不占圆点。
 * 与 StatusPill 同一套语义，只是徽章/圆点形态。
 */
const STATUS_TONE: Record<string, string> = {
  completed: 'bg-green-500/15 text-green-500',
  failed: 'bg-red-500/15 text-red-500',
  blocked: 'bg-amber-500/15 text-amber-500',
  paused: 'bg-amber-500/15 text-amber-500',
  in_progress: 'bg-blue-500/15 text-blue-500',
  review: 'bg-brand-500/15 text-brand-500',
  cancelled: 'bg-surface-overlay text-fg-tertiary',
  archived: 'bg-surface-elevated text-fg-tertiary',
};
const HISTORY_DOT: Record<string, string> = {
  completed: '#22c55e', failed: '#ef4444', blocked: '#f59e0b', paused: '#f59e0b',
  in_progress: '#3b82f6', review: 'var(--color-brand-500)',
};
/** 理由超过这个长度才给展开按钮（2 行 clamp 装不下的系统长文）。 */
const REASON_CLAMP_LEN = 140;

function StatusHistoryTimeline({ entityType, entityId, statusLabel }: { entityType: 'task' | 'requirement'; entityId: string; statusLabel: (status: string) => string }) {
  const { t } = useTranslation(['work', 'common']);
  const [history, setHistory] = useState<StatusTransitionInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const [openReasons, setOpenReasons] = useState<Set<number>>(() => new Set());
  const toggleReason = (id: number) => setOpenReasons(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  useEffect(() => {
    const key = entityType === 'task' ? `/tasks/${entityId}/history` : `/requirements/${entityId}/history`;
    const hit = swrRead<{ history: StatusTransitionInfo[] }>(key);
    if (hit) { setHistory(hit.data.history); setLoading(false); if (hit.fresh) return; }
    else setLoading(true);
    const fetcher = entityType === 'task' ? api.tasks.getHistory : api.requirements.getHistory;
    fetcher(entityId).then(r => { swrWrite(key, r); setHistory(r.history); }).catch(() => setHistory([])).finally(() => setLoading(false));
  }, [entityType, entityId]);

  if (loading) return <div className="px-6 py-4 text-xs text-fg-tertiary">{t('work:task.loadingHistory', 'Loading history...')}</div>;
  if (history.length === 0) return <div className="px-6 py-4 text-xs text-fg-tertiary italic">{t('work:task.noHistory', 'No status change history.')}</div>;

  const visible = expanded ? history : history.slice(-5);
  const hasMore = history.length > 5 && !expanded;

  const actorLabel = (h: StatusTransitionInfo) =>
    h.changedByName || h.changedById || (h.changedByType === 'human' ? t('common:actor.user') : h.changedByType === 'agent' ? t('common:actor.agent') : t('common:actor.system'));

  return (
    <div className="px-6 py-4">
      <p className="text-xs font-semibold text-fg-tertiary uppercase tracking-wider mb-3">{t('work:task.statusHistory', 'Status History')}</p>
      {hasMore && (
        <button onClick={() => setExpanded(true)} className="text-[11px] text-brand-500 hover:underline mb-2">
          {t('work:task.showAllHistory', { count: history.length })}
        </button>
      )}
      <div className="relative ml-2">
        <div className="absolute left-[2.5px] top-1 bottom-1 w-px bg-border-default" />
        {/* Owner 12-27 终版语义：状态是一行（节点），状态**之间**的行写
            「谁 + 做了什么」把它推到下一个状态：
              ● pending
              ├─ Jason Carter · Approved
              ● in_progress
              ├─ 运行时工程师 · …
            首状态是创建时的初始状态（无归因行、无时间）；每条 transition
            记录产出一个状态节点（时间=该记录的 createdAt）。 */}
        <div className="space-y-2">
          {(() => {
            const first = visible[0]!;
            // 初始状态节点的缘由：它由「visible[0] 之前那一行」迁移产生 —— 在全量
            // history 里取 producer 行（窗口切片不改变全量数组）。没有 producer
            // （first 即 history[0]，首状态是创建时的初始状态）才真的不知道 → null。
            const firstIdx = history.indexOf(first);
            const producer = firstIdx > 0 ? history[firstIdx - 1] : undefined;
            const initBlockedReason =
              producer && producer.toStatus === first.fromStatus ? (producer.blockedReason ?? null) : null;
            const rows: Array<
              | { kind: 'state'; status: string; key: string; blockedReason: 'deps' | 'hold' | 'workflow' | null }
              | { kind: 'transition'; h: StatusTransitionInfo; key: string }
            > = [{ kind: 'state', status: first.fromStatus, key: `init-${first.id}`, blockedReason: initBlockedReason }];
            for (const h of visible) {
              rows.push({ kind: 'transition', h, key: `t-${h.id}` });
              rows.push({ kind: 'state', status: h.toStatus, key: `s-${h.id}`, blockedReason: h.blockedReason ?? null });
            }
            return rows.map(row => {
              if (row.kind === 'state') {
                // blocked 节点：字与色走 chip 的唯一写者（taskStatusChip + BLOCKED_TONE），
                // 按**那一次**的缘由显示「等待依赖 / 已挂起 / 流程暂停」，不再一律「已阻塞」。
                // 初始状态节点没有迁移行可查缘由 → 保持静态徽章。
                const reason = row.status === 'blocked' ? row.blockedReason : null;
                const chip = reason ? taskStatusChip('blocked', t, reason) : null;
                const tone = reason ? BLOCKED_TONE[reason] : null;
                return (
                  <div key={row.key} className="flex items-center gap-2 relative">
                    <div className="w-2 h-2 rounded-full shrink-0 relative z-10" style={{ background: tone?.hex ?? HISTORY_DOT[row.status] ?? '#6b7280' }} />
                    <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${chip?.cls ?? STATUS_TONE[row.status] ?? 'bg-surface-overlay text-fg-secondary'}`}>{chip?.label ?? statusLabel(row.status)}</span>
                  </div>
                );
              }
              const h = row.h;
              const reasonOpen = openReasons.has(h.id);
              const reasonLong = (h.reason?.length ?? 0) > REASON_CLAMP_LEN;
              const action = h.reason ?? t('work:task.statusChangedTo');
              return (
                <div key={row.key} className="flex items-start gap-2 relative">
                  <span className="w-2 shrink-0 flex justify-center relative z-10" aria-hidden>
                    <span className="w-1.5 h-px bg-border-default mt-[7px]" />
                  </span>
                  <div className="flex-1 min-w-0">
                    <p className="text-[10px] leading-snug text-fg-tertiary">
                      <span className="font-medium text-fg-secondary">{actorLabel(h)}</span>
                      <span className="mx-1 text-fg-tertiary">·</span>
                      <span className={reasonOpen || !reasonLong ? '' : 'line-clamp-2'}>{action}</span>
                      <span className="mx-1 text-fg-tertiary">·</span>
                      <span className="tabular-nums">{new Date(h.createdAt).toLocaleString()}</span>
                    </p>
                    {reasonLong && (
                      <button onClick={() => toggleReason(h.id)} className="text-[10px] text-brand-500 hover:underline mt-0.5">
                        {reasonOpen ? t('work:task.collapseReason') : t('work:task.expandReason')}
                      </button>
                    )}
                  </div>
                </div>
              );
            });
          })()}
        </div>
      </div>
    </div>
  );
}

function StatusPill({ status }: { status: string }) {
  const colors: Record<string, string> = {
    active: 'bg-green-500/10 text-green-600', planning: 'bg-blue-500/10 text-blue-600',
    review: 'bg-amber-500/10 text-amber-600', completed: 'bg-surface-overlay text-fg-secondary',
    archived: 'bg-surface-elevated text-fg-tertiary', paused: 'bg-amber-500/10 text-amber-600',
  };
  return (
    <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${colors[status] ?? 'bg-surface-overlay text-fg-secondary'}`}>{status}</span>
  );
}
