/**
 * Unified Execution Timeline — shared component rendering for agent tool calls,
 * text output, status changes, and errors across all views.
 *
 * Non-component utilities (types, converters, helpers) live in execution-utils.ts
 * to keep this file components-only for Vite HMR Fast Refresh compatibility.
 */
import { useState, useRef, useEffect, useCallback, memo, useMemo, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { api, wsClient } from '../api.ts';
import { navBus } from '../navBus.ts';
import { PAGE } from '../routes.ts';
import { MarkdownMessage } from './MarkdownMessage.tsx';
import { ConfirmModal } from './ConfirmModal.tsx';
import { CodingToolCard, type CodingToolSession } from './CodingToolCard.tsx';
import { NamedIcon } from '../lib/namedIcons.tsx';
import { TextShimmer } from './TextShimmer.tsx';
import { latestCompletedParagraphFirstLine } from '../lib/reasoningPreview.ts';
import { TONE, type Tone } from '../lib/tone.ts';
import { Icon, type IconName } from './Icon.tsx';
import {
  getToolMeta, getShellCommand, formatDuration, formatLogTime, truncate, prettyJson, formatArgsDetail, suppressVirtualScrollAdjust,
  filterCompletedStarts, streamEntryToExecEntry,
  parseTaskApprovalFromResult, parseRequirementApprovalFromResult,
  type SubagentLogEntry, type ToolCallInfo, type ExecEntry, type ExecutionStreamEntryUI,
  type TaskApprovalInfo, type RequirementApprovalInfo,
} from './execution-utils.ts';

// Re-export everything from execution-utils so existing imports keep working
export {
  getToolMeta, formatDuration, formatLogTime,
  attachSubagentLogsToEntries, filterCompletedStarts,
  streamEntryToExecEntry, parseTaskApprovalFromResult, parseRequirementApprovalFromResult,
  type SubagentLogEntry, type ToolCallInfo, type ExecEntry, type ExecutionStreamEntryUI,
  type TaskApprovalInfo, type RequirementApprovalInfo,
} from './execution-utils.ts';

// All types, tool metadata, format helpers, conversion functions, and filters
// are now in execution-utils.ts — imported and re-exported above.

// ─── ThinkingDots ─────────────────────────────────────────────────────────────

export function ThinkingDots({ label }: { label?: string }) {
  const { t } = useTranslation('common');
  return (
    <div className="flex items-center gap-1.5 text-xs py-0.5">
      <span className="activity-text-shimmer">{label ?? t('execution.thinking')}</span>
      <span className="flex gap-0.5">
        {[0, 150, 300].map(d => (
          <span key={d} className="w-1 h-1 rounded-full bg-brand-400 animate-bounce"
            style={{ animationDelay: `${d}ms`, animationDuration: '1s' }} />
        ))}
      </span>
    </div>
  );
}

// ─── StreamingText ────────────────────────────────────────────────────────────

const STREAM_THROTTLE_MS = 150;

export function StreamingText({ content, className }: { content: string; className?: string }) {
  const [throttled, setThrottled] = useState(content);
  const lastUpdate = useRef(0);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const now = Date.now();
    const elapsed = now - lastUpdate.current;
    if (elapsed >= STREAM_THROTTLE_MS) {
      lastUpdate.current = now;
      setThrottled(content);
    } else if (!pending.current) {
      pending.current = setTimeout(() => {
        lastUpdate.current = Date.now();
        pending.current = null;
        setThrottled(content);
      }, STREAM_THROTTLE_MS - elapsed);
    }
    return () => { if (pending.current) { clearTimeout(pending.current); pending.current = null; } };
  }, [content]);

  const displayContent = useMemo(() => throttled, [throttled]);

  return (
    <div className="bg-surface-elevated/50 rounded-lg px-3 py-2.5 my-1 min-w-0 overflow-hidden">
      <MarkdownMessage content={displayContent} streaming className={className ?? 'text-sm text-fg-secondary break-words'} />
      <span className="inline-block w-0.5 h-4 bg-brand-400 animate-pulse ml-0.5 align-middle" />
    </div>
  );
}


// ─── ToolDetailContent — inline expandable detail (args + result) ─────────────

/** Default preview window for huge tool args/results in the chat timeline. */
const TOOL_DETAIL_PREVIEW_CHARS = 8_000;
/** Only render the newest nested sub-agent log rows in the expanded panel. */
const SUBAGENT_LOG_RENDER_LIMIT = 120;

function TruncatedPre({ text, className }: { text: string; className?: string }) {
  const { t } = useTranslation('common');
  const [expanded, setExpanded] = useState(false);
  const tooLong = text.length > TOOL_DETAIL_PREVIEW_CHARS;
  const shown = !tooLong || expanded ? text : `${text.slice(0, TOOL_DETAIL_PREVIEW_CHARS)}\n…`;
  return (
    <div>
      <pre className={className}>{shown}</pre>
      {tooLong && (
        <button
          type="button"
          className="mt-1 text-[11px] text-brand-500 hover:underline"
          onClick={(e) => { e.stopPropagation(); setExpanded(v => !v); }}
        >
          {expanded ? t('showLess') : t('showMore')}
        </button>
      )}
    </div>
  );
}

function ToolDetailContent({ info, time }: { info: ToolCallInfo; time?: string }) {
  const { t } = useTranslation('common');
  const argEntries = formatArgsDetail(info.args);
  const isRunning = info.status === 'running';
  const success = info.status !== 'error';
  const hasAny = argEntries.length > 0 || (!isRunning && (!!info.result || !!info.error)) || (!!info.subagentLogs && info.subagentLogs.length > 0);
  const subagentScrollRef = useRef<HTMLDivElement>(null);
  const logCount = info.subagentLogs?.length ?? 0;
  const visibleSubagentLogs = info.subagentLogs && info.subagentLogs.length > SUBAGENT_LOG_RENDER_LIMIT
    ? info.subagentLogs.slice(info.subagentLogs.length - SUBAGENT_LOG_RENDER_LIMIT)
    : info.subagentLogs;

  useEffect(() => {
    if (!isRunning || !subagentScrollRef.current) return;
    subagentScrollRef.current.scrollTop = subagentScrollRef.current.scrollHeight;
  }, [logCount, isRunning]);

  return (
    <div className="space-y-3 py-1">
      <div className="flex items-center gap-2 text-[10px]">
        <span className={`px-1.5 py-0.5 rounded ${isRunning ? 'bg-brand-500/15 text-brand-500' : success ? 'bg-green-500/15 text-green-600' : 'bg-surface-overlay text-fg-tertiary'}`}>
          {isRunning ? t('execution.toolRunning') : success ? t('execution.toolSuccess') : t('execution.toolFailed')}
        </span>
        {time && <span className="text-fg-tertiary tabular-nums">{time}</span>}
        {info.durationMs != null && <span className="text-fg-tertiary">{formatDuration(info.durationMs)}</span>}
      </div>
      {argEntries.length > 0 && (
        <div>
          <h4 className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider mb-1">{t('execution.arguments')}</h4>
          <div className="space-y-2">
            {argEntries.map(({ key, value }) => (
              <div key={key}>
                <div className="text-[11px] text-brand-500 font-medium mb-0.5">{key}</div>
                <TruncatedPre
                  text={value}
                  className="text-xs text-fg-secondary bg-surface-elevated/70 rounded-lg px-3 py-2 overflow-x-auto whitespace-pre-wrap break-all font-mono"
                />
              </div>
            ))}
          </div>
        </div>
      )}
      {visibleSubagentLogs && visibleSubagentLogs.length > 0 && (
        <div>
          <h4 className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider mb-1">{t('execution.subagentExecution')}</h4>
          <div ref={subagentScrollRef} className="bg-surface-elevated/50 rounded-lg px-3 py-2 space-y-1">
            {logCount > SUBAGENT_LOG_RENDER_LIMIT && (
              <div className="text-[10px] text-fg-tertiary pb-1">… {t('execution.earlierStepsOmitted', { n: logCount - SUBAGENT_LOG_RENDER_LIMIT })}</div>
            )}
            {visibleSubagentLogs.map((log, idx) => {
              const icon = log.eventType === 'started' ? 'play' : log.eventType === 'completed' ? 'check' : log.eventType === 'error' ? 'x' : log.eventType === 'tool_start' ? 'dot' : log.eventType === 'tool_end' ? 'dot' : log.eventType === 'thinking' ? 'dot' : 'arrow-right';
              const color = log.eventType === 'error' ? 'text-fg-tertiary' : log.eventType === 'completed' ? 'text-green-500' : log.eventType === 'started' || log.eventType === 'tool_start' ? 'text-brand-500' : 'text-fg-tertiary';
              return (
                <div key={idx} className="flex items-start gap-1.5 text-xs">
                  <span className={`shrink-0 ${color}`}><Icon name={icon} size={12} /></span>
                  <span className={`font-mono break-all ${color}`}>{truncate(log.content, 500)}</span>
                </div>
              );
            })}
            {isRunning && (
              <div className="flex items-center gap-1.5 text-[11px] text-brand-500 pt-0.5">
                <svg className="w-3 h-3 animate-spin shrink-0" viewBox="0 0 24 24" fill="none">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
                <span>{t('execution.toolRunning')}</span>
              </div>
            )}
          </div>
        </div>
      )}
      {!isRunning && info.result && (
        <div>
          <h4 className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider mb-1">{t('execution.result')}</h4>
          <TruncatedPre
            text={prettyJson(info.result)}
            className="text-xs text-fg-secondary bg-surface-elevated/70 rounded-lg px-3 py-2 overflow-x-auto whitespace-pre-wrap break-all font-mono"
          />
        </div>
      )}
      {!isRunning && info.error && (
        <div>
          <h4 className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider mb-1">{t('execution.error')}</h4>
          <TruncatedPre
            text={prettyJson(String(info.error))}
            className="text-xs text-fg-secondary bg-surface-elevated/50 border border-border-default rounded-lg px-3 py-2 overflow-x-auto whitespace-pre-wrap break-all font-mono"
          />
        </div>
      )}
      {!hasAny && (
        <div className="text-xs text-fg-tertiary italic py-2 text-center">{t('execution.noToolDetail')}</div>
      )}
    </div>
  );
}

// ─── TaskApprovalCard — inline approval UI for pending tasks ────────

const APPROVAL_PRIORITY_COLORS: Record<string, string> = {
  urgent: 'text-red-500',
  high: 'text-amber-500',
  medium: 'text-blue-500',
  low: 'text-fg-tertiary',
};

type TaskCardState = 'loading' | 'pending' | 'approving' | 'rejecting' | 'in_progress' | 'completed' | 'review' | 'blocked' | 'failed' | 'rejected' | 'revision' | 'cancelled' | 'archived';

/**
 * Every status the task FSM can actually be in.
 *
 * `rejected` and `revision` were missing here, so a rejected task fell through to
 * the `?? 'pending'` fallback: the card kept its **pending** look and its
 * approve/reject buttons, and the owner saw a rejected task presenting itself as
 * still awaiting approval. `RequirementApprovalCard` already mapped `rejected`, so
 * this was an asymmetry between two sibling cards, not a design choice.
 */
const TASK_STATUS_TO_CARD_STATE: Record<string, TaskCardState> = {
  pending: 'pending',
  in_progress: 'in_progress',
  completed: 'completed',
  review: 'review',
  blocked: 'blocked',
  failed: 'failed',
  rejected: 'rejected',
  revision: 'revision',
  cancelled: 'cancelled',
  archived: 'archived',
};

/**
 * 状态色统一从 `lib/tone.ts` 取：执行卡只是同一套含义的另一种排版。
 * 之前这两张表（任务卡 + 需求卡）各写了一遍颜色字面量，于是「待审批」在这里是
 * 琥珫、在概览是别的一样，同一个含义两套颜色。
 */
const toneCls = (t: Tone) => ({
  borderClass: TONE[t].border,
  bgClass: TONE[t].surface,
  badgeClass: TONE[t].chip,
  textClass: TONE[t].text,
});

const TASK_STATUS_CONFIG: Record<string, { icon: IconName; labelKey: string; borderClass: string; bgClass: string; badgeClass: string; textClass: string }> = {
  pending:     { icon: 'hourglass', labelKey: 'execution.card.pendingApproval', ...toneCls('attention') },
  approving:   { icon: 'hourglass', labelKey: 'execution.card.approving',      ...toneCls('attention') },
  rejecting:   { icon: 'hourglass', labelKey: 'execution.card.rejecting',      ...toneCls('attention') },
  in_progress: { icon: 'play',  labelKey: 'execution.card.inProgress',     ...toneCls('active') },
  completed:   { icon: 'check-circle', labelKey: 'execution.card.completed',      ...toneCls('success') },
  review:      { icon: 'eye', labelKey: 'execution.card.inReview',       ...toneCls('attention') },
  blocked:     { icon: 'ban', labelKey: 'execution.card.blocked',        ...toneCls('blocked') },
  failed:      { icon: 'x-circle', labelKey: 'execution.card.failed',         ...toneCls('danger') },
  rejected:    { icon: 'x-circle', labelKey: 'execution.card.rejected',       ...toneCls('danger') },
  revision:    { icon: 'pencil', labelKey: 'execution.card.revision',       ...toneCls('active') },
  cancelled:   { icon: 'ban',  labelKey: 'execution.card.cancelled',     ...toneCls('neutral') },
  archived:    { icon: 'package', labelKey: 'execution.card.archived',       ...toneCls('neutral') },
  loading:     { icon: 'hourglass', labelKey: 'execution.card.loading',        ...toneCls('neutral') },
};

export function TaskApprovalCard({ info }: { info: TaskApprovalInfo }) {
  const { t } = useTranslation('common');
  const [cardState, setCardState] = useState<TaskCardState>('loading');
  const [confirmAction, setConfirmAction] = useState<'approve' | 'reject' | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.tasks.get(info.taskId).then(({ task }) => {
      if (cancelled) return;
      setCardState(TASK_STATUS_TO_CARD_STATE[task.status] ?? 'pending');
    }).catch(() => {
      if (!cancelled) setCardState('pending');
    });
    return () => { cancelled = true; };
  }, [info.taskId]);

  useEffect(() => {
    return wsClient.on('task:update', (event) => {
      const p = event.payload;
      if ((p['taskId'] as string) === info.taskId && p['status']) {
        setCardState(TASK_STATUS_TO_CARD_STATE[p['status'] as string] ?? 'pending');
      }
    });
  }, [info.taskId]);

  const markNotifRead = () => {
    window.dispatchEvent(new CustomEvent('markus:mark-read-by-ref', { detail: { taskId: info.taskId } }));
  };

  const runApprove = async () => {
    setConfirmAction(null);
    setCardState('approving');
    try {
      await api.tasks.approve(info.taskId);
      setCardState('in_progress');
      markNotifRead();
    } catch {
      setCardState('pending');
    }
  };

  const runReject = async () => {
    setConfirmAction(null);
    setCardState('rejecting');
    try {
      await api.tasks.reject(info.taskId);
      // The task lands in `rejected` — **not** `cancelled`. The card was showing
      // the cancelled look for a rejection, which is a different fact (a task the
      // owner cancelled vs. one a reviewer rejected).
      setCardState('rejected');
      markNotifRead();
    } catch {
      setCardState('pending');
    }
  };

  const isPending = cardState === 'pending' || cardState === 'approving' || cardState === 'rejecting';
  const cfg = TASK_STATUS_CONFIG[cardState] ?? TASK_STATUS_CONFIG['loading']!;

  const goToTask = () => navBus.navigate(PAGE.WORK, { openTask: info.taskId });

  return (
    <div className={`my-2 rounded-lg border ${cfg.borderClass} ${cfg.bgClass} p-3 max-w-md transition-colors`}>
      <div className="flex items-start gap-2 mb-1 cursor-pointer group" role="button" tabIndex={0} onClick={goToTask} onKeyDown={e => e.key === 'Enter' && goToTask()}>
        <span className="text-sm mt-0.5"><Icon name={cfg.icon} size={14} /></span>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5">
            <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${cfg.badgeClass}`}>{t('execution.taskBadge')}</span>
            {!isPending && cardState !== 'loading' && (
              <span className={`text-[10px] font-medium ${cfg.textClass}`}>{t(cfg.labelKey)}</span>
            )}
          </div>
          <div className={`text-sm font-medium truncate mt-1 group-hover:underline ${!isPending && cardState !== 'loading' ? 'text-fg-secondary' : 'text-fg-primary'}`}>{info.title}</div>
          {info.description && (
            <div className="text-xs text-fg-secondary mt-0.5 line-clamp-2">{info.description}</div>
          )}
          <div className="flex items-center gap-2 mt-1.5 text-[11px] text-fg-tertiary">
            {info.priority && (
              <span className={APPROVAL_PRIORITY_COLORS[info.priority] ?? 'text-fg-tertiary'}>
                {t(`priority.${info.priority}`, { defaultValue: info.priority })}
              </span>
            )}
            <span className="opacity-50">{t('execution.idPrefix', { id: info.taskId.slice(0, 8) })}</span>
          </div>
        </div>
      </div>

      {isPending && (
        <div className="flex items-center gap-2 mt-2 pt-2 border-t border-border-default/30">
          <button
            onClick={() => setConfirmAction('approve')}
            disabled={cardState !== 'pending'}
            className="flex-1 px-3 py-1.5 text-xs font-medium rounded-md bg-green-600 hover:bg-green-500 text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {cardState === 'approving' ? t('execution.card.approving') : t('approve')}
          </button>
          <button
            onClick={() => setConfirmAction('reject')}
            disabled={cardState !== 'pending'}
            className="flex-1 px-3 py-1.5 text-xs font-medium rounded-md bg-surface-elevated hover:bg-surface-overlay text-fg-secondary border border-border-default transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {cardState === 'rejecting' ? t('execution.card.rejecting') : t('reject')}
          </button>
        </div>
      )}

      {confirmAction === 'approve' && (
        <ConfirmModal
          variant="primary"
          title={t('execution.card.confirmApproveTaskTitle')}
          message={t('execution.card.confirmApproveTaskMessage', { title: info.title })}
          confirmLabel={t('approve')}
          onConfirm={() => { void runApprove(); }}
          onCancel={() => setConfirmAction(null)}
        />
      )}
      {confirmAction === 'reject' && (
        <ConfirmModal
          variant="danger"
          title={t('execution.card.confirmRejectTaskTitle')}
          message={t('execution.card.confirmRejectTaskMessage', { title: info.title })}
          confirmLabel={t('reject')}
          onConfirm={() => { void runReject(); }}
          onCancel={() => setConfirmAction(null)}
        />
      )}
    </div>
  );
}

// ─── RequirementApprovalCard — inline approval for proposed requirements ──────

type ReqCardState =
  | 'loading'
  | 'pending' | 'approving' | 'rejecting'
  | 'review' | 'accepting' | 'sendingBack'
  | 'in_progress' | 'blocked' | 'failed'
  | 'completed' | 'rejected' | 'cancelled' | 'archived'
  | 'unknown';

/** 需求状态全集（镜像 `RequirementStatus = ItemStatus`，见 packages/shared/src/types/task.ts）。 */
type ReqStatus =
  | 'pending' | 'in_progress' | 'blocked' | 'review' | 'completed'
  | 'failed' | 'rejected' | 'cancelled' | 'archived';

/**
 * 需求状态 → 卡片状态：**穷举**映射，不用 `?? 'pending'` 兜底。
 *
 * 事故（Owner 2026-12-17 实测）：需求在 `review`（评审中）时，聊天气泡底部卡片仍画成
 * 「待审批」并给出批准 / 拒绝按钮 —— `review` 没进旧表，兜底 `?? 'pending'` 把未知状态
 * 当成了待审批（点批准后端也 400：approveRequirement 只接受 pending）。同文件的
 * `TaskApprovalCard` 早前就因同一类 fallback 事故补过一次（rejected / revision 漏映射）。
 *
 * 两条纪律：
 *   ① 映射声明成 `Record<ReqStatus, ReqCardState>`：共享枚举多一个状态 → tsc 直接报错，
 *      不可能再静默退回「待审批」；
 *   ② 运行时表外值（历史遗留的 pending_review / approved 等）落到 `unknown`：中性外观、
 *      零动作按钮。猜错状态比不显示更糟。
 */
const REQ_STATUS_TO_CARD_STATE: Record<ReqStatus, ReqCardState> = {
  pending: 'pending',
  in_progress: 'in_progress',
  blocked: 'blocked',
  review: 'review',
  completed: 'completed',
  failed: 'failed',
  rejected: 'rejected',
  cancelled: 'cancelled',
  archived: 'archived',
};

function reqStatusToCardState(status: string | null | undefined): ReqCardState {
  return (REQ_STATUS_TO_CARD_STATE as Record<string, ReqCardState>)[status ?? ''] ?? 'unknown';
}

const REQ_STATUS_CONFIG: Record<string, { icon: IconName; labelKey: string; borderClass: string; bgClass: string; badgeClass: string; textClass: string }> = {
  pending:     { icon: 'clipboard', labelKey: 'execution.card.pendingApproval', ...toneCls('attention') },
  approving:   { icon: 'hourglass', labelKey: 'execution.card.approving',      ...toneCls('attention') },
  rejecting:   { icon: 'hourglass', labelKey: 'execution.card.rejecting',      ...toneCls('attention') },
  review:      { icon: 'eye',       labelKey: 'execution.card.inReview',       ...toneCls('attention') },
  accepting:   { icon: 'hourglass', labelKey: 'execution.card.accepting',      ...toneCls('attention') },
  sendingBack: { icon: 'hourglass', labelKey: 'execution.card.sendingBack',    ...toneCls('attention') },
  in_progress: { icon: 'play',  labelKey: 'execution.card.inProgress',     ...toneCls('active') },
  blocked:     { icon: 'ban',       labelKey: 'execution.card.blocked',        ...toneCls('blocked') },
  failed:      { icon: 'x-circle',  labelKey: 'execution.card.failed',         ...toneCls('danger') },
  completed:   { icon: 'check-circle', labelKey: 'execution.card.completed',      ...toneCls('success') },
  rejected:    { icon: 'x-circle', labelKey: 'execution.card.rejected',       ...toneCls('danger') },
  cancelled:   { icon: 'ban',  labelKey: 'execution.card.cancelled',     ...toneCls('neutral') },
  archived:    { icon: 'package', labelKey: 'execution.card.archived',       ...toneCls('neutral') },
  loading:     { icon: 'hourglass', labelKey: 'execution.card.loading',        ...toneCls('neutral') },
  unknown:     { icon: 'help-circle', labelKey: 'execution.card.unknownStatus', ...toneCls('neutral') },
};

const REQ_WS_EVENTS = [
  'requirement:approved', 'requirement:rejected', 'requirement:updated',
  'requirement:completed', 'requirement:cancelled', 'requirement:resubmitted',
] as const;

export function RequirementApprovalCard({ info }: { info: RequirementApprovalInfo }) {
  const { t } = useTranslation('common');
  const [cardState, setCardState] = useState<ReqCardState>('loading');
  const [rawStatus, setRawStatus] = useState('');
  const [rejectReason, setRejectReason] = useState('');
  const [showRejectInput, setShowRejectInput] = useState(false);
  const [confirmAction, setConfirmAction] = useState<'approve' | 'reject' | 'acceptReview' | 'sendBack' | null>(null);

  /** 重拉服务端状态（动作失败后不能假设状态没变）；拉不到 → 'unknown'，绝不回退成 pending。 */
  const refreshStatus = useCallback(async () => {
    try {
      const { requirement } = await api.requirements.get(info.requirementId);
      setRawStatus(requirement.status);
      setCardState(reqStatusToCardState(requirement.status));
    } catch {
      setCardState('unknown');
    }
  }, [info.requirementId]);

  useEffect(() => {
    let cancelled = false;
    api.requirements.get(info.requirementId).then(({ requirement }) => {
      if (cancelled) return;
      setRawStatus(requirement.status);
      setCardState(reqStatusToCardState(requirement.status));
    }).catch(() => {
      if (!cancelled) setCardState('unknown');
    });
    return () => { cancelled = true; };
  }, [info.requirementId]);

  useEffect(() => {
    const unsubs = REQ_WS_EVENTS.map(evt =>
      wsClient.on(evt, (event) => {
        const p = event.payload as Record<string, unknown>;
        if ((p['id'] as string) === info.requirementId && p['status']) {
          setRawStatus(p['status'] as string);
          setCardState(reqStatusToCardState(p['status'] as string));
        }
      })
    );
    return () => unsubs.forEach(fn => fn());
  }, [info.requirementId]);

  const markNotifRead = () => {
    window.dispatchEvent(new CustomEvent('markus:mark-read-by-ref', { detail: { requirementId: info.requirementId } }));
  };

  const runApprove = async () => {
    setConfirmAction(null);
    setCardState('approving');
    try {
      await api.requirements.approve(info.requirementId);
      setCardState('in_progress');
      markNotifRead();
    } catch {
      await refreshStatus();
    }
  };

  const runReject = async () => {
    if (!rejectReason.trim()) return;
    setConfirmAction(null);
    setCardState('rejecting');
    try {
      await api.requirements.reject(info.requirementId, rejectReason.trim());
      setCardState('rejected');
      markNotifRead();
    } catch {
      await refreshStatus();
    }
  };

  /** 评审态 · 通过：review → completed（受理人裁决）。 */
  const runAcceptReview = async () => {
    setConfirmAction(null);
    setCardState('accepting');
    try {
      await api.requirements.updateStatus(info.requirementId, 'completed');
      setCardState('completed');
      markNotifRead();
    } catch {
      await refreshStatus();
    }
  };

  /** 评审态 · 退回修改：review → in_progress，交回执行者继续处理。 */
  const runSendBack = async () => {
    setConfirmAction(null);
    setCardState('sendingBack');
    try {
      await api.requirements.updateStatus(info.requirementId, 'in_progress');
      setCardState('in_progress');
      markNotifRead();
    } catch {
      await refreshStatus();
    }
  };

  const onRejectClick = () => {
    if (!showRejectInput) {
      setShowRejectInput(true);
      return;
    }
    if (!rejectReason.trim()) return;
    setConfirmAction('reject');
  };

  const isPending = cardState === 'pending' || cardState === 'approving' || cardState === 'rejecting';
  const isReview = cardState === 'review' || cardState === 'accepting' || cardState === 'sendingBack';
  const cfg = REQ_STATUS_CONFIG[cardState] ?? REQ_STATUS_CONFIG['unknown']!;

  const goToReq = () => navBus.navigate(PAGE.WORK, { openRequirement: info.requirementId });

  return (
    <div className={`my-2 rounded-lg border ${cfg.borderClass} ${cfg.bgClass} p-3 max-w-md transition-colors`}>
      <div className="flex items-start gap-2 mb-1 cursor-pointer group" role="button" tabIndex={0} onClick={goToReq} onKeyDown={e => e.key === 'Enter' && goToReq()}>
        <span className="text-sm mt-0.5"><Icon name={cfg.icon} size={14} /></span>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5">
            <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${cfg.badgeClass}`}>{t('execution.reqBadge')}</span>
            {!isPending && cardState !== 'loading' && (
              <span className={`text-[10px] font-medium ${cfg.textClass}`}>{t(cfg.labelKey)}</span>
            )}
          </div>
          <div className={`text-sm font-medium truncate mt-1 group-hover:underline ${!isPending && cardState !== 'loading' ? 'text-fg-secondary' : 'text-fg-primary'}`}>{info.title}</div>
          {info.description && (
            <div className="text-xs text-fg-secondary mt-0.5 line-clamp-3">{info.description}</div>
          )}
          <div className="flex items-center gap-2 mt-1.5 text-[11px] text-fg-tertiary">
            {info.priority && (
              <span className={APPROVAL_PRIORITY_COLORS[info.priority] ?? 'text-fg-tertiary'}>
                {t(`priority.${info.priority}`, { defaultValue: info.priority })}
              </span>
            )}
            <span className="opacity-50">{t('execution.idPrefix', { id: info.requirementId.slice(0, 8) })}</span>
          </div>
        </div>
      </div>

      {isPending && (
        <div className="mt-2 pt-2 border-t border-border-default/30 space-y-2">
          {showRejectInput && (
            <input
              type="text"
              value={rejectReason}
              onChange={e => setRejectReason(e.target.value)}
              placeholder={t('execution.rejectionReasonPlaceholder')}
              className="w-full px-2 py-1.5 text-xs rounded-md bg-surface-secondary border border-border-default text-fg-primary placeholder:text-fg-tertiary focus:outline-none focus:border-brand-500"
              onKeyDown={e => e.key === 'Enter' && onRejectClick()}
              autoFocus
            />
          )}
          <div className="flex items-center gap-2">
            <button
              onClick={() => setConfirmAction('approve')}
              disabled={cardState !== 'pending'}
              className="flex-1 px-3 py-1.5 text-xs font-medium rounded-md bg-green-600 hover:bg-green-500 text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {cardState === 'approving' ? t('execution.card.approving') : t('approve')}
            </button>
            <button
              onClick={onRejectClick}
              disabled={cardState !== 'pending' || (showRejectInput && !rejectReason.trim())}
              className="flex-1 px-3 py-1.5 text-xs font-medium rounded-md bg-surface-elevated hover:bg-surface-overlay text-fg-secondary border border-border-default transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {cardState === 'rejecting' ? t('execution.card.rejecting') : t('reject')}
            </button>
          </div>
        </div>
      )}

      {isReview && (
        <div className="mt-2 pt-2 border-t border-border-default/30 space-y-2" data-req-review-actions>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setConfirmAction('acceptReview')}
              disabled={cardState !== 'review'}
              className="flex-1 px-3 py-1.5 text-xs font-medium rounded-md bg-green-600 hover:bg-green-500 text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {cardState === 'accepting' ? t('execution.card.accepting') : t('execution.card.reviewAccept')}
            </button>
            <button
              onClick={() => setConfirmAction('sendBack')}
              disabled={cardState !== 'review'}
              className="flex-1 px-3 py-1.5 text-xs font-medium rounded-md bg-surface-elevated hover:bg-surface-overlay text-fg-secondary border border-border-default transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {cardState === 'sendingBack' ? t('execution.card.sendingBack') : t('execution.card.reviewSendBack')}
            </button>
          </div>
        </div>
      )}

      {cardState === 'unknown' && rawStatus && (
        <div className="mt-1 text-[10px] font-mono text-fg-tertiary truncate" title={rawStatus}>
          {rawStatus}
        </div>
      )}

      {confirmAction === 'approve' && (
        <ConfirmModal
          variant="primary"
          title={t('execution.card.confirmApproveReqTitle')}
          message={t('execution.card.confirmApproveReqMessage', { title: info.title })}
          confirmLabel={t('approve')}
          onConfirm={() => { void runApprove(); }}
          onCancel={() => setConfirmAction(null)}
        />
      )}
      {confirmAction === 'reject' && (
        <ConfirmModal
          variant="danger"
          title={t('execution.card.confirmRejectReqTitle')}
          message={t('execution.card.confirmRejectReqMessage', { title: info.title })}
          confirmLabel={t('reject')}
          onConfirm={() => { void runReject(); }}
          onCancel={() => setConfirmAction(null)}
        />
      )}
      {confirmAction === 'acceptReview' && (
        <ConfirmModal
          variant="primary"
          title={t('execution.card.confirmAcceptReviewTitle')}
          message={t('execution.card.confirmAcceptReviewMessage', { title: info.title })}
          confirmLabel={t('execution.card.reviewAccept')}
          onConfirm={() => { void runAcceptReview(); }}
          onCancel={() => setConfirmAction(null)}
        />
      )}
      {confirmAction === 'sendBack' && (
        <ConfirmModal
          variant="danger"
          title={t('execution.card.confirmSendBackTitle')}
          message={t('execution.card.confirmSendBackMessage', { title: info.title })}
          confirmLabel={t('execution.card.reviewSendBack')}
          onConfirm={() => { void runSendBack(); }}
          onCancel={() => setConfirmAction(null)}
        />
      )}
    </div>
  );
}

// ─── CodingToolDetailModal — rich detail view for coding tool invocations ─────

const CODING_TOOL_META: Record<string, { label: string; badgeClass: string }> = {
  'claude-code': { label: 'Claude Code', badgeClass: 'bg-orange-500/15 text-orange-500' },
  codex: { label: 'Codex', badgeClass: 'bg-emerald-500/15 text-emerald-500' },
  'cursor-agent': { label: 'Cursor', badgeClass: 'bg-blue-500/15 text-blue-500' },
};

function CodingToolDetailModal({ session, info, onClose }: { session: CodingToolSession; info: ToolCallInfo; onClose: () => void }) {
  const { t } = useTranslation('common');
  const args = (info.args && typeof info.args === 'object' && !Array.isArray(info.args))
    ? info.args as Record<string, unknown>
    : {};
  const isRunning = session.status === 'running' || session.status === 'created' || session.status === 'context_injected';
  const isFailed = session.status === 'failed' || session.status === 'timeout';
  const isSuccess = session.status === 'completed';
  const toolMeta = CODING_TOOL_META[session.tool] ?? { label: session.tool, badgeClass: 'bg-surface-elevated text-fg-tertiary' };
  const [showRaw, setShowRaw] = useState(false);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [onClose]);

  const durationMs = session.cost?.durationMs ?? info.durationMs;
  const modelUsed = typeof args.model === 'string' ? args.model : undefined;
  const modeUsed = typeof args.mode === 'string' ? args.mode : undefined;

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center" onClick={onClose}>
      <div className="absolute inset-0 bg-black/60" />
      <div className="relative bg-surface-secondary border border-border-default rounded-xl shadow-2xl w-[640px] max-w-[92vw] max-h-[80vh] overflow-hidden flex flex-col"
        onClick={e => e.stopPropagation()}>
        {/* Header */}
        <div className="px-5 py-3 border-b border-border-default flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className={`text-xs px-2 py-0.5 rounded font-medium ${toolMeta.badgeClass}`}>{toolMeta.label}</span>
            <span className={`text-xs px-1.5 py-0.5 rounded ${isRunning ? 'bg-brand-500/15 text-brand-500' : isSuccess ? 'bg-green-500/15 text-green-600' : 'bg-surface-overlay text-fg-tertiary'}`}>
              {isRunning ? 'Running' : isSuccess ? 'Completed' : isFailed ? 'Failed' : session.status}
            </span>
            {durationMs != null && <span className="text-xs text-fg-tertiary tabular-nums">{formatDuration(durationMs)}</span>}
            {modelUsed && <span className="text-[10px] bg-surface-elevated px-1.5 py-0.5 rounded text-fg-tertiary font-mono">{modelUsed}</span>}
            {modeUsed && <span className="text-[10px] bg-surface-elevated px-1.5 py-0.5 rounded text-fg-tertiary">{modeUsed}</span>}
          </div>
          <button onClick={onClose} className="text-fg-tertiary hover:text-fg-secondary text-lg leading-none ml-2">×</button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {/* Prompt */}
          <div>
            <h4 className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider mb-2">{t('execution.prompt')}</h4>
            <pre className="text-xs text-fg-secondary bg-surface-elevated/70 rounded-lg px-3 py-2 overflow-x-auto max-h-40 overflow-y-auto whitespace-pre-wrap break-all font-mono">
              {session.prompt}
            </pre>
          </div>

          {/* Input arguments */}
          {Object.keys(args).length > 0 && (
            <div>
              <h4 className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider mb-2">{t('execution.inputArguments')}</h4>
              <div className="space-y-1.5">
                {Object.entries(args).filter(([k]) => k !== 'prompt').map(([key, value]) => (
                  <div key={key} className="flex items-start gap-2 text-xs">
                    <span className="text-brand-500 font-medium shrink-0 font-mono">{key}:</span>
                    <span className="text-fg-secondary font-mono break-all">{typeof value === 'string' ? value : JSON.stringify(value)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Result */}
          {session.result && !isRunning && (
            <div>
              <h4 className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider mb-2">{t('execution.result')}</h4>
              <div className="space-y-2">
                {session.result.summary && (
                  <div className="text-xs text-fg-secondary">{session.result.summary}</div>
                )}
                {session.result.diffStats && (
                  <div className="flex items-center gap-3 text-xs font-mono">
                    <span className="text-fg-tertiary">{t('execution.filesChanged', { n: session.result.diffStats.filesChanged })}</span>
                    <span className="text-green-500">+{session.result.diffStats.additions}</span>
                    <span className="text-red-500">-{session.result.diffStats.deletions}</span>
                  </div>
                )}
                {session.result.modifiedFiles && session.result.modifiedFiles.length > 0 && (
                  <div>
                    <div className="text-[10px] text-fg-tertiary mb-1">{t('execution.modifiedFiles')}:</div>
                    <div className="bg-surface-elevated/70 rounded-lg px-3 py-2 max-h-32 overflow-y-auto">
                      {session.result.modifiedFiles.map((f, i) => (
                        <div key={i} className="text-[11px] text-fg-secondary font-mono truncate">{f}</div>
                      ))}
                    </div>
                  </div>
                )}
                {session.result.error && (
                  <pre className="text-xs text-fg-secondary bg-surface-elevated/50 border border-border-default rounded-lg px-3 py-2 overflow-x-auto max-h-60 overflow-y-auto whitespace-pre-wrap break-all font-mono">
                    {session.result.error}
                  </pre>
                )}
              </div>
            </div>
          )}

          {/* Cost */}
          {session.cost && (session.cost.inputTokens != null || session.cost.outputTokens != null || session.cost.estimatedCostUsd != null) && (
            <div>
              <h4 className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider mb-2">{t('execution.cost')}</h4>
              <div className="flex items-center gap-4 text-xs text-fg-secondary">
                {session.cost.inputTokens != null && <span>{t('execution.inputTokens', { n: session.cost.inputTokens.toLocaleString() })}</span>}
                {session.cost.outputTokens != null && <span>{t('execution.outputTokens', { n: session.cost.outputTokens.toLocaleString() })}</span>}
                {session.cost.estimatedCostUsd != null && <span className="font-medium">${session.cost.estimatedCostUsd.toFixed(4)}</span>}
                {durationMs != null && <span className="text-fg-tertiary">{formatDuration(durationMs)}</span>}
              </div>
            </div>
          )}

          {/* Raw output */}
          {session.result?.rawOutput && (
            <div>
              <button
                type="button"
                onClick={() => setShowRaw(!showRaw)}
                className="flex items-center gap-1.5 text-[10px] text-fg-tertiary hover:text-fg-secondary transition-colors"
              >
                <svg className={`w-3 h-3 transition-transform ${showRaw ? 'rotate-90' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                </svg>
                <span className="font-semibold uppercase tracking-wider">{t('rawOutput')}</span>
              </button>
              {showRaw && (
                <pre className="mt-2 text-[11px] text-fg-tertiary bg-surface-elevated/70 rounded-lg px-3 py-2 overflow-x-auto max-h-[50vh] overflow-y-auto whitespace-pre-wrap break-all font-mono">
                  {session.result.rawOutput}
                </pre>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── toolCallInfoToSession — convert generic ToolCallInfo to CodingToolSession ─

function toolCallInfoToSession(info: ToolCallInfo): CodingToolSession | null {
  if (info.tool !== 'invoke_coding_tool') return null;
  const args = (info.args && typeof info.args === 'object' && !Array.isArray(info.args))
    ? info.args as Record<string, unknown>
    : {};
  const toolName = (typeof args.tool === 'string' ? args.tool : 'unknown') as string;
  const prompt = typeof args.prompt === 'string' ? args.prompt : '';

  const statusMap: Record<string, string> = { running: 'running', done: 'completed', error: 'failed', stopped: 'cancelled' };
  const sessionStatus = statusMap[info.status] ?? info.status;

  let result: CodingToolSession['result'] | undefined;
  let cost: CodingToolSession['cost'] | undefined;
  if (info.result) {
    try {
      const parsed = JSON.parse(info.result);
      if (parsed && typeof parsed === 'object') {
        const inner = parsed.result && typeof parsed.result === 'object' ? parsed.result : parsed;
        result = {
          success: inner.success ?? parsed.success ?? (info.status === 'done'),
          summary: inner.summary ?? inner.message ?? parsed.summary ?? parsed.message ?? 'Completed',
          diffStats: inner.diffStats ?? parsed.diffStats,
          modifiedFiles: inner.modifiedFiles ?? parsed.modifiedFiles,
          exitCode: inner.exitCode ?? parsed.exitCode,
          rawOutput: inner.rawOutput ?? inner.output ?? parsed.rawOutput ?? parsed.output,
          error: inner.error ?? parsed.error,
        };
        if (inner.cost) cost = inner.cost;
        else if (parsed.cost) cost = parsed.cost;
      }
    } catch {
      result = { success: info.status === 'done', summary: info.result.slice(0, 500), rawOutput: info.result };
    }
  }
  if (info.durationMs != null) {
    cost = { ...cost, durationMs: info.durationMs };
  }

  let progressMessage: string | undefined;
  if (info.liveOutput && info.status === 'running') {
    const lines = info.liveOutput.trim().split('\n');
    progressMessage = lines[lines.length - 1]?.slice(0, 200);
  }

  return {
    id: `tc-${toolName}-${Date.now()}`,
    tool: toolName,
    status: sessionStatus,
    prompt,
    progressMessage,
    result,
    cost,
    createdAt: new Date().toISOString(),
  };
}

// ─── ToolCallRow — unified rendering for a single tool call ───────────────────

/**
 * Shared DSH-style disclosure leading box: the row's own glyph is replaced by
 * a chevron on hover or keyboard focus, and stays a rotated chevron while the
 * disclosure is open. This keeps the idle row quiet and makes expand/collapse
 * state legible at a glance.
 */
function DisclosureLeading({
  open,
  expandable,
  children,
}: {
  open: boolean;
  expandable: boolean;
  children: ReactNode;
}) {
  return (
    <span className="relative inline-flex h-4 w-4 shrink-0 items-center justify-center">
      <span
        aria-hidden="true"
        className={`inline-flex items-center justify-center transition-opacity duration-100 ${
          open ? 'opacity-0' : ''
        } ${expandable ? 'group-hover:opacity-0 group-focus-visible:opacity-0' : ''}`}
      >
        {children}
      </span>
      {expandable && (
        <svg
          aria-hidden="true"
          className={`absolute inset-0 m-auto h-3.5 w-3.5 transition-[opacity,transform] duration-100 ${
            open
              ? 'rotate-180 opacity-100'
              : 'opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100'
          }`}
          viewBox="0 0 20 20"
          fill="currentColor"
        >
          <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
        </svg>
      )}
    </span>
  );
}

export function ToolCallRow({ info, time, hideApprovalCards }: {
  info: ToolCallInfo;
  showTime?: boolean;
  time?: string;
  isLast?: boolean;
  /** When true, skip mid-row approval cards (chat bubble renders them once at the bottom). */
  hideApprovalCards?: boolean;
}) {
  const { t } = useTranslation('common');
  const meta = getToolMeta(info.tool);
  const isDone = info.status !== 'running';
  const isStopped = info.status === 'stopped';
  const isSubagentTool = info.tool === 'spawn_subagent' || info.tool === 'spawn_subagents';
  const hasSubagentLogs = !!(isSubagentTool && info.subagentLogs && info.subagentLogs.length > 0);
  // Auto-open while a sub-agent is streaming so users see nested progress without a click.
  const [expanded, setExpanded] = useState(() => isSubagentTool && info.status === 'running');
  const userCollapsedRef = useRef(false);

  const codingSession = useMemo(() => toolCallInfoToSession(info), [info]);
  const [codingModalOpen, setCodingModalOpen] = useState(false);

  const shellCmd = getShellCommand(info);
  const outputRef = useRef<HTMLPreElement>(null);
  const latestSubagentLine = hasSubagentLogs
    ? info.subagentLogs![info.subagentLogs!.length - 1]!.content
    : '';

  // Whether there's anything worth expanding inline (args / result / error / subagent logs).
  const hasDetail = useMemo(() => {
    const argEntries = formatArgsDetail(info.args);
    return argEntries.length > 0 || !!info.result || !!info.error || (!!info.subagentLogs && info.subagentLogs.length > 0);
  }, [info.args, info.result, info.error, info.subagentLogs]);

  useEffect(() => {
    if (outputRef.current) {
      outputRef.current.scrollTop = outputRef.current.scrollHeight;
    }
  }, [info.liveOutput]);

  useEffect(() => {
    if (!isSubagentTool) return;
    if (info.status === 'running' && hasSubagentLogs && !userCollapsedRef.current) {
      setExpanded(true);
    }
  }, [isSubagentTool, info.status, hasSubagentLogs, info.subagentLogs?.length]);

  if (codingSession) {
    return (
      <>
        <div className="cursor-pointer" onClick={() => setCodingModalOpen(true)}>
          <CodingToolCard session={codingSession} />
        </div>
        {codingModalOpen && createPortal(
          <CodingToolDetailModal session={codingSession} info={info} onClose={() => setCodingModalOpen(false)} />,
          document.body,
        )}
      </>
    );
  }

  const toolTitle = `${t(`execution.tools.${meta.key}`, { defaultValue: meta.label })}${info.status === 'running' ? '…' : ''}`;

  return (
    <>
      <div className="relative py-0.5 min-w-0">
        <button
          type="button"
          disabled={!hasDetail}
          aria-expanded={hasDetail ? expanded : undefined}
          className={`group flex h-6 w-full min-w-0 items-center gap-1.5 rounded-sm text-left text-[13px] leading-6 transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand-400/50 ${
            hasDetail ? 'cursor-pointer text-fg-tertiary hover:text-fg-secondary' : 'cursor-default text-fg-tertiary'
          }`}
          onClick={() => {
            if (!hasDetail) return;
            suppressVirtualScrollAdjust();
            setExpanded(e => {
              const next = !e;
              if (isSubagentTool && info.status === 'running') userCollapsedRef.current = !next;
              return next;
            });
          }}
        >
          <DisclosureLeading open={expanded && hasDetail} expandable={hasDetail}>
            {/* The tool's own icon carries success/failure via color — no separate status badge. */}
            <NamedIcon
              name={meta.iconName}
              size={14}
              className={
                info.status === 'running' ? 'text-brand-500'
                : info.status === 'error' || isStopped ? 'text-fg-tertiary'
                : 'text-green-500'
              }
            />
          </DisclosureLeading>
          <TextShimmer active={info.status === 'running'} className="shrink-0 text-current" contentClassName="whitespace-nowrap">
            {toolTitle}
          </TextShimmer>
          {info.status === 'running' && (
            <svg className="w-3 h-3 animate-spin shrink-0" viewBox="0 0 24 24" fill="none">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
            </svg>
          )}
          {/* Shell command preview: only the FIRST line (multi-line commands otherwise
              collapse their newlines into one messy run-on line). Full text on expand. */}
          {shellCmd && (
            <>
              <span className="mx-1.5 h-0.5 w-0.5 shrink-0 rounded-full bg-current opacity-40" aria-hidden="true" />
              <span className="min-w-0 truncate font-mono text-[12px] text-current" title={shellCmd}>
                <span className="select-none opacity-70">$ </span>{shellCmd.split('\n')[0]}
              </span>
            </>
          )}
          {hasSubagentLogs && (
            <span className="shrink-0 text-[11px] text-current opacity-60">{t('execution.toolSteps', { count: info.subagentLogs!.filter(l => l.eventType === 'tool_end').length })}</span>
          )}
          {info.durationMs != null && info.status !== 'running' && (
            <span className="ml-auto shrink-0 text-[11px] tabular-nums text-current opacity-60">{formatDuration(info.durationMs)}</span>
          )}
        </button>
        {/* Live streaming output (only while running) — render trailing window only */}
        {info.liveOutput && info.status === 'running' && (
          <pre ref={outputRef} className="mt-1 font-mono text-[11px] text-fg-tertiary bg-surface-secondary/60 rounded px-2 py-1.5 overflow-x-hidden whitespace-pre-wrap break-all">
            {info.liveOutput.length > TOOL_DETAIL_PREVIEW_CHARS
              ? info.liveOutput.slice(info.liveOutput.length - TOOL_DETAIL_PREVIEW_CHARS)
              : info.liveOutput}
          </pre>
        )}
        {/* When the nested panel is collapsed mid-run, still show the latest sub-agent step. */}
        {!expanded && isSubagentTool && info.status === 'running' && latestSubagentLine && (
          <div className="mt-1 ml-[22px] font-mono text-[11px] text-fg-tertiary truncate" title={latestSubagentLine}>
            {latestSubagentLine}
          </div>
        )}
        {/* Inline expandable detail (args + result). Its outer ProcessRun owns one
            shared scroll cap; this part never introduces a second scrollbox.
            Very long text is still trimmed by TruncatedPre's "show more". */}
        {expanded && hasDetail && (
          <div className="chat-row-reveal mt-1 ml-[22px] pr-1 overflow-x-hidden">
            <ToolDetailContent info={info} time={time} />
          </div>
        )}
      </div>
      {isDone && !hideApprovalCards && (() => {
        const taskApproval = parseTaskApprovalFromResult(info.tool, info.result);
        if (taskApproval) return <TaskApprovalCard info={taskApproval} />;
        const reqApproval = parseRequirementApprovalFromResult(info.tool, info.result);
        if (reqApproval) return <RequirementApprovalCard info={reqApproval} />;
        return null;
      })()}
    </>
  );
}

// ─── ThinkingRow — collapsible thinking content ───────────────────────────────

function ThinkingRow({ content, time, defaultExpanded }: { content: string; time?: string; showTime?: boolean; defaultExpanded?: boolean }) {
  const { t } = useTranslation('common');
  const [expanded, setExpanded] = useState(defaultExpanded ?? false);
  const preview = useMemo(
    () => latestCompletedParagraphFirstLine(content).replaceAll('**', ''),
    [content],
  );
  // Follow stream lifecycle: auto-open while the reply is active; leave user toggle alone after.
  useEffect(() => {
    if (defaultExpanded) setExpanded(true);
  }, [defaultExpanded]);
  return (
    <div className="min-w-0 py-0.5 overflow-hidden">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => { suppressVirtualScrollAdjust(); setExpanded(e => !e); }}
        className="group flex h-6 w-full min-w-0 items-center gap-1.5 rounded-sm text-left text-[13px] leading-6 text-fg-tertiary transition-colors hover:text-fg-secondary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand-400/50"
      >
        {/* Neutral row tone like DSH's ReasoningRow; the sparkles glyph still
            distinguishes reasoning from tool rows at a glance.
            Owner 2026-12-22：气泡里的思考图标统一紫色（与折叠行 ProcessRunIcon 同色）。 */}
        <DisclosureLeading open={expanded} expandable>
          <span className="inline-flex text-purple-500">
            <NamedIcon name="sparkles" size={14} />
          </span>
        </DisclosureLeading>
        <TextShimmer active={defaultExpanded} className="shrink-0 text-current" contentClassName="whitespace-nowrap">
          {t('execution.thinking')}
        </TextShimmer>
        {!expanded && preview && (
          <>
            <span className="mx-1.5 h-0.5 w-0.5 shrink-0 rounded-full bg-current opacity-40" aria-hidden="true" />
            <span className="min-w-0 truncate text-[13px] text-current opacity-80">{preview}</span>
          </>
        )}
        {expanded && time && <span className="ml-auto shrink-0 text-[10px] text-fg-tertiary tabular-nums">{time}</span>}
      </button>
      {/* Reasoning body rendered as a quote block so it reads as the agent's inner
          monologue, visually distinct from its actual answer text. */}
      {expanded && (
        <div className="chat-row-reveal mt-1 mb-1 pl-[22px] pr-1 overflow-hidden">
          <MarkdownMessage content={content} className="text-[13px] text-fg-secondary break-words" />
        </div>
      )}
    </div>
  );
}

// ─── ExecEntryRow — renders a single execution entry ──────────────────────────

export const MemoExecEntryRow = memo(ExecEntryRow);

export function ExecEntryRow({ entry, showTime, isLast, defaultThinkingExpanded, hideApprovalCards }: {
  entry: ExecEntry;
  showTime?: boolean;
  isLast?: boolean;
  defaultThinkingExpanded?: boolean;
  hideApprovalCards?: boolean;
}) {
  const { t } = useTranslation('common');
  if (entry.type === 'tool') {
    return (
      <ToolCallRow
        info={entry.info}
        showTime={showTime}
        time={entry.time}
        isLast={isLast}
        hideApprovalCards={hideApprovalCards}
        key={entry.key}
      />
    );
  }
  if (entry.type === 'thinking') {
    return <ThinkingRow content={entry.content} time={entry.time} showTime={showTime} defaultExpanded={defaultThinkingExpanded} />;
  }
  if (entry.type === 'text') {
    // Rate-limit / agent failures are stored as ⚠-prefixed prose — render calmly in
    // tertiary grey instead of the default answer style (and never as a red bar).
    if (entry.content.startsWith('alert-triangle')) {
      return (
        <div className="min-w-0 pl-[23px] pr-1 overflow-hidden">
          <p className="text-[13px] text-fg-tertiary leading-relaxed whitespace-pre-wrap break-words">
            {entry.content.replace(/^⚠\s*/, '')}
          </p>
        </div>
      );
    }
    // Plain answer prose, indented to align with the icon-rows' labels. No box or
    // icon — being clean prose is what distinguishes it from thinking/tools.
    return (
      <div className="min-w-0 pl-[23px] pr-1 overflow-hidden">
        <MarkdownMessage content={entry.content} className="text-sm text-fg-secondary break-words" />
      </div>
    );
  }
  if (entry.type === 'status') {
    const isCompleted = entry.content === 'completed' || entry.content === 'execution_finished';
    const isStarted = entry.content === 'started';
    const isResumed = entry.content === 'resumed';
    const color = isCompleted ? 'text-green-600' : isStarted ? 'text-blue-600' : isResumed ? 'text-amber-600' : 'text-fg-tertiary';
    const dot = isCompleted ? 'bg-green-400' : isStarted ? 'bg-blue-400' : isResumed ? 'bg-amber-400' : 'bg-gray-500';
    return (
      <div className="flex items-center gap-2 py-0.5 min-w-0">
        {/* Dot centered in a 15px slot so the label aligns with the other rows. */}
        <span className="w-[15px] flex justify-center shrink-0">
          <span className={`w-1.5 h-1.5 rounded-full ${dot}`} />
        </span>
        <span className={`text-xs capitalize ${color}`}>{t(`execution.statusKnown.${entry.content}`, { defaultValue: entry.content })}</span>
      </div>
    );
  }
  if (entry.type === 'error') {
    return (
      <div className="flex items-start gap-2 py-0.5 min-w-0">
        <NamedIcon name="alert-circle" size={15} className="shrink-0 mt-0.5 text-fg-tertiary" />
        <span className="text-xs text-fg-tertiary leading-relaxed break-words min-w-0">
          <span className="font-medium">{t('execution.errorPrefix')}</span> {entry.content.replace(/^⚠\s*/, '')}
        </span>
      </div>
    );
  }
  return null;
}

// ─── CompactExecutionCard ─────────────────────────────────────────────────────

export interface CompactExecutionCardProps {
  entries: ExecutionStreamEntryUI[];
  streamingText?: string;
  isActive: boolean;
  onExpand: () => void;
  showRounds?: boolean;
  /** When true, removes border/background — used inside chat bubbles */
  embedded?: boolean;
}

export function CompactExecutionCard({ entries, streamingText, isActive, onExpand, showRounds, embedded }: CompactExecutionCardProps) {
  const { t } = useTranslation('common');
  const lastEntry = entries.length > 0 ? entries[entries.length - 1]! : null;
  const toolCount = entries.filter(e => e.type === 'tool_end').length;
  const errorCount = entries.filter(e => e.type === 'error').length;

  const firstTime = entries.length > 0 ? new Date(entries[0]!.createdAt).getTime() : Date.now();
  const lastTime = lastEntry ? new Date(lastEntry.createdAt).getTime() : Date.now();
  const elapsed = isActive ? Date.now() - firstTime : lastTime - firstTime;

  const rounds = new Set(entries.filter(e => e.executionRound != null).map(e => e.executionRound!));
  const currentRound = rounds.size > 0 ? Math.max(...rounds) : undefined;
  const hasMultipleRounds = showRounds && rounds.size > 1;

  let statusIcon: string;
  let statusLabel: string;
  let statusDetail: string | null = null;

  if (!isActive) {
    if (errorCount > 0 && lastEntry?.type === 'error') {
      statusIcon = 'x-circle';
      statusLabel = t('execution.compact.failed');
    } else {
      const lastStatus = [...entries].reverse().find(e => e.type === 'status');
      const statusContent = lastStatus?.content ?? '';
      if (statusContent === 'completed' || statusContent === 'execution_finished') {
        statusIcon = 'check-circle';
        statusLabel = t('execution.compact.completed');
      } else {
        statusIcon = 'dot';
        statusLabel = t('execution.compact.toolsExecuted', { count: toolCount });
      }
    }
  } else if (streamingText) {
    statusIcon = 'pen-line';
    statusLabel = t('execution.compact.writingResponse');
    statusDetail = truncate(streamingText.split('\n').pop() ?? '', 80);
  } else if (lastEntry?.type === 'tool_start') {
    const meta = getToolMeta(lastEntry.content);
    statusIcon = meta.icon;
    statusLabel = `${t(`execution.tools.${meta.key}`, { defaultValue: meta.label })}...`;
    const shellCmd = lastEntry.metadata?.arguments && typeof lastEntry.metadata.arguments === 'object'
      ? (lastEntry.metadata.arguments as Record<string, unknown>).command as string | undefined
      : undefined;
    if (shellCmd) statusDetail = `$ ${truncate(shellCmd.split('\n')[0] ?? '', 80)}`;
  } else if (lastEntry?.type === 'tool_end') {
    const meta = getToolMeta(lastEntry.content);
    statusIcon = meta.icon;
    statusLabel = t(`execution.tools.${meta.key}`, { defaultValue: meta.label });
  } else {
    statusIcon = 'thought';
    statusLabel = t('execution.compact.thinking');
  }

  const elapsedStr = formatDuration(elapsed);

  return (
    <div
      onClick={() => { suppressVirtualScrollAdjust(); onExpand(); }}
      className={`overflow-hidden transition-all cursor-pointer min-w-0 ${
        embedded
          ? 'hover:bg-surface-elevated/20'
          : `rounded-lg border hover:brightness-110 ${isActive ? 'border-2 exec-card-active' : 'border border-border-default bg-surface-elevated/30 hover:border-brand-500/40'}`
      }`}
    >
      <div className={embedded ? 'py-2' : 'px-3 py-2.5 bg-surface-primary/80'}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            {isActive ? (
              <svg className="w-3.5 h-3.5 animate-spin text-brand-500 shrink-0" viewBox="0 0 24 24" fill="none">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
              </svg>
            ) : (
              <span className="text-sm shrink-0">{statusIcon}</span>
            )}
            <span className={`text-xs font-medium truncate ${isActive ? 'text-fg-primary' : 'text-fg-secondary'}`}>
              {statusLabel}
            </span>
          </div>
          {elapsedStr && (
            <span className="text-[10px] text-fg-tertiary tabular-nums shrink-0">{elapsedStr}</span>
          )}
        </div>

        {streamingText ? (
          <div className={`mt-1.5 ml-5.5 text-xs text-fg-secondary whitespace-pre-wrap break-words leading-relaxed ${embedded ? '' : 'max-h-32 overflow-y-auto'}`}>
            <MarkdownMessage content={streamingText} streaming className="text-xs" />
          </div>
        ) : statusDetail ? (
          <div className="mt-1 ml-5.5 text-[11px] font-mono text-fg-tertiary truncate">{statusDetail}</div>
        ) : null}

        <div className="flex items-center justify-between mt-2">
          <div className="flex items-center gap-2 text-[10px] text-fg-tertiary">
            {toolCount > 0 && <span><Icon name="wrench" size={11} /> {t('execution.compact.toolsLine', { count: toolCount })}</span>}
            {entries.some(e => e.type === 'text' && !e.metadata?.isThinking) && <span><Icon name="message" size={11} /> {t('execution.compact.text')}</span>}
            {entries.some(e => e.type === 'text' && e.metadata?.isThinking) && <span className="text-purple-400"><Icon name="thought" size={11} /> {t('execution.compact.thinkingTag')}</span>}
            {hasMultipleRounds && currentRound != null && (
              <>
                <span className="opacity-30">·</span>
                <span>{t('execution.compact.round', { n: currentRound })}</span>
                <span className="opacity-30">·</span>
                <span>{t('execution.compact.rounds', { count: rounds.size })}</span>
              </>
            )}
          </div>
          <span className="text-[10px] text-brand-500 flex items-center gap-0.5">
            {t('execution.compact.showFullLog')}
            <svg className="w-3 h-3" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" /></svg>
          </span>
        </div>
      </div>
    </div>
  );
}

// ─── FullExecutionLog ─────────────────────────────────────────────────────────

interface RoundGroup {
  round: number;
  entries: ExecEntry[];
}

function groupByRound(entries: ExecutionStreamEntryUI[]): RoundGroup[] {
  const groups = new Map<number, ExecEntry[]>();
  for (const e of entries) {
    const round = e.executionRound ?? 1;
    if (!groups.has(round)) groups.set(round, []);
    const exec = streamEntryToExecEntry(e);
    if (exec) groups.get(round)!.push(exec);
  }
  return Array.from(groups.entries())
    .sort(([a], [b]) => a - b)
    .map(([round, entries]) => ({ round, entries }));
}

export interface FullExecutionLogProps {
  entries: ExecutionStreamEntryUI[];
  streamingText?: string;
  isActive: boolean;
  /** When omitted, the log is permanently expanded and no collapse toggle is shown. */
  onCollapse?: () => void;
  showRounds?: boolean;
  /** When true, disables internal max-height/scroll — parent handles scrolling */
  embedded?: boolean;
  /** Expand thinking rows (used while a reply is still streaming). */
  expandThinking?: boolean;
  /**
   * Hide per-tool Task/Requirement approval cards inside the timeline.
   * Use when the parent (chat bubble) already renders those cards once at the bottom.
   */
  hideApprovalCards?: boolean;
}

export function FullExecutionLog({ entries, streamingText, isActive, onCollapse, showRounds, embedded, expandThinking, hideApprovalCards }: FullExecutionLogProps) {
  const { t } = useTranslation('common');
  const scrollRef = useRef<HTMLDivElement>(null);
  const [expandedRounds, setExpandedRounds] = useState<Set<number>>(new Set());

  const rounds = groupByRound(entries);
  const hasMultipleRounds = showRounds && rounds.length > 1;

  useEffect(() => {
    if (rounds.length > 0) {
      setExpandedRounds(prev => {
        const next = new Set(prev);
        next.add(rounds[rounds.length - 1]!.round);
        return next;
      });
    }
  }, [rounds.length]);

  useEffect(() => {
    if (embedded || !scrollRef.current || !isActive) return;
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [entries.length, streamingText, isActive, embedded]);

  const toggleRound = (round: number) => {
    suppressVirtualScrollAdjust();
    setExpandedRounds(prev => {
      const next = new Set(prev);
      if (next.has(round)) next.delete(round);
      else next.add(round);
      return next;
    });
  };

  const allExec = hasMultipleRounds
    ? null
    : entries.map(streamEntryToExecEntry).filter((e): e is ExecEntry => e !== null);
  const filtered = allExec ? filterCompletedStarts(allExec) : null;

  return (
    <div className={`min-w-0 overflow-hidden ${embedded ? '' : 'rounded-lg border border-border-default bg-surface-primary/50'}`}>
      {onCollapse && (
        <div
          onClick={() => { suppressVirtualScrollAdjust(); onCollapse(); }}
          className={`flex items-center cursor-pointer hover:bg-surface-elevated/40 transition-colors ${
            embedded ? 'justify-end py-0.5' : 'justify-between px-3 py-1.5 border-b border-border-default'
          }`}
        >
          {!embedded && <span className="text-[10px] text-fg-tertiary font-medium uppercase tracking-wider">{t('execution.fullLog.title')}</span>}
          <span className="text-[10px] text-brand-500 flex items-center gap-0.5">
            {t('execution.fullLog.collapse')}
            <svg className="w-3 h-3 rotate-180" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" /></svg>
          </span>
        </div>
      )}

      <div ref={embedded ? undefined : scrollRef} className={`space-y-2.5 min-w-0 overflow-x-hidden ${embedded ? 'py-1' : 'px-3 py-2 max-h-[60vh] overflow-y-auto scrollbar-thin'}`}>
        {hasMultipleRounds ? (
          rounds.map(rg => {
            const isExpanded = expandedRounds.has(rg.round);
            const filteredEntries = filterCompletedStarts(rg.entries);
            const toolCount = rg.entries.filter(e => e.type === 'tool' && (e as any).info?.status !== 'running').length;
            return (
              <div key={rg.round} className="border border-border-default/50 rounded-lg mb-2 overflow-hidden">
                <button
                  onClick={() => toggleRound(rg.round)}
                  className="w-full flex items-center justify-between px-3 py-1.5 bg-surface-elevated/30 hover:bg-surface-elevated/50 transition-colors"
                >
                  <span className="text-xs text-fg-secondary font-medium">{t('execution.compact.round', { n: rg.round })}</span>
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-fg-tertiary">{t('execution.compact.toolsLine', { count: toolCount })}</span>
                    <svg className={`w-3 h-3 text-fg-tertiary transition-transform ${isExpanded ? 'rotate-180' : ''}`} viewBox="0 0 20 20" fill="currentColor">
                      <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
                    </svg>
                  </div>
                </button>
                {isExpanded && (
                  <div className="px-3 py-1.5 space-y-2.5">
                    {filteredEntries.map((entry, i) => (
                      <MemoExecEntryRow
                        key={i}
                        entry={entry}
                        showTime={false}
                        isLast={i === filteredEntries.length - 1}
                        defaultThinkingExpanded={!!expandThinking}
                        hideApprovalCards={hideApprovalCards}
                      />
                    ))}
                  </div>
                )}
              </div>
            );
          })
        ) : (
          filtered && filtered.map((entry, i) => (
            <MemoExecEntryRow
              key={i}
              entry={entry}
              showTime={false}
              isLast={i === filtered.length - 1}
              defaultThinkingExpanded={!!expandThinking}
              hideApprovalCards={hideApprovalCards}
            />
          ))
        )}

        {isActive && streamingText && <StreamingText content={streamingText} />}
        {isActive && !streamingText && <ThinkingDots />}
      </div>
    </div>
  );
}
