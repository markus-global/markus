import { useEffect, useState, useRef, useCallback, useMemo, lazy, Suspense, type ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { api, wsClient, hubApi, kebab } from '../api.ts';
import type { AgentDetail, AgentToolInfo, AgentMemorySummary, AgentHeartbeatInfo, TaskInfo, TaskLogEntry, AgentUsageInfo, ExternalAgentInfo, ActivitySummary, AgentActivityLogEntry, ActivityRecord, AgentActivityType, RoleUpdateStatus, AuthUser, DeliverableInfo } from '../api.ts';
import { navBus } from '../navBus.ts';
import { mailboxTypeIcon } from '../lib/mailboxTypeMeta.ts';
import { PAGE } from '../routes.ts';
import { ExecEntryRow, StreamingText, filterCompletedStarts, attachSubagentLogsToEntries, type ExecEntry, type ToolCallInfo, type ExecutionStreamEntryUI } from '../components/ExecutionTimeline.tsx';
import { PageLoading } from '../components/AsyncState.tsx';
import { AgentWaitPanel } from '../components/AgentWaitPanel.tsx';
import { taskLogToStreamEntry, activityLogToStreamEntry } from '../api.ts';
import { RunningWorkUnits } from '../components/RunningWorkUnits.tsx';
import { isActivityLive, liveRefSet } from '../lib/workUnitLiveness.ts';
import { resolveTokensToday, visibleStorageBuckets, storageBucketLabelKey, agentStatusPresentation, recentActivityRows, splitRecentActivity, RECENT_ACTIVITY_FETCH_LIMIT, OVERVIEW_SECTION_IDS, resolveOverviewSection, deliverableClickTarget, groupByEntity, workUnitEntityLabel, workUnitEntityIcon, withResidentLoopGroup, type OverviewSectionId } from '../lib/agentOverview.ts';
import { MAILBOX_STATUS_FILTERS, statusFilterParam } from '../lib/mailboxStatusFilters.ts';
import { MarkdownMessage } from '../components/MarkdownMessage.tsx';
import { LinkifiedText } from '../components/LinkifiedText.tsx';
import { useSwipeTabs } from '../hooks/useSwipeTabs.ts';
import { useIsMobile } from '../hooks/useIsMobile.ts';
import { Avatar } from '../components/Avatar.tsx';
import { ConfirmModal } from '../components/ConfirmModal.tsx';
import { friendlyAgentError, ProcessTimeline } from './ChatComponents.tsx';
import { DELIVERABLE_TYPE_META, DELIVERABLE_STATUS_META } from '../components/DeliverableDetailModal.tsx';
import { Icon, type IconName } from '../components/Icon.tsx';
import { getToolMeta } from '../components/execution-utils.ts';
import { categorizeTools } from '../lib/toolCategories.ts';
import { canCancelMailboxItem } from '../lib/mailboxCancelable.ts';
import { deriveMailboxRowDisplayStatus } from '../lib/mailboxRowDisplay.ts';
import { parseCommentSummary } from '../lib/mailboxCommentSummary.ts';
import { NamedIcon } from '../lib/namedIcons.tsx';
import { sliceNotebookForDisplay, formatNotebookAge, NOTEBOOK_DISPLAY_LIMIT } from '../lib/notebookDisplay.ts';
import { useLayout } from '../contexts/LayoutContext.tsx';
import { attentionStateLabel, processStatusLabel, taskStatusLabel } from '../lib/stateVocabulary.ts';
import { useReadResource } from '../hooks/useProfileReads.ts';
import { ReadErrorNotice } from '../components/ListState.tsx';

const LazyMarkdownMessage = lazy(() => import('../components/MarkdownMessage.tsx').then(m => ({ default: m.MarkdownMessage })));

interface Props { agentId: string; onBack: () => void; inline?: boolean; defaultTab?: ProfileTab; onSwipeBack?: () => void; highlightMailboxId?: string; authUser?: AuthUser; headless?: boolean; activeTab?: ProfileTab; initialSection?: OverviewSectionId }

/**
 * 日期格式化缓存。
 *
 * 工作记录右栏一次挂 60 张卡，每张每次渲染都要格式化 queuedAt / completedAt；
 * `toLocaleString()` 走 Intl，单次几十微秒，百次级就是明确的掉帧源。
 * 用 ISO 串做键缓存结果，渲染热路径上不再重复进 Intl。键数有界（= 历史条数），
 * 超过上限就清一次，避免无界增长。
 */
const _dtCache = new Map<string, string>();
const _tmCache = new Map<string, string>();
const _capCache = (m: Map<string, string>) => { if (m.size > 4000) m.clear(); };
export const fmtDateTime = (v?: string | null): string => {
  if (!v) return '';
  const hit = _dtCache.get(v);
  if (hit !== undefined) return hit;
  _capCache(_dtCache);
  const out = new Date(v).toLocaleString();
  _dtCache.set(v, out);
  return out;
};
export const fmtTime = (v?: string | null): string => {
  if (!v) return '';
  const hit = _tmCache.get(v);
  if (hit !== undefined) return hit;
  _capCache(_tmCache);
  const out = new Date(v).toLocaleTimeString();
  _tmCache.set(v, out);
  return out;
};

export type ProfileTab = 'overview' | 'mind' | 'files' | 'tools' | 'memory' | 'deliverables';

/**
 * 概览页分组标识（现在渲染为**子 tab**）。
 * 规范定义在 `lib/agentOverview.ts`（`OVERVIEW_SECTION_IDS` 与之同源），此处只转发，
 * 供 Team.tsx 沿用——避免「页面一份、测试一份」两处定义漂移。
 */
export type { OverviewSectionId };

/** 旧的 tab 标识 → 概览分组：历史深链（如 Work 页的 profileTab:'mind'）继续有效。 */
export const LEGACY_TAB_SECTION: Partial<Record<ProfileTab, OverviewSectionId>> = {
  mind: 'run',
  files: 'settings',
  tools: 'settings',
  memory: 'memory',
};

/**
 * Tab 栅只保留少数入口（聊天在主区，见 Team.tsx 的 AGENT_TABS）。
 *
 * 【为什么下面的四组不是「搬到概览」而是「收进概览」】砍 tab 本身不减少内容，
 * 只会把内容搬到一个更长的页面上——用户会从「选哪个 tab」变成「滚不完的一页」。
 * 所以原 mind / files / tools / memory 的正文没有堆在概览里，而是变成概览页里
 * **默认收起、展开才挂载**的折叠分组（见 OverviewTab 与 CollapsibleSection）。
 */
export const TAB_DEF: Array<{ key: ProfileTab; icon: IconName }> = [
  { key: 'overview', icon: 'eye' },
  { key: 'deliverables', icon: 'package' },
];

/**
 * "A resolved entity's `status`" labels now come from the shared vocabulary
 * (`lib/stateVocabulary.ts#taskStatusLabel`): a local map here was a second writer,
 * and it leaked `in_progress` verbatim when a key was missing.
 *
 * Label for a process status, delegated to the shared presentation table so this
 * page and the chat header badge cannot disagree about what "offline" means.
 *
 * The previous local map coloured `paused` (its dot map had the entry) but had no
 * label for it, so a paused agent would have rendered the raw English token
 * "paused" to the user.
 */
function agentRuntimeStatusLabel(status: string, t: TFunction): string {
  const { labelKey } = agentStatusPresentation(status);
  return labelKey ? t(labelKey) : status;
}

function fmtNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString();
}

export function AgentProfile({ agentId, onBack, inline, defaultTab, onSwipeBack, highlightMailboxId, authUser, headless, activeTab: externalTab, initialSection }: Props) {
  const { t } = useTranslation(['agent', 'common']);
  const isMobile = useIsMobile();
  const [agent, setAgent] = useState<AgentDetail | null>(null);
  const [notice, setNotice] = useState<{ title: string; message: string; variant?: 'primary' | 'danger' } | null>(null);
  const [tab, setTab] = useState<ProfileTab>(defaultTab ?? 'overview');
  const effectiveTab = headless && externalTab ? externalTab : tab;
  const [externalInfo, setExternalInfo] = useState<ExternalAgentInfo | null>(null);
  const tabs = useMemo(() => TAB_DEF.map(tabDef => ({ ...tabDef, label: t(`agent:tabs.${tabDef.key}`) })), [t]);
  const profileTabsList = useMemo(() => tabs.map(tabRow => ({ id: tabRow.key })), [tabs]);
  const swipeOpts = useMemo(() => ({ onSwipeOutLeft: onSwipeBack }), [onSwipeBack]);
  const profileSwipe = useSwipeTabs(profileTabsList, tab, setTab, swipeOpts);
  const tabBarRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const bar = tabBarRef.current;
    if (!bar) return;
    const active = bar.querySelector('[data-active="true"]') as HTMLElement | null;
    active?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
  }, [tab]);

  const reload = useCallback(() => { api.agents.get(agentId).then(setAgent).catch(() => {}); }, [agentId]);

  useEffect(() => {
    setTab(defaultTab ?? 'overview');
    setExternalInfo(null);
    reload();
    api.externalAgents.list().then(d => {
      const match = d.agents.find(ea => ea.markusAgentId === agentId);
      setExternalInfo(match ?? null);
    }).catch(() => {});
    const unsub = wsClient.on('agent:update', (evt) => {
      if ((evt.payload as Record<string, string>).agentId === agentId) reload();
    });
    return unsub;
  }, [agentId, reload]);

  if (!agent) return <PageLoading label={t('agent:profilePage.loadingAgent')} />;

  const statusDot = agentStatusPresentation(agent.state.status).dotClass;
  const canManageAgents = authUser?.role === 'owner' || authUser?.role === 'admin';
  // 「概览」与「心智」各自只渲染自己那一段。两者曾经被同一个条件一起渲染（根源是
  // mind 从未出现在 TAB_DEF / AGENT_TABS 里），结果概览页上出现两颗停止按钮、
  // 两个「空闲」。外部（网关）Agent 没有 mailbox/注意力循环，只有概览。
  //
  // 概览吸收了原 mind / files / tools / memory 四个 tab 的正文。旧深链（Work 页的
  // profileTab:'mind' 等）依然有效：落到概览，并自动展开对应分组。
  const sectionForTab = (tabId: ProfileTab): OverviewSectionId | undefined =>
    initialSection ?? LEGACY_TAB_SECTION[tabId];
  const bodyTabFor = (tabId: ProfileTab): ProfileTab =>
    externalInfo || LEGACY_TAB_SECTION[tabId] ? 'overview' : tabId;
  // 内联（非 headless）页自带的 tab 栅也会传入 defaultTab，同样需要归一。
  const localLegacySection = LEGACY_TAB_SECTION[tab];

  if (headless) {
    return (
      <div className="flex-1 overflow-y-auto bg-surface-primary">
        <div className="p-5">
          {bodyTabFor(effectiveTab) === 'overview' && (
            <OverviewTab agent={agent} externalInfo={externalInfo} t={t} canManageAgents={canManageAgents} highlightMailboxId={highlightMailboxId} initialSection={sectionForTab(effectiveTab)} />
          )}
          {bodyTabFor(effectiveTab) === 'deliverables' && <DeliverablesTab agentId={agentId} />}
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto bg-surface-primary">
      <div className="px-5 py-3.5 bg-surface-secondary sticky top-0 z-10">
        <div className="flex items-center gap-3">
          <Avatar name={agent.name} avatarUrl={agent.avatarUrl} size={40} className="rounded-xl" />
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-base font-semibold">{agent.name}</h2>
              <span className={`w-2 h-2 rounded-full ${statusDot}`} />
              <span className="text-xs text-fg-tertiary">{agentRuntimeStatusLabel(agent.state.status, t)}</span>
              {externalInfo && <span className="px-1.5 py-0.5 text-[10px] bg-brand-500/15 text-brand-500 rounded font-medium">{t('agent:profilePage.badges.external')}</span>}
              {agent.agentRole === 'manager' && <span className="px-1.5 py-0.5 text-[10px] bg-amber-500/15 text-amber-600 rounded font-medium">{t('agent:profilePage.badges.manager')}</span>}
            </div>
            <div className="text-xs text-fg-tertiary truncate">{agent.role}{agent.roleDescription ? ` — ${agent.roleDescription}` : ''}</div>
          </div>
          <div className="flex gap-1.5 shrink-0">
            {!inline && <button onClick={() => navBus.navigate(PAGE.TEAM, { agentId })} className="px-3 py-1.5 text-xs bg-brand-600 hover:bg-brand-500 text-on-brand rounded-lg transition-colors flex items-center gap-1"><span>◈</span> {t('agent:profilePage.chat')}</button>}
            {canManageAgents && (
            <button onClick={async () => {
              if (!agent) return;
              try {
                const { filesMap } = await api.agents.getFilesMap(agentId);
                const config = {
                  type: 'agent' as const,
                  name: kebab(agent.name, agent.name),
                  displayName: agent.name,
                  version: '1.0.0',
                  description: agent.roleDescription ?? agent.role,
                  author: '',
                  category: 'general',
                  tags: [] as string[],
                  agent: { roleName: agent.role, agentRole: agent.agentRole as 'manager' | 'worker' },
                  dependencies: { skills: agent.skills ?? [] },
                };
                await hubApi.publishViaProxy({ itemType: 'agent', name: agent.name, description: config.description, category: 'general', config, files: filesMap });
                setNotice({ title: t('agent:profilePage.hub'), message: t('agent:profilePage.publishSuccess', { name: agent.name }), variant: 'primary' });
              } catch (e) {
                setNotice({ title: t('agent:profilePage.hub'), message: t('agent:profilePage.publishFailed', { error: String(e) }), variant: 'danger' });
              }
            }} className="px-3 py-1.5 text-xs bg-green-600 hover:bg-green-500 text-white rounded-lg transition-colors flex items-center gap-1" title={t('agent:profilePage.publishTitle')}><span>↑</span> {t('agent:profilePage.hub')}</button>
            )}
            {inline && <button onClick={onBack} className="p-1.5 text-fg-tertiary hover:text-fg-secondary text-lg leading-none">×</button>}
          </div>
        </div>
        <div ref={tabBarRef} className="flex gap-1 mt-3 -mb-[1px] overflow-x-auto scrollbar-hide">
          {tabs.filter(tabRow => !externalInfo || tabRow.key === 'overview').map(tabRow => (
            <button key={tabRow.key} onClick={() => setTab(tabRow.key)} data-active={tab === tabRow.key}
              className={`px-3 py-1.5 text-xs rounded-t-lg border border-b-0 transition-colors whitespace-nowrap ${
                tab === tabRow.key ? 'bg-surface-primary text-fg-primary border-border-default' : 'text-fg-tertiary border-transparent hover:text-fg-secondary hover:bg-surface-elevated/50'
              }`}
            ><span className="mr-1"><Icon name={tabRow.icon} size={12} /></span>{tabRow.label}</button>
          ))}
        </div>
      </div>
      <div className="p-5" onTouchStart={isMobile ? profileSwipe.onTouchStart : undefined} onTouchEnd={isMobile ? profileSwipe.onTouchEnd : undefined}>
        {bodyTabFor(tab) === 'overview' && (
          <OverviewTab agent={agent} externalInfo={externalInfo} t={t} canManageAgents={canManageAgents} highlightMailboxId={highlightMailboxId} initialSection={initialSection ?? localLegacySection} />
        )}
        {bodyTabFor(tab) === 'deliverables' && <DeliverablesTab agentId={agentId} />}
      </div>
      {notice && (
        <ConfirmModal
          alertOnly
          variant={notice.variant ?? 'primary'}
          title={notice.title}
          message={notice.message}
          onConfirm={() => setNotice(null)}
          onCancel={() => setNotice(null)}
        />
      )}
    </div>
  );
}

// ─── Overview Tab ────────────────────────────────────────────────────────────

// ─── Overview section shell (sub-tabs) ───────────────────────────────────────

/**
 * 概览分组的子 tab 栏。
 *
 * 【为什么从「折叠块」改成「子 tab」】折叠块要求「展开 A → 看完 → 收起 A → 向下滚很远
 * → 展开 B」。分组越多越痛：看第二组之前先要做两次无意义操作，滚动位置还得重新找。
 * 子 tab 让每一组都在一次点击之外，且当前组永远出现在同一个位置。
 *
 * 【内容区依然「只挂载当前组」】被收进来的四组（心智 / 文件 / 能力 / 记忆）各自都会发
 * 请求。若六组全部挂载、只用 CSS 隐藏，打开概览就等于同时打六组接口——那就把
 * 「入口太多」换成了「页面卡」。所以只有 `section` 选中的那一组会被渲染。
 *
 * 窄屏横向滚动、不换行：行数固定，切换时内容区的位置才不会跳。
 */
function OverviewSectionTabs({ section, onChange, t }: {
  section: OverviewSectionId; onChange: (id: OverviewSectionId) => void; t: TFunction;
}) {
  return (
    <div
      role="tablist"
      className="flex border-b border-border-default overflow-x-auto scrollbar-hide"
      // 窄屏下这一栏要能横向滑动；而它位于「整页切 tab」滑动容器的内部，手势会冒泡上去
      // ——于是想滑 tab 栅时会跳到「产出」。拦在这里：栅自己滚，页面不切。
      onTouchStart={e => e.stopPropagation()}
      onTouchEnd={e => e.stopPropagation()}
    >
      {OVERVIEW_SECTION_IDS.map(id => {
        const active = id === section;
        const hint = t(`agent:profilePage.overview.sections.${id}.hint`, { defaultValue: '' });
        return (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={active}
            title={hint || undefined}
            onClick={() => onChange(id)}
            className={`px-3 py-2 text-xs whitespace-nowrap border-b-2 transition-colors cursor-pointer ${
              active
                ? 'border-brand-500 text-fg-primary font-medium'
                : 'border-transparent text-fg-tertiary hover:text-fg-secondary'
            }`}
          >
            {t(`agent:profilePage.overview.sections.${id}.title`)}
          </button>
        );
      })}
    </div>
  );
}

/** 子 tab 的内容容器：六组共用同一外壳，保证切换时内容区位置不跳。 */
function SectionPanel({ children }: { children: React.ReactNode }) {
  return (
    <div role="tabpanel" className="border border-border-default rounded-xl bg-surface-elevated/30 p-4">
      {children}
    </div>
  );
}

/** 单条活动（心跳 / A2A 共用）。两个列表原先各自烤了一份完全一样的行标记。 */
function ActivityRow({ agentId, act, dotClass, expanded, onToggle }: {
  agentId: string; act: ActivityRecord; dotClass: string; expanded: boolean; onToggle: () => void;
}) {
  return (
    <div>
      <button
        onClick={onToggle}
        className="w-full flex items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-surface-elevated/40 cursor-pointer"
      >
        <span className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`} />
        <span className="text-xs text-fg-secondary flex-1 truncate">{act.label}</span>
        <span className="text-[10px] text-fg-tertiary shrink-0">{new Date(act.startedAt).toLocaleString()}</span>
        <span className="text-fg-tertiary text-[10px]">{expanded ? '▲' : '▼'}</span>
      </button>
      {expanded && (
        <div className="border-t border-border-default/60 bg-surface-primary/40">
          <ActivityLog agentId={agentId} activityId={act.id} />
        </div>
      )}
    </div>
  );
}

function OverviewTab({ agent, externalInfo, t, canManageAgents, highlightMailboxId, initialSection }: { agent: AgentDetail; externalInfo?: ExternalAgentInfo | null; t: TFunction; canManageAgents: boolean; highlightMailboxId?: string; initialSection?: OverviewSectionId }) {
  const [usageInfo, setUsageInfo] = useState<AgentUsageInfo | null>(null);
  // 持久化活动历史（SQLite），不是内存里的「此刻在跑」。类型见 api.ts 的 ActivityRecord。
  const [recentActivities, setRecentActivities] = useState<ActivityRecord[]>([]);
  const [expandedActivityId, setExpandedActivityId] = useState<string | null>(null);
  const [agentStorage, setAgentStorage] = useState<{ size: number; subItems: Array<{ name: string; size: number }>; depthLimited: boolean } | null>(null);
  const [agentDataDir, setAgentDataDir] = useState('');
  const [activeTasks, setActiveTasks] = useState<TaskInfo[]>([]);
  // 排队消息数（mailbox 待处理）——用于 working 但无执行中任务时说明「在哪忙」
  const [queuedCount, setQueuedCount] = useState(0);
  // 懒加载分组的加载态：避免在请求进行中短暂闪出「暂无数据」的误导空态。
  const [loadingStorage, setLoadingStorage] = useState(false);
  const [loadingActivities, setLoadingActivities] = useState(false);

  // 概览子 tab（原先是折叠块）。落组规则见 resolveOverviewSection：
  // highlightMailboxId 优先（它指向的 mailbox 项只存在于「运行与注意力」），
  // 其次旧深链的 initialSection（profileTab:'mind' 等），否则第一组。
  const [section, setSection] = useState<OverviewSectionId>(
    () => resolveOverviewSection(initialSection, highlightMailboxId),
  );
  // 组件已挂载后再跳同一个入口（例如从 Work 页再次点「查看心智」）也要切过去，
  // 否则第二次点击不会有任何反应——这正是旧实现 defaultOpen 只在挂载时生效的毛病。
  useEffect(() => {
    setSection(resolveOverviewSection(initialSection, highlightMailboxId));
  }, [initialSection, highlightMailboxId]);

  // `agent.state.activeTaskIds` 每次 reload 都是新数组，直接把它当依赖会让这个
  // effect（内含若干请求）在每次父组件重渲染时重跑。按内容做 key。
  const activeTaskIdsKey = (agent.state.activeTaskIds ?? []).join(',');

  // 立即可见的数据（都很快）：用量计数器、在跑的任务、mailbox 排队数。
  // 与下面两个「重活」分开，好让概览一打开就出内容。
  useEffect(() => {
    api.usage.agents().then(d => {
      const info = d.agents.find(a => a.agentId === agent.id);
      if (info) setUsageInfo(info);
    }).catch(() => {});
    if (agent.state.activeTaskIds?.length) {
      api.tasks.list({ assignedAgentId: agent.id }).then(d => {
        setActiveTasks(d.tasks.filter(t => agent.state.activeTaskIds?.includes(t.id)));
      }).catch(() => {});
    }
    // 忙碌但无执行中任务时，显示 mailbox 排队情况（深度分拣/处理消息中）
    api.agents.getMailbox(agent.id, { limit: 1 }).then(mb => {
      setQueuedCount(mb.queued?.length ?? 0);
    }).catch(() => {});
  }, [agent.id, activeTaskIdsKey, agent.state.status]);

  // 【为什么是「按需读取」而不是进组就拉】旧版本组开就调 `/api/system/storage`，
  // 它会遍历整个数据目录（每个 agent 都扫一遍，实测 1.4s / 60KB+），而这里只用一个
  // agent 的数字。改成用户点了「查看磁盘占用」才读、且只读该 agent 的目录。
  const loadAgentStorage = useCallback(async () => {
    if (loadingStorage) return;
    setLoadingStorage(true);
    try {
      const info = await api.agents.storage(agent.id);
      setAgentDataDir(info.dataDir);
      setAgentStorage({ size: info.size, subItems: info.subItems ?? [], depthLimited: info.depthLimited });
    } catch { /* 读不到就不展示数字，不弹错 */ }
    finally { setLoadingStorage(false); }
  }, [agent.id, loadingStorage]);

  // 【为什么懒加载到「最近活动」分组才拉】这是**持久化**活动历史（agent_activities
  // 表，可能上百条、几十 KB），同样只有「最近活动」分组渲染它。
  // 【为什么不用 /recent-activities】该接口返回的是 liveActivities()——内存中
  // 「此刻正在执行」的活动。它没有历史：agent 一空闲就返回空数组，于是标题写着
  // 「最近活动」的卡片只在 agent 正在干活时才有内容。持久化历史一直在写
  // （agent_activities 表），只是从来没被这个面板读过。
  useEffect(() => {
    if (section !== 'run') return;
    let cancelled = false;
    setLoadingActivities(true);
    api.agents.getActivities(agent.id, { limit: RECENT_ACTIVITY_FETCH_LIMIT })
      .then(d => { if (!cancelled) setRecentActivities(d.activities); })
      .catch(() => {})
      .finally(() => { if (!cancelled) setLoadingActivities(false); });
    return () => { cancelled = true; };
  }, [section, agent.id]);

  // 同一页面的「在跑」集合：只读 work_units（与 RunningWorkUnits 同一个权威）。

  const GATEWAY_ENDPOINTS = useMemo(() => [
    { method: 'POST' as const, path: '/api/gateway/sync', desc: t('agent:profilePage.gateway.sync') },
    { method: 'GET' as const, path: '/api/gateway/manual', desc: t('agent:profilePage.gateway.manual') },
    { method: 'GET' as const, path: '/api/gateway/team', desc: t('agent:profilePage.gateway.team') },
    { method: 'GET' as const, path: '/api/gateway/projects', desc: t('agent:profilePage.gateway.projects') },
    { method: 'GET' as const, path: '/api/gateway/requirements', desc: t('agent:profilePage.gateway.requirements') },
  ], [t]);
  const SYNC_CONTEXT_FIELDS = useMemo(() => [
    { field: 'assignedTasks', desc: t('agent:profilePage.syncContext.assignedTasks') },
    { field: 'inboxMessages', desc: t('agent:profilePage.syncContext.inboxMessages') },
    { field: 'teamContext', desc: t('agent:profilePage.syncContext.teamContext') },
    { field: 'projectContext', desc: t('agent:profilePage.syncContext.projectContext') },
  ], [t]);

  if (externalInfo) {
    return (
      <div className="space-y-4">
        <Card title={t('agent:profilePage.overview.identity')}>
          <div className="grid grid-cols-2 gap-x-6 gap-y-3">
            <KV label={t('agent:profilePage.overview.labels.name')}>{agent.name}</KV>
            <KV label={t('agent:profilePage.overview.labels.agentRole')}>
              <span className={agent.agentRole === 'manager' ? 'text-amber-600' : 'text-blue-600'}>{agent.agentRole === 'manager' ? t('agent:profilePage.roles.managerDisplay') : t('agent:profilePage.roles.workerDisplay')}</span>
            </KV>
            <KV label={t('agent:profilePage.overview.labels.roleTemplate')}>{agent.role}</KV>
            <KV label={t('agent:profilePage.overview.labels.markusAgentId')} mono>{agent.id}</KV>
            <KV label={t('agent:profilePage.overview.labels.organization')}>{agent.config?.orgId ?? 'default'}</KV>
            <KV label={t('agent:profilePage.overview.labels.created')}>{agent.config?.createdAt ? new Date(agent.config.createdAt).toLocaleDateString() : t('agent:profilePage.emDash')}</KV>
          </div>
        </Card>

        <Card title={t('agent:profilePage.overview.connectionStatus')}>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5">
            <StatBox label={t('agent:profilePage.overview.labels.connection')} value={processStatusLabel(externalInfo.connected ? 'online' : 'offline', t)} color={externalInfo.connected ? 'green' : 'gray'} />
            <StatBox label={t('agent:profilePage.overview.labels.platform')} value={t('agent:profilePage.overview.openClaw')} />
            <StatBox label={t('agent:profilePage.overview.labels.activeTasks')} value={String(agent.state.activeTaskIds?.length ?? 0)} />
            <StatBox label={t('agent:profilePage.overview.labels.lastSync')} value={externalInfo.lastHeartbeat ? new Date(externalInfo.lastHeartbeat).toLocaleTimeString() : t('agent:profilePage.never')} />
          </div>
        </Card>

        <Card title={t('agent:profilePage.overview.externalAgentDetails')}>
          <div className="grid grid-cols-2 gap-x-6 gap-y-3">
            <KV label={t('agent:profilePage.overview.labels.externalAgentId')} mono>{externalInfo.externalAgentId}</KV>
            <KV label={t('agent:profilePage.overview.labels.registered')}>{new Date(externalInfo.registeredAt).toLocaleString()}</KV>
            <KV label={t('agent:profilePage.overview.labels.capabilities')}>{externalInfo.capabilities.length > 0 ? externalInfo.capabilities.join(', ') : t('agent:profilePage.overview.noneDeclared')}</KV>
            <KV label={t('agent:profilePage.overview.labels.lastHeartbeat')}>{externalInfo.lastHeartbeat ? new Date(externalInfo.lastHeartbeat).toLocaleString() : t('agent:profilePage.never')}</KV>
          </div>
        </Card>

        <Card title={t('agent:profilePage.overview.syncContextTitle')}>
          <div className="space-y-1.5">
            {SYNC_CONTEXT_FIELDS.map(f => (
              <div key={f.field} className="flex items-start gap-2.5 px-3 py-2 rounded-lg bg-surface-elevated">
                <span className="font-mono text-[10px] text-brand-500 shrink-0 pt-0.5">{f.field}</span>
                <span className="text-[10px] text-fg-tertiary">{f.desc}</span>
              </div>
            ))}
          </div>
        </Card>

        <Card title={t('agent:profilePage.overview.gatewayEndpoints')}>
          <div className="space-y-1.5">
            {GATEWAY_ENDPOINTS.map(ep => (
              <div key={ep.path} className="flex items-start gap-2.5 px-3 py-2 rounded-lg bg-surface-elevated">
                <span className={`text-[10px] font-semibold shrink-0 pt-0.5 ${ep.method === 'POST' ? 'text-amber-600' : 'text-green-600'}`}>{ep.method}</span>
                <span className="font-mono text-[10px] text-fg-secondary shrink-0 pt-0.5">{ep.path}</span>
                <span className="text-[10px] text-fg-tertiary ml-auto">{ep.desc}</span>
              </div>
            ))}
          </div>
        </Card>

      </div>
    );
  }

  // 活动列表来自持久化历史（服务端按 started_at DESC 返回）。分组规则见
  // splitRecentActivity——A2A 组只认 'a2a'，不认 'chat'（后者是人类会话，
  // 在「聊天」tab 里有完整历史）。recentActivityRows 再统一排序 + 截断。
  const { heartbeats: heartbeatRows, comms: commRows } = splitRecentActivity(recentActivities);
  const heartbeats = recentActivityRows(heartbeatRows);
  const comms = recentActivityRows(commRows);
  const activeN = agent.state.activeTaskIds?.length ?? 0;
  // 列表只显示前几条（OVERVIEW_ACTIVITY_LIMIT），所以「共多少次」要单独给出来，
  // 否则看到 5 行会以为只有 5 次。
  // 计数是「窗口内」的条数，不是全历史总数——所以先把窗口说清楚，否则 N 会被
  // 读成「这个 agent 一共跑过 N 次」。
  const recentCaption = [
    recentActivities.length > 0 ? t('agent:profilePage.overview.recentWindow', { count: recentActivities.length }) : null,
    heartbeats.total > 0 ? t('agent:profilePage.overview.heartbeatRuns', { count: heartbeats.total }) : null,
    comms.total > 0 ? t('agent:profilePage.overview.a2aRuns', { count: comms.total }) : null,
  ].filter(Boolean).join(' · ');

  return (
    <div className="space-y-4">
      {/* Compact identity row */}
      <div className="bg-surface-elevated rounded-xl px-4 py-3 flex flex-wrap items-center gap-x-5 gap-y-1.5">
        <KV label={t('agent:profilePage.overview.labels.roleTemplate')}>{agent.role}</KV>
        <KV label={t('agent:profilePage.overview.labels.agentRole')}>
          <span className={agent.agentRole === 'manager' ? 'text-amber-600' : 'text-blue-600'}>{agent.agentRole === 'manager' ? t('agent:profilePage.roles.managerDisplay') : t('agent:profilePage.roles.workerDisplay')}</span>
        </KV>
        <KV label={t('agent:profilePage.overview.labels.agentId')} mono>{agent.id}</KV>
        <KV label={t('agent:profilePage.overview.labels.model')}>
          {agent.effectiveModel?.model
            ? <span className="inline-flex items-center gap-1.5">
                <span className="font-mono">{agent.effectiveModel.model}</span>
                {agent.config?.llmConfig?.modelMode === 'custom' && agent.effectiveModel.source !== 'override'
                  ? <span className="px-1.5 py-0.5 text-[10px] bg-brand-500/15 text-brand-500 rounded font-medium">{t('agent:profilePage.overview.labels.badgeAgentModel')}</span>
                  : agent.effectiveModel.source === 'override'
                    ? <span className="px-1.5 py-0.5 text-[10px] bg-amber-500/15 text-amber-600 rounded font-medium">{t('agent:profilePage.overview.labels.badgeSessionModel')}</span>
                    : null}
              </span>
            : <span className="text-fg-tertiary">{t('agent:profilePage.overview.labels.followsGlobal')}</span>}
        </KV>
        {/* 「今日 token」与创建时间同一行：两者都是「这个 agent 是谁 / 今天干了多少」的
            身份级事实。原先它躲在下面那张「运行时」卡里，读的时候要跨两处对眼神。
            【为什么用 KV 而不是 StatBox】这一行是「标签在上/值在下」的身份信息流，
            StatBox 是「大数字在前/小标签在后」的计数器语法 —— 两种语法混在同一行里，
            读者会以为 token 是另一个层级的对象。同一行只能有一种排版语法。 */}
        <KV label={t('agent:profilePage.overview.labels.tokensToday')}>{fmtNum(resolveTokensToday(usageInfo, agent.state.tokensUsedToday))}</KV>
        <KV label={t('agent:profilePage.overview.labels.created')}>{agent.config?.createdAt ? new Date(agent.config.createdAt).toLocaleDateString() : t('agent:profilePage.emDash')}</KV>
      </div>

      {/* 运行时异常/进行中横幅。
          【为什么这里没有统计行】「今日 token」已上移到顶部身份行；「进行中任务」计数与
          启停按钮已按 Owner 要求移除（启停仍可在团队侧栏 / 团队详情面板操作，行为未删）。
          剩下的两个块只在**真有事**时才出现，所以外层卡片也一起条件渲染 —— 否则页面会
          多出一个只有 padding 的空盒子。 */}
      {/* R9-3 等待呈现：agent 说「在等」时，界面必须能回答「在等什么、最迟什么时候回来」；
          无截止时间的等待在此标红为「无限期等待」，不显示成普通空闲。 */}
      {agent.runtime?.wait && (
        <div className="bg-surface-elevated rounded-xl px-4 py-3">
          <AgentWaitPanel wait={agent.runtime.wait} records={agent.waits} />
        </div>
      )}

      {(agent.state.status === 'error' || (agent.state.status === 'working' && (activeN > 0 || queuedCount > 0 || agent.runtime?.activityLabel))) && (
      <div className="bg-surface-elevated rounded-xl px-4 py-3 space-y-3">
        {agent.state.status === 'error' && (
          <div className="bg-red-500/10 border border-red-500/20 rounded-lg p-3">
            <div className="flex items-center gap-2 mb-1">
              <span className="text-xs font-medium text-red-500">{t('agent:profilePage.overview.errorDetails')}</span>
              {agent.state.lastErrorAt && <span className="text-[10px] text-red-500/50 ml-auto">{new Date(agent.state.lastErrorAt).toLocaleString()}</span>}
            </div>
            <pre className="text-[11px] text-red-500/80 leading-relaxed whitespace-pre-wrap break-all font-mono bg-red-500/5 rounded p-2">
              <LinkifiedText text={friendlyAgentError(agent.state.lastError, t) || agent.state.lastError || t('agent:profilePage.overview.errorFallback')} />
            </pre>
          </div>
        )}

        {agent.state.status === 'working' && (activeN > 0 || queuedCount > 0 || agent.runtime?.activityLabel) && (
          <div className="bg-brand-500/10 border border-brand-500/20 rounded-lg p-2.5">
            <div className="space-y-1.5">
              {agent.runtime?.activityLabel && (
                <div className="flex items-center gap-2 text-[11px]">
                  <span className="w-1.5 h-1.5 rounded-full bg-brand-400 animate-pulse shrink-0" />
                  <span className="text-fg-secondary truncate flex-1">{agent.runtime.activityLabel}</span>
                  {agent.runtime.activityType && (
                    <span className="text-fg-tertiary capitalize shrink-0">{agent.runtime.activityType}</span>
                  )}
                </div>
              )}
              {activeTasks.map(task => (
                <div key={task.id} className="flex items-center gap-2 text-[11px]">
                  <span className="w-1.5 h-1.5 rounded-full bg-brand-400 animate-pulse shrink-0" />
                  <span className="text-fg-secondary truncate flex-1">{task.title}</span>
                  <span className="text-fg-tertiary capitalize shrink-0">{taskStatusLabel(task.status, t, task.blockedReason)}</span>
                </div>
              ))}
              {queuedCount > 0 && (
                <div className="flex items-center gap-2 text-[11px]">
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0" />
                  <span className="text-fg-secondary flex-1">{t('agent:profilePage.overview.mailboxQueued', { count: queuedCount })}</span>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
      )}

      {/* 概览分组改成了子 tab：切组只有一次点击，不需要「收起上一组 → 向下滚很远」。 */}
      <OverviewSectionTabs section={section} onChange={setSection} t={t} />

      {section === 'settings' && (
        <SectionPanel>
          <FilesTab agentId={agent.id} />
        </SectionPanel>
      )}

      {section === 'settings' && (
        <SectionPanel>
          {/* 用量 / 磁盘 / 清理。
              【为什么重排】旧版是一排平铺 StatBox：累计 token、请求数、工具调用、总占用、
              6 个目录桶 —— 不同量纲、不同来源、没有分组，而且**一进这组就去扫整个数据目录**
              （`/api/system/storage` 遍历每个 agent，实测 1.4s / 60KB+）。现在：
              · 只回答两个问题：「用了多少（累计）」「占了多少磁盘」；
              · 磁盘改为**按需**读单个 agent 的目录（`/agents/:id/storage`，O(1 个 agent)），
                默认不发起请求；
              · 桶数量降到 4 个，其余合一行（数据不丢，只是不抢位置）。 */}
          <div className="space-y-3">
            <div className="space-y-1">
              <p className="text-[10px] text-fg-tertiary">{t('agent:profilePage.overview.lifetimeCaption')}</p>
              {usageInfo ? (
                <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5">
                  <StatBox label={t('agent:profilePage.overview.labels.totalTokens')} value={fmtNum(usageInfo.totalTokens)} />
                  <StatBox label={t('agent:profilePage.overview.labels.requests')} value={String(usageInfo.requestCount)} />
                  <StatBox label={t('agent:profilePage.overview.labels.toolCalls')} value={String(usageInfo.toolCalls)} />
                </div>
              ) : (
                <p className="text-xs text-fg-tertiary">{t('agent:profilePage.overview.sections.usage.empty')}</p>
              )}
            </div>

            <div className="border-t border-border-subtle pt-2 space-y-1">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <span className="text-[10px] text-fg-tertiary">{t('agent:profilePage.overview.storageLabel', '磁盘占用')}</span>
                {agentStorage ? (
                  <>
                    <StatBox label={t('agent:profilePage.overview.storage')} value={fmtBytesLocal(agentStorage.size)} />
                    {visibleStorageBuckets(agentStorage.subItems).slice(0, 4).map(sub => {
                      const labelKey = storageBucketLabelKey(sub.name);
                      return <StatBox key={sub.name} label={labelKey ? t(labelKey) : sub.name} value={fmtBytesLocal(sub.size)} />;
                    })}
                    {visibleStorageBuckets(agentStorage.subItems).length > 4 && (
                      <span className="text-[10px] text-fg-tertiary">
                        {t('agent:profilePage.overview.storageMore', {
                          count: visibleStorageBuckets(agentStorage.subItems).length - 4,
                          size: fmtBytesLocal(visibleStorageBuckets(agentStorage.subItems).slice(4).reduce((n, b) => n + b.size, 0)),
                        })}
                      </span>
                    )}
                    <button onClick={() => void api.system.openPath(agentDataDir)}
                      className="text-[10px] text-fg-tertiary hover:text-fg-secondary">{t('agent:profilePage.overview.openFolder')} →</button>
                  </>
                ) : (
                  <button
                    onClick={() => { void loadAgentStorage(); }}
                    disabled={loadingStorage}
                    className="text-[11px] px-2 py-1 rounded border border-border-default text-fg-secondary hover:text-fg-primary hover:border-brand-500/40 disabled:opacity-50"
                  >
                    {loadingStorage ? t('agent:profilePage.overview.storageLoading', '读取中…') : t('agent:profilePage.overview.storageScanBtn', '查看磁盘占用')}
                  </button>
                )}
              </div>
              {agentStorage?.depthLimited && (
                // 目录遍历有深度上限（无上限的全量遍历在本机要 60s 以上），
                // 所以这是下界而非精确值。与其把有上限的估算当精确数字展示，
                // 不如说明它是什么。
                <p className="text-[10px] text-fg-tertiary">{t('agent:profilePage.overview.storageDepthLimited')}</p>
              )}
            </div>

            {/* 【为什么是「跳转 + 预填」而不是直接发指令】清理是**不可逆**的（删掉的东西不会回来），
                所以发送权归用户；Agent 拿到需求后先列清单，拿不准先问人。 */}
            <div className="border-t border-border-subtle pt-2 space-y-1">
              <button
                type="button"
                onClick={() => navBus.navigate(PAGE.TEAM, {
                  agentId: agent.id,
                  preferMain: '1',
                  prefillMessage: t('agent:profilePage.overview.cleanupPrefill', {
                    name: agent.name,
                    defaultValue: '请检查你自己的数据（工作区、日志、会话历史、记忆归档），列出一份「可以安全清理」的清单与理由。\n不确定的项先问我，不要自行删除；我确认后你再动手。',
                  }),
                })}
                className="text-[11px] px-2 py-1 rounded border border-border-default text-fg-secondary hover:text-fg-primary hover:border-brand-500/40"
              >
                {t('agent:profilePage.overview.cleanupCta', '让 Agent 清理数据')}
              </button>
              <p className="text-[10px] text-fg-tertiary">
                {t('agent:profilePage.overview.cleanupHint', '会在聊天里预填指令，发送与否由你决定；Agent 拿不准时会先问你。')}
              </p>
            </div>
          </div>
        </SectionPanel>
      )}

      {/* 概览组：只回答「现在在做什么 / 有没有卡住」+ 工作记录。
          「在跑什么」那块（work unit 计数）已删：它只能回答「它在跑」——用户本来就知道。 */}
      {section === 'run' && (
        <SectionPanel>
          <MindTab agentId={agent.id} highlightId={highlightMailboxId} agentStatus={agent.state.status} canManageAgents={canManageAgents} />
        </SectionPanel>
      )}

      {/* 「最近心跳 + 最近活动流」已删（2026-11-16）：
          § 主动 Agent 会自己 rest / 自己醒，心跳是旧调度器时代的产物；
          § 那 5 条心跳里 4 条是 `Heartbeat check-in (idle skip)`（空转）；
          § 5 条 A2A 只有「某人说过话 + 时间」，没有一个字的摘要。
          结论：它不提供信息，只提供行数。真正的「发生了什么」在下方工作记录里。 */}
      {/* ── 其余四组收进概览后依然「只挂载当前组」：它们各自都会发请求，若六组全部挂载、
          只用 CSS 隐藏，打开概览就等于同时打六组接口——那就把「入口太多」换成了
          「页面卡」。 */}
      {/* C8-E：「在跑」只读 work_units —— 不读 activity，也不读内存注册表。 */}
      {/* 能力：合并进设置页底部，**默认收起**——193 个工具/46 个技能是「查」而不是「看」的东西。 */}
      {section === 'settings' && (
        <details className="mt-4 border border-border-default rounded-xl bg-surface-elevated/30">
          <summary className="cursor-pointer px-4 py-3 text-xs font-medium text-fg-secondary select-none">
            {t('agent:profilePage.overview.capabilityCollapsed', '能力（工具与技能）— 点开查看')}
          </summary>
          <div className="px-4 pb-4">
            <CapabilitiesTab tools={agent.tools ?? []} agent={agent} />
          </div>
        </details>
      )}

      {section === 'memory' && (
        <SectionPanel>
          <MemoryTab agentId={agent.id} />
        </SectionPanel>
      )}
    </div>
  );
}

// ─── Inline Diff (line-level + word-level highlighting) ───────────────────────

type DiffLineType = 'equal' | 'add' | 'remove';
interface DiffLine { type: DiffLineType; content: string; lineNum?: number; oldLineNum?: number }

function computeLineDiff(a: string, b: string): DiffLine[] {
  const aLines = a.split('\n');
  const bLines = b.split('\n');
  const m = aLines.length, n = bLines.length;

  // Myers-like LCS for line diff (O(mn) DP — fine for config files)
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--)
    for (let j = n - 1; j >= 0; j--)
      dp[i]![j] = aLines[i] === bLines[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);

  const result: DiffLine[] = [];
  let i = 0, j = 0, oldLn = 1, newLn = 1;
  while (i < m || j < n) {
    if (i < m && j < n && aLines[i] === bLines[j]) {
      result.push({ type: 'equal', content: aLines[i]!, oldLineNum: oldLn++, lineNum: newLn++ });
      i++; j++;
    } else if (j < n && (i >= m || dp[i]![j + 1]! >= dp[i + 1]![j]!)) {
      result.push({ type: 'add', content: bLines[j]!, lineNum: newLn++ });
      j++;
    } else {
      result.push({ type: 'remove', content: aLines[i]!, oldLineNum: oldLn++ });
      i++;
    }
  }
  return result;
}

function tokenizeWords(line: string): string[] {
  return line.match(/\S+|\s+/g) ?? [''];
}

function WordDiff({ oldText, newText, mode }: { oldText: string; newText: string; mode: 'add' | 'remove' }) {
  const oldWords = tokenizeWords(oldText);
  const newWords = tokenizeWords(newText);
  const m = oldWords.length, n = newWords.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--)
    for (let j = n - 1; j >= 0; j--)
      dp[i]![j] = oldWords[i] === newWords[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);

  const segments: Array<{ text: string; changed: boolean }> = [];
  let oi = 0, ni = 0;
  while (oi < m || ni < n) {
    if (oi < m && ni < n && oldWords[oi] === newWords[ni]) {
      segments.push({ text: mode === 'remove' ? oldWords[oi]! : newWords[ni]!, changed: false });
      oi++; ni++;
    } else if (ni < n && (oi >= m || dp[oi]![ni + 1]! >= dp[oi + 1]![ni]!)) {
      if (mode === 'add') segments.push({ text: newWords[ni]!, changed: true });
      ni++;
    } else {
      if (mode === 'remove') segments.push({ text: oldWords[oi]!, changed: true });
      oi++;
    }
  }

  return (
    <span>
      {segments.map((s, i) =>
        s.changed
          ? <span key={i} className={mode === 'add' ? 'bg-green-500/30 rounded-sm' : 'bg-red-500/30 rounded-sm'}>{s.text}</span>
          : <span key={i}>{s.text}</span>
      )}
    </span>
  );
}

function InlineDiff({ agent, template, templateId }: { agent: string; template: string; templateId: string }) {
  const { t } = useTranslation(['agent', 'common']);
  const lines = useMemo(() => computeLineDiff(agent, template), [agent, template]);
  const [collapsed, setCollapsed] = useState(true);

  // Group into hunks with context lines
  const contextSize = 3;
  const hunks = useMemo(() => {
    const changed = lines.map((l, i) => l.type !== 'equal' ? i : -1).filter(i => i >= 0);
    if (changed.length === 0) return [];

    const groups: Array<{ start: number; end: number }> = [];
    let start = Math.max(0, changed[0]! - contextSize);
    let end = Math.min(lines.length - 1, changed[0]! + contextSize);

    for (let k = 1; k < changed.length; k++) {
      const cs = Math.max(0, changed[k]! - contextSize);
      const ce = Math.min(lines.length - 1, changed[k]! + contextSize);
      if (cs <= end + 1) {
        end = ce;
      } else {
        groups.push({ start, end });
        start = cs;
        end = ce;
      }
    }
    groups.push({ start, end });
    return groups;
  }, [lines]);

  // Pair consecutive remove/add lines for word-level diff
  const renderLine = (line: DiffLine, idx: number, allLines: DiffLine[]) => {
    const prefix = line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' ';
    const bg = line.type === 'add' ? 'bg-green-500/8' : line.type === 'remove' ? 'bg-red-500/8' : '';
    const textColor = line.type === 'add' ? 'text-green-600/90' : line.type === 'remove' ? 'text-red-500/80' : 'text-fg-tertiary';
    const prefixColor = line.type === 'add' ? 'text-green-500' : line.type === 'remove' ? 'text-red-500' : 'text-fg-muted';
    const ln = line.type === 'remove' ? line.oldLineNum : line.lineNum;

    let wordDiffContent: React.ReactNode = null;
    if (line.type === 'remove' && idx + 1 < allLines.length && allLines[idx + 1]!.type === 'add') {
      wordDiffContent = <WordDiff oldText={line.content} newText={allLines[idx + 1]!.content} mode="remove" />;
    } else if (line.type === 'add' && idx > 0 && allLines[idx - 1]!.type === 'remove') {
      wordDiffContent = <WordDiff oldText={allLines[idx - 1]!.content} newText={line.content} mode="add" />;
    }

    return (
      <div key={idx} className={`flex ${bg} hover:brightness-95 transition-colors`}>
        <span className="w-10 shrink-0 text-right pr-2 text-[10px] text-fg-muted/50 select-none leading-[20px]">{ln ?? ''}</span>
        <span className={`w-4 shrink-0 text-center text-[11px] font-mono ${prefixColor} select-none leading-[20px]`}>{prefix}</span>
        <span className={`flex-1 text-[11px] font-mono ${textColor} whitespace-pre-wrap break-words leading-[20px]`}>
          {wordDiffContent ?? line.content}
          {line.content === '' && '\u00A0'}
        </span>
      </div>
    );
  };

  const addCount = lines.filter(l => l.type === 'add').length;
  const removeCount = lines.filter(l => l.type === 'remove').length;
  const displayLines = collapsed ? hunks.flatMap(h => {
    const hunkLines: Array<DiffLine & { _idx: number; _separator?: boolean }> = [];
    for (let i = h.start; i <= h.end; i++) hunkLines.push({ ...lines[i]!, _idx: i });
    return hunkLines;
  }) : lines.map((l, i) => ({ ...l, _idx: i }));

  return (
    <div className="mb-3 bg-surface-elevated rounded-lg overflow-hidden">
      <div className="flex items-center justify-between px-3 py-1.5 bg-surface-elevated">
        <div className="flex items-center gap-3">
          <span className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider">
            {t('agent:profilePage.diff.title', { templateId })}
          </span>
          <span className="text-[10px] text-green-500 font-mono">+{addCount}</span>
          <span className="text-[10px] text-red-500 font-mono">-{removeCount}</span>
        </div>
        <button
          onClick={() => setCollapsed(c => !c)}
          className="text-[10px] text-brand-500 hover:text-brand-400 transition-colors"
        >{collapsed ? t('agent:profilePage.diff.showFullFile') : t('agent:profilePage.diff.showChangesOnly')}</button>
      </div>
      <div className="max-h-72 overflow-y-auto bg-surface-primary/50">
        {collapsed && hunks.length > 0 && hunks[0]!.start > 0 && (
          <div className="text-[10px] text-fg-muted/50 text-center py-0.5 bg-surface-elevated/40 border-b border-border-default/30">{t('agent:profilePage.diff.linesHidden', { count: hunks[0]!.start })}</div>
        )}
        {displayLines.map((line, viewIdx) => {
          const prevInDisplay = viewIdx > 0 ? displayLines[viewIdx - 1] : null;
          const showSep = collapsed && prevInDisplay && (line as any)._idx - (prevInDisplay as any)._idx > 1;
          return (
            <div key={viewIdx}>
              {showSep && <div className="text-[10px] text-fg-muted/50 text-center py-0.5 bg-surface-elevated/40 border-y border-border-default/30">···</div>}
              {renderLine(line, (line as any)._idx, lines)}
            </div>
          );
        })}
        {collapsed && hunks.length > 0 && hunks[hunks.length - 1]!.end < lines.length - 1 && (
          <div className="text-[10px] text-fg-muted/50 text-center py-0.5 bg-surface-elevated/40 border-t border-border-default/30">{t('agent:profilePage.diff.linesHidden', { count: lines.length - 1 - hunks[hunks.length - 1]!.end })}</div>
        )}
        {hunks.length === 0 && <div className="text-xs text-fg-tertiary text-center py-4">{t('agent:profilePage.diff.identical')}</div>}
      </div>
    </div>
  );
}

// ─── Files Tab (System Prompts / Role Files) ─────────────────────────────────

function buildSimpleDiff(current: string, template: string): string {
  const curLines = current.split('\n');
  const tplLines = template.split('\n');
  const lines: string[] = [];
  const maxLen = Math.max(curLines.length, tplLines.length);
  for (let i = 0; i < maxLen; i++) {
    const c = curLines[i];
    const t = tplLines[i];
    if (c === t) { lines.push(`  ${c ?? ''}`); continue; }
    if (c !== undefined && (t === undefined || c !== t)) lines.push(`- ${c}`);
    if (t !== undefined && (c === undefined || c !== t)) lines.push(`+ ${t}`);
  }
  if (lines.length > 80) {
    const changed = lines.filter(l => l.startsWith('+ ') || l.startsWith('- '));
    if (changed.length > 0) return changed.join('\n');
  }
  return lines.join('\n');
}

function FilesTab({ agentId }: { agentId: string }) {
  const { t } = useTranslation(['agent', 'common']);
  const [files, setFiles] = useState<Array<{ name: string; content: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [editContent, setEditContent] = useState('');
  const [roleDir, setRoleDir] = useState('');
  const [pathCopied, setPathCopied] = useState(false);

  useEffect(() => {
    // 这里只要 role 目录路径（一个常量），不要触发 org 级目录扫描——用轻量端点。
    api.system.info().then(info => {
      setRoleDir(info.dataDir + '/agents/' + agentId + '/role');
    }).catch(() => {});
  }, [agentId]);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [roleStatus, setRoleStatus] = useState<RoleUpdateStatus | null>(null);
  const [diffView, setDiffView] = useState<{ file: string; agent: string; template: string } | null>(null);

  const loadFiles = useCallback(() => {
    setLoading(true);
    Promise.all([
      api.agents.getFiles(agentId),
      api.agents.roleStatus(agentId).catch(() => null),
    ]).then(([d, status]) => {
      setFiles(d.files);
      setRoleStatus(status);
      if (d.files.length > 0 && !selected) {
        // 不自动选中第一个文件：第一项是 ROLE.md，自动选中等于把整篇人设当首屏。
        // 用户点哪一个才展开哪一个。
        setSelected(null);
        setEditContent('');
      }
    }).catch(() => {}).finally(() => setLoading(false));
  }, [agentId]);

  useEffect(() => { loadFiles(); }, [loadFiles]);

  const selectFile = (name: string) => {
    const f = files.find(f => f.name === name);
    if (f) { setSelected(name); setEditContent(f.content); setDirty(false); setDiffView(null); }
  };

  const saveFile = async () => {
    if (!selected) return;
    setSaving(true);
    try {
      await api.agents.updateFile(agentId, selected, editContent);
      setFiles(prev => prev.map(f => f.name === selected ? { ...f, content: editContent } : f));
      setDirty(false);
      if (selected === 'ROLE.md') {
        await api.agents.updateSystemPrompt(agentId, editContent);
      }
    } catch { /* */ }
    setSaving(false);
  };

  const staleFiles = roleStatus?.files.filter(f => f.status === 'modified' || f.status === 'added_in_template') ?? [];

  const sendUpdateToAgent = async (fileName?: string) => {
    const filesToSend = fileName
      ? staleFiles.filter(f => f.file === fileName)
      : staleFiles;
    if (filesToSend.length === 0) return;

    const diffParts: string[] = [];
    for (const sf of filesToSend) {
      try {
        const d = await api.agents.roleDiff(agentId, sf.file);
        if (d.agentContent != null && d.templateContent != null) {
          diffParts.push(
            `## ${sf.file}\n\n` +
            `**Template file path:** built-in template \`${roleStatus?.templateId ?? 'unknown'}\`\n\n` +
            `**Key changes in the new template version:**\n` +
            '```diff\n' +
            buildSimpleDiff(d.agentContent, d.templateContent) +
            '\n```\n'
          );
        }
      } catch { /* skip */ }
    }
    if (diffParts.length === 0) return;

    const message =
      `Your role configuration files have been updated in the latest template (\`${roleStatus?.templateId ?? ''}\`). ` +
      `Please review the following changes and decide whether to update your files accordingly.\n\n` +
      diffParts.join('\n---\n\n') +
      `\nPlease review each change and update your files if appropriate. You can use the \`update_file\` tool or ask me to apply the changes.`;

    navBus.navigate(PAGE.TEAM, { agentId, prefillMessage: message });
  };

  const showDiff = async (fileName: string) => {
    if (diffView?.file === fileName) { setDiffView(null); return; }
    try {
      const d = await api.agents.roleDiff(agentId, fileName);
      if (d.agentContent != null && d.templateContent != null) {
        setDiffView({ file: fileName, agent: d.agentContent, template: d.templateContent });
      }
    } catch { /* */ }
  };

  if (loading) return <div className="text-xs text-fg-tertiary py-8 text-center">{t('agent:profilePage.filesTab.loading')}</div>;

  const FILE_LABEL_KEYS: Record<string, string> = {
    'ROLE.md': 'roleMd',
    'HEARTBEAT.md': 'heartbeatMd',
    'POLICIES.md': 'policiesMd',
    'CONTEXT.md': 'contextMd',
  };
  const fileLabel = (name: string) => {
    const k = FILE_LABEL_KEYS[name];
    return k ? t(`agent:profilePage.filesTab.fileLabels.${k}`) : name;
  };

  const hasUpdates = roleStatus?.hasTemplate && !roleStatus.isUpToDate;
  const selectedFileStale = selected ? staleFiles.some(f => f.file === selected) : false;

  return (
    <div className="space-y-4">
      {hasUpdates && (
        <div className="bg-amber-500/8 border border-amber-500/25 rounded-xl p-4 flex items-start gap-3">
          <span className="text-amber-600 text-sm mt-0.5"><Icon name="refresh" size={14} /></span>
          <div className="flex-1 min-w-0">
            <div className="text-xs text-amber-600 font-medium">{t('agent:profilePage.filesTab.templateUpdateAvailable')}</div>
            <div className="text-[11px] text-amber-600/70 mt-0.5">
              {t('agent:profilePage.filesTab.filesDiffer', { count: staleFiles.length, templateId: roleStatus!.templateId })}
              {' '}{staleFiles.map(f => f.file).join(', ')}
            </div>
          </div>
          <button onClick={() => sendUpdateToAgent()}
            className="px-3 py-1.5 text-xs bg-brand-600 hover:bg-brand-500 text-on-brand rounded-lg transition-colors shrink-0"
          >{t('agent:profilePage.filesTab.sendToAgent')}</button>
        </div>
      )}

      <Card title={t('agent:profilePage.filesTab.agentConfigFiles')} action={
        roleStatus?.hasTemplate
          ? <div className="flex items-center gap-2">
              <span className={`inline-block w-1.5 h-1.5 rounded-full ${roleStatus.isUpToDate ? 'bg-green-400' : 'bg-amber-400'}`} />
              <span className="text-[10px] text-fg-tertiary">
                {t('agent:profilePage.filesTab.templateLabel')} <span className="text-fg-secondary">{roleStatus.templateId}</span>
                {roleStatus.isUpToDate ? t('agent:profilePage.filesTab.upToDate') : t('agent:profilePage.filesTab.updatesAvailable')}
              </span>
            </div>
          : <div className="text-[10px] text-fg-tertiary">{t('agent:profilePage.filesTab.customAgentNoTemplate')}</div>
      }>
        <div className="flex gap-2 mb-4 flex-wrap">
          {files.map(f => {
            const fStale = staleFiles.some(s => s.file === f.name);
            return (
              <button key={f.name} onClick={() => selectFile(f.name)}
                className={`px-3 py-1.5 text-xs rounded-lg border transition-colors relative ${
                  selected === f.name ? 'bg-brand-600/15 border-brand-500/40 text-brand-500' : 'border-border-default text-fg-tertiary hover:text-fg-secondary'
                }`}
              >
                {f.name}
                {fStale && <span className="absolute -top-1 -right-1 w-2 h-2 bg-amber-400 rounded-full" />}
              </button>
            );
          })}
        </div>

        {selected && (
          <div>
            <div className="flex items-center justify-between mb-1">
              <div className="text-xs text-fg-secondary">{fileLabel(selected)}</div>
              <div className="flex gap-2 items-center">
                {selectedFileStale && (
                  <>
                    <button onClick={() => showDiff(selected)} className="px-2.5 py-1 text-[11px] text-amber-600 hover:text-amber-600 border border-amber-500/30 hover:border-amber-500/50 rounded-lg transition-colors">
                      {diffView?.file === selected ? t('agent:profilePage.filesTab.hideDiff') : t('agent:profilePage.filesTab.viewDiff')}
                    </button>
                    <button onClick={() => sendUpdateToAgent(selected)}
                      className="px-2.5 py-1 text-[11px] bg-brand-600 hover:bg-brand-500 text-on-brand rounded-lg transition-colors"
                      title={t('agent:profilePage.filesTab.sendToAgentTitle')}
                    >{t('agent:profilePage.filesTab.sendToAgent')}</button>
                  </>
                )}
                {saving && <span className="text-[10px] text-fg-tertiary">{t('common:saving')}</span>}
              </div>
            </div>

            {roleDir && (
              <div className="flex items-center gap-2 mb-3 bg-surface-elevated/40 rounded-lg px-3 py-2">
                <code className="text-[10px] text-fg-tertiary font-mono flex-1 truncate select-all" title={`${roleDir}/${selected}`}>
                  {roleDir}/{selected}
                </code>
                <button
                  onClick={() => {
                    navigator.clipboard.writeText(`${roleDir}/${selected}`);
                    setPathCopied(true);
                    setTimeout(() => setPathCopied(false), 2000);
                  }}
                  className="shrink-0 px-2 py-1 text-[10px] text-fg-tertiary hover:text-fg-secondary border border-border-default hover:border-border-default rounded-md transition-colors"
                  title={t('agent:profilePage.filesTab.copyPath')}
                >
                  {pathCopied ? t('agent:profilePage.filesTab.pathCopied') : t('agent:profilePage.filesTab.copyPath')}
                </button>
                <button
                  onClick={() => void api.system.openPath(roleDir)}
                  className="shrink-0 px-2 py-1 text-[10px] text-fg-tertiary hover:text-fg-secondary border border-border-default hover:border-border-default rounded-md transition-colors"
                  title={t('agent:profilePage.filesTab.openInFinder')}
                >
                  {t('agent:profilePage.filesTab.openInFinder')}
                </button>
              </div>
            )}

            {diffView?.file === selected && (
              <InlineDiff agent={diffView.agent} template={diffView.template} templateId={roleStatus?.templateId ?? ''} />
            )}

            <FileMarkdownEditor
              content={files.find(f => f.name === selected)?.content ?? ''}
              editContent={editContent}
              setEditContent={(v) => { setEditContent(v); setDirty(true); }}
              dirty={dirty}
              onSave={saveFile}
            />
            {selected === 'ROLE.md' && (
              <div className="text-[10px] text-fg-tertiary mt-2">{t('agent:profilePage.filesTab.roleMdHint')}</div>
            )}
          </div>
        )}

        {files.length === 0 && <Empty text={t('agent:profilePage.filesTab.noConfigFiles')} />}
      </Card>
    </div>
  );
}

function FileMarkdownEditor({ content, editContent, setEditContent, dirty, onSave }: {
  content: string;
  editContent: string;
  setEditContent: (v: string) => void;
  dirty: boolean;
  onSave: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const { t } = useTranslation(['agent', 'common', 'work']);

  useEffect(() => { if (editing) textareaRef.current?.focus(); }, [editing]);

  useEffect(() => { setEditing(false); }, [content]);

  if (editing || dirty) {
    return (
      <textarea
        ref={textareaRef}
        value={editContent}
        onChange={e => setEditContent(e.target.value)}
        onBlur={() => {
          if (editContent !== content) onSave();
          setEditing(false);
        }}
        onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); setEditContent(content); setEditing(false); } }}
        className="w-full min-h-[60vh] bg-surface-elevated/60 border border-border-default rounded-lg p-4 text-xs font-mono text-fg-secondary leading-relaxed resize-y focus:border-brand-500 outline-none"
        spellCheck={false}
      />
    );
  }
  return (
    <div
      className="group relative cursor-pointer rounded-lg px-4 py-3 bg-surface-elevated hover:bg-surface-overlay transition-colors min-h-[200px]"
      onClick={() => setEditing(true)}
      role="button"
      tabIndex={0}
      onKeyDown={e => { if (e.key === 'Enter') setEditing(true); }}
    >
      <div className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 transition-opacity text-[10px] text-fg-tertiary bg-surface-secondary/80 px-2 py-0.5 rounded">
        {t('work:task.clickToEdit')}
      </div>
      {editContent.trim() ? (
        <Suspense fallback={<div className="text-xs text-fg-tertiary">{t('common:loading')}</div>}>
          <LazyMarkdownMessage content={editContent} className="text-sm text-fg-secondary leading-relaxed" />
        </Suspense>
      ) : (
        <div className="text-sm text-fg-tertiary italic py-4 text-center">{t('agent:profilePage.filesTab.emptyFile')}</div>
      )}
    </div>
  );
}

// ─── Tools Tab ───────────────────────────────────────────────────────────────

function cleanDescription(desc: string): string {
  return desc.replace(/^\[MCP:[^\]]*\]\s*/i, '');
}

function ToolsTab({ tools }: { tools: AgentToolInfo[] }) {
  const { t } = useTranslation(['agent', 'common']);
  const groups = categorizeTools(tools, t);
  return (
    <div className="space-y-4">
      <div className="text-xs text-fg-tertiary">{t('agent:profilePage.toolsTab.registeredCount', { count: tools.length })}</div>
      {groups.map(g => (
        <Card key={g.category} title={`${g.category} (${g.tools.length})`}>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {g.tools.map(tool => {
              const meta = getToolMeta(tool.name);
              const label = t(`common:execution.tools.${meta.key}`, { defaultValue: meta.label });
              const isMcp = tool.name.includes('__');
              const rawName = isMcp ? tool.name.split('__').pop()! : tool.name;
              const description = cleanDescription(tool.description || '');
              return (
                <div key={tool.name} className="flex items-start gap-2.5 px-3 py-2.5 rounded-lg bg-surface-elevated min-w-0">
                  <NamedIcon name={meta.iconName} size={15} className="shrink-0 mt-0.5 text-fg-secondary" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-xs font-medium text-fg-primary truncate">{label}</span>
                      {isMcp && (
                        <span className="text-[9px] px-1 py-px rounded bg-surface-secondary text-fg-tertiary border border-border-default/40 shrink-0">
                          MCP
                        </span>
                      )}
                    </div>
                    {/* Technical id under the localized label — useful when label ≠ snake_case name. */}
                    {rawName !== label && (
                      <div className="text-[10px] font-mono text-fg-tertiary/70 truncate">{rawName}</div>
                    )}
                    {description && (
                      <div className="text-[10px] text-fg-tertiary truncate mt-0.5" title={description}>{description}</div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </Card>
      ))}
      {tools.length === 0 && <div className="text-center py-12 text-fg-tertiary text-sm">{t('agent:profilePage.toolsTab.noToolsRegistered')}</div>}
    </div>
  );
}

// ─── Skills Tab ──────────────────────────────────────────────────────────────

interface SkillDetail {
  name: string; version: string; description: string; author: string;
  category: string; tags?: string[];
  tools: Array<{ name: string; description: string }>;
  toolDetails?: Array<{ name: string; description: string; inputSchema?: unknown }>;
  requiredPermissions?: string[];
}

function SkillsTab({ agent }: { agent: AgentDetail }) {
  const { t } = useTranslation(['agent', 'common']);
  const proficiency = agent.proficiency ?? {};
  const [expandedSkill, setExpandedSkill] = useState<string | null>(null);
  const [skillDetail, setSkillDetail] = useState<SkillDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const allSkills = agent.availableSkills ?? [];
  const missingSkills = agent.skillWarnings?.missing ?? [];
  const byCategory = new Map<string, typeof allSkills>();
  for (const s of allSkills) {
    const cat = s.category || 'custom';
    if (!byCategory.has(cat)) byCategory.set(cat, []);
    byCategory.get(cat)!.push(s);
  }

  const toggleDetail = async (skillName: string) => {
    if (expandedSkill === skillName) { setExpandedSkill(null); setSkillDetail(null); return; }
    setExpandedSkill(skillName);
    setDetailLoading(true);
    try {
      const res = await fetch(`/api/skills/${encodeURIComponent(skillName)}`);
      if (res.ok) {
        const data = await res.json();
        setSkillDetail(data.skill);
      } else {
        setSkillDetail(null);
      }
    } catch { setSkillDetail(null); }
    setDetailLoading(false);
  };

  const CATEGORY_COLORS: Record<string, string> = {
    development: 'bg-blue-500/15 text-blue-600', devops: 'bg-amber-500/15 text-amber-600',
    communication: 'bg-green-500/15 text-green-600', data: 'bg-brand-500/15 text-brand-500',
    productivity: 'bg-amber-500/15 text-amber-600', browser: 'bg-blue-500/15 text-blue-600',
    custom: 'bg-gray-500/15 text-fg-secondary', platform: 'bg-purple-500/15 text-purple-500',
  };

  const renderSkillRow = (skill: { name: string; description: string; category: string; builtIn?: boolean; alwaysOn?: boolean }) => {
    const prof = proficiency[skill.name];
    const rate = prof && prof.uses > 0 ? Math.round(prof.successes / prof.uses * 100) : null;
    const profLine = prof && (
      <div className="text-[10px] text-fg-tertiary mt-0.5">
        {t('agent:profilePage.skillsTab.usesStats', { uses: prof.uses, successes: prof.successes })}
        {prof.lastUsed && t('agent:profilePage.skillsTab.lastUsed', { date: new Date(prof.lastUsed).toLocaleDateString() })}
      </div>
    );
    const isExpanded = expandedSkill === skill.name;

    return (
      <div key={skill.name}>
        <div
          className={`flex items-center gap-3 px-4 py-2.5 rounded-lg border cursor-pointer transition-all ${
            isExpanded ? 'bg-brand-500/10 border-brand-500/40' : 'bg-surface-elevated/30 border-border-default/30 hover:border-gray-600/50'
          }`}
          onClick={() => toggleDetail(skill.name)}
        >
          <span className={`text-sm transition-transform ${isExpanded ? 'rotate-90' : ''}`}>▶</span>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium">{skill.name}</span>
              {skill.alwaysOn && (
                <span className="px-1.5 py-0.5 rounded text-[9px] font-medium bg-green-500/15 text-green-500">{t('agent:profilePage.skillsTab.alwaysOn')}</span>
              )}
              {skill.builtIn && !skill.alwaysOn && (
                <span className="px-1.5 py-0.5 rounded text-[9px] font-medium bg-surface-overlay/40 text-fg-tertiary">{t('agent:profilePage.skillsTab.builtIn')}</span>
              )}
              {!skill.builtIn && (
                <span className="px-1.5 py-0.5 rounded text-[9px] font-medium bg-brand-500/15 text-brand-400">{t('agent:profilePage.skillsTab.installed')}</span>
              )}
            </div>
            <div className="text-[10px] text-fg-tertiary mt-0.5 truncate">{skill.description}</div>
            {profLine}
          </div>
          {rate !== null && (
            <div className="flex items-center gap-2 shrink-0">
              <div className="w-16 h-1.5 bg-surface-overlay rounded-full overflow-hidden">
                <div className={`h-full rounded-full ${rate >= 80 ? 'bg-green-400' : rate >= 50 ? 'bg-amber-400' : 'bg-red-400'}`} style={{ width: `${rate}%` }} />
              </div>
              <span className="text-[10px] text-fg-tertiary w-8 text-right">{rate}%</span>
            </div>
          )}
        </div>

        {isExpanded && (
          <div className="ml-6 mt-1 mb-2 p-4 bg-surface-elevated/30 rounded-lg border border-border-default/20 space-y-3">
            {detailLoading ? (
              <div className="text-[10px] text-fg-tertiary py-3 text-center">{t('agent:profilePage.skillsTab.loadingDetails')}</div>
            ) : skillDetail ? (
              <>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className={`px-2 py-0.5 rounded text-[10px] font-medium ${CATEGORY_COLORS[skillDetail.category] ?? CATEGORY_COLORS['custom']}`}>
                    {skillDetail.category}
                  </span>
                  <span className="text-[10px] text-fg-tertiary">v{skillDetail.version}</span>
                  {skillDetail.author && <span className="text-[10px] text-fg-tertiary">{t('agent:profilePage.skillsTab.byAuthor', { author: skillDetail.author })}</span>}
                  {skillDetail.requiredPermissions?.map(p => (
                    <span key={p} className="px-1.5 py-0.5 bg-amber-500/10 text-amber-600 text-[10px] rounded">{p}</span>
                  ))}
                </div>
                {skillDetail.description && (
                  <p className="text-xs text-fg-secondary leading-relaxed">{skillDetail.description}</p>
                )}
                {skillDetail.tags && skillDetail.tags.length > 0 && (
                  <div className="flex gap-1 flex-wrap">
                    {skillDetail.tags.map(tag => (
                      <span key={tag} className="px-1.5 py-0.5 bg-surface-overlay/40 text-fg-tertiary text-[10px] rounded">#{tag}</span>
                    ))}
                  </div>
                )}
                {(skillDetail.toolDetails ?? skillDetail.tools ?? []).length > 0 && (
                  <div>
                    <div className="text-[10px] text-fg-tertiary font-semibold uppercase tracking-wider mb-2">
                      {t('agent:profilePage.skillsTab.toolsHeading', { count: (skillDetail.toolDetails ?? skillDetail.tools ?? []).length })}
                    </div>
                    <div className="space-y-1.5">
                      {(skillDetail.toolDetails ?? skillDetail.tools ?? []).map(tool => (
                        <div key={tool.name} className="px-3 py-2 bg-surface-secondary/50 rounded border border-border-default/20">
                          <div className="text-xs font-medium text-brand-500">{tool.name}</div>
                          {tool.description && <div className="text-[10px] text-fg-tertiary mt-0.5">{tool.description}</div>}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="text-[10px] text-fg-tertiary py-3 text-center">
                {t('agent:profilePage.skillsTab.detailsUnavailable')}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  const CATEGORY_ORDER = ['development', 'productivity', 'browser', 'communication', 'devops', 'data', 'platform', 'custom'];
  const sortedCategories = [...byCategory.entries()].sort((a, b) => {
    const ai = CATEGORY_ORDER.indexOf(a[0]);
    const bi = CATEGORY_ORDER.indexOf(b[0]);
    return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
  });

  return (
    <div className="space-y-4">
      {missingSkills.length > 0 && (
        <div
          role="alert"
          className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-600 space-y-1.5"
        >
          <div className="font-semibold flex items-center gap-1.5">
            <Icon name="alert-triangle" size={14} />
            {t('agent:profilePage.skillsTab.missingSkillsTitle', { count: missingSkills.length })}
          </div>
          <ul className="list-disc list-inside space-y-0.5">
            {missingSkills.map(name => (
              <li key={name}><span className="font-medium">{name}</span></li>
            ))}
          </ul>
          <div className="text-amber-600/90">{t('agent:profilePage.skillsTab.missingSkillsHint')}</div>
        </div>
      )}
      <div className="flex items-center justify-between">
        <div className="text-xs text-fg-tertiary">{t('agent:profilePage.skillsTab.installedCount', { count: allSkills.length })}</div>
      </div>
      {sortedCategories.map(([cat, skills]) => (
        <Card key={cat} title={<span className="capitalize">{cat} <span className="text-fg-tertiary font-normal">({skills.length})</span></span>}>
          <div className="space-y-2">
            {skills.map(s => renderSkillRow(s))}
          </div>
        </Card>
      ))}
      {allSkills.length === 0 && <Empty text={t('agent:profilePage.skillsTab.noSkills')} />}
    </div>
  );
}

// ─── Capabilities Tab (Tools + Skills) ───────────────────────────────────────

function CapabilitiesTab({ tools, agent }: { tools: AgentToolInfo[]; agent: AgentDetail }) {
  const { t } = useTranslation(['agent', 'common']);
  const [section, setSection] = useState<'tools' | 'skills'>('tools');
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 mb-2">
        {(['tools', 'skills'] as const).map(s => (
          <button key={s} onClick={() => setSection(s)}
            className={`px-3 py-1.5 text-xs rounded-lg border transition-colors ${
              section === s ? 'bg-brand-600/15 border-brand-500/40 text-brand-500' : 'border-border-default text-fg-tertiary hover:text-fg-secondary'
            }`}
          >
            {s === 'tools' ? `${t('agent:profilePage.toolsTab.title', { defaultValue: 'Tools' })} (${tools.length})` : `${t('agent:tabs.skills')} (${agent.availableSkills?.length ?? 0})`}
          </button>
        ))}
      </div>
      {section === 'tools' ? <ToolsTab tools={tools} /> : <SkillsTab agent={agent} />}
    </div>
  );
}

// ─── Memory Tab ──────────────────────────────────────────────────────────────

/** 记忆会话里的一行（工具调用结果也在这里，role === 'tool'）。 */
type MemorySessionMessage = {
  role: string;
  content: string;
  toolCalls?: Array<{ id: string; name: string; arguments: string }>;
  toolCallId?: string;
};

/**
 * `provenance` 三种来源的展示口径。
 *
 * 只有这三键有文案与配色；**未知值不猜** —— 走中性样式并原样显示服务端字符串。
 * 为什么保留这条兜底：JSON 运行时不认 TS 闭集，闭集扩容时后端会先发新值，
 * 这里渲染 `undefined` 是最坏结果（用户看到空徽标且无从排查）。
 */
const PROVENANCE_CLS: Record<string, string> = {
  curated: 'bg-blue-500/15 text-blue-600',
  observation: 'bg-green-500/15 text-green-600',
  claims: 'bg-brand-500/15 text-brand-500',
};
const PROVENANCE_UNKNOWN_CLS = 'bg-surface-overlay text-fg-secondary';

/**
 * 时间渲染：`null` = 该来源没有单一时间（curated 段），显示 `—`。
 *
 * **必须显式判 null**：`new Date(null)` 得到 1970-01-01，它「看起来合法」，
 * 任何「先 new Date 再看是否 Invalid」的写法都会把缺席渲染成一个假时间。
 * 也不加空串分支：`timestamp: ''` 在本读口不可达（后端在 `toReadEntry` 归一到 null），
 * 在 UI 兜空串等于把「后端该守的不变量」搬到前端（第二个事实源）。
 */
const entryTime = (ts: string | null, kind: 'time' | 'datetime'): string => {
  if (ts === null) return '—';
  return kind === 'time' ? new Date(ts).toLocaleTimeString() : new Date(ts).toLocaleString();
};

/** 命名导出仅为渲染测试（`test/memoryTabProvenance.test.tsx`）—— 本组件仍只在本文件内使用。 */
export function MemoryTab({ agentId }: { agentId: string }) {
  const { t } = useTranslation(['agent', 'common']);
  const [data, setData] = useState<AgentMemorySummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [section, setSection] = useState<'entries' | 'sessions' | 'daily' | 'longterm'>('longterm');
  const [dailyContent, setDailyContent] = useState('');
  const [longContent, setLongContent] = useState('');
  const [saving, setSaving] = useState(false);
  const [expandedEntryIdx, setExpandedEntryIdx] = useState<number | null>(null);
  /** 「让 Agent 整理记忆」的旧实现是**直接发送**；现在改为「跳聊天 + 预填」，
   *  发送权归用户（整理是不可逆的，不能点一下就走）。所以不再需要发送状态。 */
  const [expandedSessionId, setExpandedSessionId] = useState<string | null>(null);
  /**
   * R10 · 记忆会话消息：读失败**不等于**「这个会话没有消息」。
   * 三态判据只有一处（`hooks/useProfileReads.ts` → `readList()`/`listView()`），
   * 本页不再自己 `try { set(await …) } catch { set([]) }`。
   */
  const sessionRead = useReadResource<MemorySessionMessage>(
    () => api.agents.getMemorySession(agentId, expandedSessionId ?? '').then(r => r.messages as MemorySessionMessage[]),
    { enabled: expandedSessionId !== null, deps: [agentId, expandedSessionId] },
  );

  const loadData = useCallback(() => {
    setLoading(true);
    api.agents.getMemory(agentId).then(d => {
      setData(d);
      setDailyContent(d.recentDailyLogs ?? '');
      setLongContent(d.longTermMemory ?? '');
    }).catch(() => {}).finally(() => setLoading(false));
  }, [agentId]);

  useEffect(() => { loadData(); }, [loadData]);

  const saveDaily = async () => {
    setSaving(true);
    await api.agents.updateDailyMemory(agentId, dailyContent).catch(() => {});
    setSaving(false);
    loadData();
  };

  const saveLong = async () => {
    setSaving(true);
    await api.agents.updateLongTermMemory(agentId, t('agent:profilePage.memoryTab.userEditedSource'), longContent).catch(() => {});
    setSaving(false);
    loadData();
  };

  const dailyDirty = dailyContent !== (data?.recentDailyLogs ?? '');
  const longDirty = longContent !== (data?.longTermMemory ?? '');

  if (loading) return <div className="text-xs text-fg-tertiary py-8 text-center">{t('agent:profilePage.memoryTab.loading')}</div>;
  if (!data) return <div className="text-xs text-fg-tertiary py-8 text-center">{t('agent:profilePage.memoryTab.loadFailed')}</div>;

  /**
   * 徽标文案 + 配色。三个分支写**静态字面量键**（不是 `t(变量)`）——`i18n/keys.test.ts`
   * 只扫字面量，动态键会让「某语种漏翻」静默通过。未知来源回退到服务端原始字符串。
   */
  const provenanceMeta = (p: string): { cls: string; label: string } => {
    const cls = PROVENANCE_CLS[p] ?? PROVENANCE_UNKNOWN_CLS;
    if (p === 'curated') return { cls, label: t('agent:profilePage.memoryTab.provenance.curated') };
    if (p === 'observation') return { cls, label: t('agent:profilePage.memoryTab.provenance.observation') };
    if (p === 'claims') return { cls, label: t('agent:profilePage.memoryTab.provenance.claims') };
    // 闭集外：原样显示服务端字符串（不猜语义、不渲染 undefined）。
    return { cls, label: p };
  };

  const sectionTabs = [
    { key: 'longterm' as const, label: 'knowledge.md' },
    { key: 'entries' as const, label: `Observations (${data.entries.length})` },
    { key: 'sessions' as const, label: t('agent:profilePage.memoryTab.sessions', { count: data.sessions.length }) },
    { key: 'daily' as const, label: t('agent:profilePage.memoryTab.dailyLogs') },
  ];

  // 【两个独立预算，一条一次只能代表一个轴】记忆健康有两个不同分母：
  //   ① 注入轴 = 本轮实际注入 / 本轮注入上限（4800 或 6000）；
  //   ② 磁盘策展区 = curated 区字节 / 15000（仅报告）。
  // 旧写法数字取 ②、条宽取 ① —— 数字是 100% 而条只有 93%，永远对不上。
  // 现在每个百分比只在**它自己那一行**出现，条只画注入轴。
  const curatedPct = data.curatedCap && data.curatedCap > 0
    ? ((data.curatedChars ?? 0) / data.curatedCap) * 100
    : null;
  const injectionPct = data.injectionCapChars && data.injectionCapChars > 0
    ? ((data.injectedChars ?? 0) / data.injectionCapChars) * 100
    : null;
  const pctText = (pct: number) => (pct >= 90 ? 'text-red-500 font-medium' : pct >= 70 ? 'text-amber-600 font-medium' : 'text-fg-tertiary');
  const pctBar = (pct: number) => (pct >= 90 ? 'bg-red-500' : pct >= 70 ? 'bg-amber-500' : 'bg-brand-500');

  return (
    <div className="space-y-4">
      {(data.curatedChars != null || data.injectedChars != null) && (
        <Card title={t('agent:profilePage.memoryTab.healthTitle', '记忆健康（knowledge.md）')}>
          <div className="space-y-2">
            {/* ① 注入轴：数字与进度条**同一对数字**（本轮注入 / 本轮注入上限）。 */}
            {injectionPct != null && (
              <>
                <div className="flex items-center justify-between text-xs">
                  <span className="text-fg-secondary">
                    {t('agent:profilePage.memoryTab.injectionLine', '本轮注入（prompt 预算）')}
                    <span className="text-fg-tertiary"> {t('agent:profilePage.memoryTab.charsOfCap', { used: data.injectedChars ?? 0, cap: data.injectionCapChars ?? 0 })}</span>
                  </span>
                  <span className={pctText(injectionPct)}>{Math.round(injectionPct)}%</span>
                </div>
                <div className="h-1.5 rounded-full bg-surface-overlay overflow-hidden">
                  <div className={`h-full rounded-full ${pctBar(injectionPct)}`} style={{ width: `${Math.min(100, injectionPct)}%` }} />
                </div>
                {(data.injectionOmittedCount ?? 0) > 0 && (
                  <div className="text-[10px] text-amber-600">
                    {t('agent:profilePage.memoryTab.injectionOmittedHint', {
                      count: data.injectionOmittedCount ?? 0,
                      defaultValue: '已有 {{count}} 段因超出注入上限而未内联（仍可按需检索）',
                    })}
                  </div>
                )}
              </>
            )}
            {/* 其余三个预算与计数：**默认收起**。
                这个板块只回答一个问题：「现在要不要整理？」——那就只有一根条、一句结论、
                一个动作。磁盘策展区 / 观察缓冲 / 计数是「查」而不是「看」的东西，
                平铺出来就是三个不同量纲的数字抢视线（Owner 2026-11-18：“这个板块是不是
                太复杂了”）。 */}
            <details className="text-[10px] text-fg-tertiary">
              <summary className="cursor-pointer select-none hover:text-fg-secondary">
                {t('agent:profilePage.memoryTab.detailsToggle', '明细（磁盘策展区 · 观察缓冲 · 归档）')}
              </summary>
              <div className="mt-1.5 space-y-1">
                {curatedPct != null && (
                  <div className="flex items-center justify-between">
                    <span className="text-fg-tertiary">
                      {t('agent:profilePage.memoryTab.curatedLine', '磁盘策展区（超预算会无损归档）')}
                      <span className="text-fg-secondary"> {t('agent:profilePage.memoryTab.charsOfCap', { used: data.curatedChars ?? 0, cap: data.curatedCap ?? 0 })}</span>
                    </span>
                    <span className={pctText(curatedPct)}>{Math.round(curatedPct)}%</span>
                  </div>
                )}
                {data.observationLimit != null && (
                  <div className="flex items-center justify-between">
                    <span className="text-fg-tertiary">
                      {t('agent:profilePage.memoryTab.observationLine', '观察缓冲（不注入）')}
                      <span className="text-fg-secondary"> {t('agent:profilePage.memoryTab.charsOfCap', { used: data.observationChars ?? 0, cap: data.observationLimit ?? 0 })}</span>
                    </span>
                    <span className={pctText(data.observationPercent ?? 0)}>{Math.round(data.observationPercent ?? 0)}%</span>
                  </div>
                )}
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  <span>{t('agent:profilePage.memoryTab.observationsCount', '观察')} {data.observationCount ?? 0}</span>
                  <span>{t('agent:profilePage.memoryTab.curatedCount', '知识段')} {data.curatedCount ?? 0}</span>
                  {(data.archivedChars ?? 0) > 0 && <span>{t('agent:profilePage.memoryTab.archivedChars', '已归档')} {t('agent:profilePage.memoryTab.archivedCharsSearchable', { count: data.archivedChars })}</span>}
                  {data.lastConsolidatedAt && <span>{t('agent:profilePage.memoryTab.lastConsolidated', '上次整理')} {new Date(data.lastConsolidatedAt).toLocaleDateString()}</span>}
                </div>
              </div>
            </details>
            {/* 一个动作，一个判据：**任一轴吃紧**就该整理了——
                注入吃紧 = 这轮有段没进 prompt；磁盘吃紧 = 接下来会被归档。
                两句解释文案全部删掉：明细里 104% 旁边的标签已经说完了。 */}
            {((injectionPct ?? 0) >= 90 || (curatedPct ?? 0) >= 70) && (
              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    navBus.navigate(PAGE.TEAM, {
                      agentId,
                      preferMain: '1',
                      prefillMessage: t('agent:profilePage.memoryTab.organizePrefill', {
                        used: data.curatedChars ?? 0,
                        limit: data.curatedCap ?? 0,
                        pct: Math.round(curatedPct ?? 0),
                        defaultValue: '你的 knowledge.md 已超出预算（{{used}}/{{limit}} 字符，{{pct}}%）。请整理：合并同类段落、删掉已被新结论取代的条目，只留可复用的结论；过程与流水不要留在策展区。整理前先把打算删/合并的清单给我看。',
                      }),
                    });
                  }}
                  className="text-[11px] px-2 py-1 rounded border border-border-default text-fg-secondary hover:text-fg-primary hover:border-brand-500/40"
                >
                  {t('agent:profilePage.memoryTab.organizeCta', '让 Agent 整理记忆')}
                </button>
                <span className="text-[10px] text-fg-tertiary">
                  {t('agent:profilePage.memoryTab.organizePrefillHint', '会跳到聊天并预填指令，发送与否由你决定')}
                </span>
              </div>
            )}
          </div>
        </Card>
      )}
      <div className="flex gap-2">
        {sectionTabs.map(s => (
          <button key={s.key} onClick={() => setSection(s.key)}
            className={`px-3 py-1.5 text-xs rounded-lg border transition-colors ${section === s.key ? 'bg-brand-600/15 border-brand-500/40 text-brand-500' : 'border-border-default text-fg-tertiary hover:text-fg-secondary'}`}
          >{s.label}</button>
        ))}
      </div>

      {section === 'entries' && (
        <Card title={t('agent:profilePage.memoryTab.recentEntries')}>
          {data.entries.length === 0 ? <Empty text={t('agent:profilePage.memoryTab.noEntries')} /> : (
            <div className="space-y-1.5 max-h-[600px] overflow-y-auto">
              {data.entries.map((e, i) => {
                const isExpanded = expandedEntryIdx === i;
                return (
                  <div key={i}>
                    <button
                      onClick={() => setExpandedEntryIdx(isExpanded ? null : i)}
                      className="w-full flex gap-2 px-3 py-2 rounded-lg bg-surface-elevated/20 text-xs text-left hover:bg-surface-elevated/40 transition-colors cursor-pointer"
                    >
                      <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0 ${provenanceMeta(e.provenance).cls}`}>{provenanceMeta(e.provenance).label}</span>
                      {/* 只有字面量 'draft' 才标注：'active' 是当前结论不必标；`null` 是「概念不适用」，
                          不是「未知 / 已过期 / 空」，未知字符串同样不猜语义。 */}
                      {e.state === 'draft' && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0 bg-amber-500/15 text-amber-600">{t('agent:profilePage.memoryTab.stateDraft')}</span>
                      )}
                      <span className={`text-fg-secondary flex-1 min-w-0 ${isExpanded ? '' : 'line-clamp-2'}`}>{e.content}</span>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="text-fg-tertiary text-[10px]">{entryTime(e.timestamp, 'time')}</span>
                        <span className="text-fg-tertiary text-[10px]">{isExpanded ? '▲' : '▼'}</span>
                      </div>
                    </button>
                    {isExpanded && (
                      <div className="mx-3 mt-1 mb-2 p-3 bg-surface-elevated/30 rounded-lg border border-border-default/20">
                        <pre className="text-xs text-fg-secondary whitespace-pre-wrap font-mono leading-relaxed break-words">{e.content}</pre>
                        <div className="flex gap-3 mt-2 pt-2 border-t border-border-default/30 text-[10px] text-fg-tertiary">
                          <span>{t('agent:profilePage.overview.labels.provenance')}: {provenanceMeta(e.provenance).label}</span>
                          <span>{entryTime(e.timestamp, 'datetime')}</span>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      )}

      {section === 'sessions' && (
        <Card title={t('agent:profilePage.memoryTab.chatSessions')}>
          {data.sessions.length === 0 ? <Empty text={t('agent:profilePage.memoryTab.noSessions')} /> : (
            <div className="space-y-1.5 max-h-[600px] overflow-y-auto">
              {data.sessions.map(s => {
                const isExpanded = expandedSessionId === s.id;
                const toggleSession = () => {
                  setExpandedSessionId(isExpanded ? null : s.id);
                };
                return (
                  <div key={s.id}>
                    <button
                      onClick={toggleSession}
                      className="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg bg-surface-elevated/20 hover:bg-surface-elevated/40 transition-colors cursor-pointer text-left"
                    >
                      <div className="text-xs text-fg-secondary font-mono flex-1 truncate">{s.id}</div>
                      <span className="text-[10px] text-fg-tertiary">{s.messageCount} {t('agent:profilePage.memoryTab.msgs')}</span>
                      <span className="text-[10px] text-fg-tertiary">{new Date(s.updatedAt).toLocaleDateString()}</span>
                      <span className="text-fg-tertiary text-[10px]">{isExpanded ? '▲' : '▼'}</span>
                    </button>
                    {isExpanded && (
                      <div className="mx-3 mt-1 mb-2 bg-surface-elevated/30 rounded-lg border border-border-default/20 max-h-96 overflow-y-auto">
                        {sessionRead.view.loading ? (
                          <div className="text-[10px] text-fg-tertiary py-3 text-center">{t('agent:profilePage.memoryTab.loadingMessages')}</div>
                        ) : sessionRead.view.error ? (
                          <ReadErrorNotice
                            variant="inline"
                            subject={t('agent:profilePage.sessionMessagesSubject')}
                            error={sessionRead.resource.error ?? t('common:readFailed')}
                            notEquals={t('agent:profilePage.noSessionMessages')}
                            onRetry={sessionRead.reload}
                          />
                        ) : sessionRead.view.empty ? (
                          <div className="text-[10px] text-fg-tertiary py-3 text-center">{t('agent:profilePage.memoryTab.noMessagesInSession')}</div>
                        ) : (() => {
                          const sessionMessages = sessionRead.resource.items;
                          const toolResultMap = new Map<string, string>();
                          for (const m of sessionMessages) {
                            if (m.role === 'tool' && m.toolCallId) toolResultMap.set(m.toolCallId, m.content);
                          }
                          return (
                            <div className="divide-y divide-gray-700/30">
                              {sessionMessages.filter(m => m.role !== 'tool').map((m, i) => (
                                <div key={i} className="px-3 py-2">
                                  {(m.role === 'user' || m.role === 'system') && (
                                    <div>
                                      <span className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-medium mb-1 ${m.role === 'user' ? 'bg-blue-500/15 text-blue-600' : 'bg-surface-overlay text-fg-secondary'}`}>{t(`agent:profilePage.memoryTab.roles.${m.role}`, { defaultValue: m.role })}</span>
                                      <div className="text-xs text-fg-secondary"><MarkdownMessage content={m.content} className="text-xs text-fg-secondary" /></div>
                                    </div>
                                  )}
                                  {m.role === 'assistant' && (
                                    <div className="space-y-1">
                                      {m.content && (
                                        <div>
                                          <span className="inline-block px-1.5 py-0.5 rounded text-[10px] font-medium mb-1 bg-green-500/15 text-green-600">{t('agent:profilePage.memoryTab.roles.assistant')}</span>
                                          <div className="text-xs text-fg-secondary"><MarkdownMessage content={m.content} className="text-xs text-fg-secondary" /></div>
                                        </div>
                                      )}
                                      {m.toolCalls && m.toolCalls.length > 0 && (
                                        <div className="space-y-0.5">
                                          {m.toolCalls.map(tc => {
                                            let parsedArgs: Record<string, unknown> | undefined;
                                            try { parsedArgs = JSON.parse(tc.arguments); } catch { /* ignore */ }
                                            const info: ToolCallInfo = {
                                              tool: tc.name,
                                              status: 'done',
                                              args: parsedArgs,
                                              result: toolResultMap.get(tc.id),
                                            };
                                            return <ExecEntryRow key={tc.id} entry={{ type: 'tool', info }} />;
                                          })}
                                        </div>
                                      )}
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          );
                        })()}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      )}

      {section === 'daily' && (
        <Card title={t('agent:profilePage.memoryTab.dailyLogs')} action={
          !dailyDirty ? null
            : <div className="flex gap-2">
                <button onClick={() => setDailyContent(data?.recentDailyLogs ?? '')} className="text-xs text-fg-tertiary hover:text-fg-secondary">{t('common:cancel')}</button>
                <button onClick={saveDaily} disabled={saving} className="text-xs text-brand-500">{saving ? t('common:saving') : t('common:save')}</button>
              </div>
        }>
          <textarea value={dailyContent} onChange={e => setDailyContent(e.target.value)} placeholder={t('agent:profilePage.memoryTab.noDailyLogs')}
            className="w-full min-h-[50vh] bg-surface-elevated/30 border border-border-default/50 hover:border-border-default focus:border-brand-500 rounded-lg p-4 text-xs font-mono text-fg-secondary leading-relaxed resize-y outline-none transition-colors" />
        </Card>
      )}

      {section === 'longterm' && (
        <Card title={t('agent:profilePage.memoryTab.longTermTitle')} action={
          !longDirty ? null
            : <div className="flex gap-2">
                <button onClick={() => setLongContent(data?.longTermMemory ?? '')} className="text-xs text-fg-tertiary hover:text-fg-secondary">{t('common:cancel')}</button>
                <button onClick={saveLong} disabled={saving} className="text-xs text-brand-500">{saving ? t('common:saving') : t('common:save')}</button>
              </div>
        }>
          <textarea value={longContent} onChange={e => setLongContent(e.target.value)} placeholder={t('agent:profilePage.memoryTab.noLongTerm')}
            className="w-full min-h-[50vh] bg-surface-elevated/30 border border-border-default/50 hover:border-border-default focus:border-brand-500 rounded-lg p-4 text-xs font-mono text-fg-secondary leading-relaxed resize-y outline-none transition-colors" />
        </Card>
      )}
    </div>
  );
}

// ─── Heartbeat Tab ───────────────────────────────────────────────────────────

function HeartbeatTab({ agentId, initialData }: { agentId: string; initialData?: AgentHeartbeatInfo }) {
  const { t } = useTranslation(['agent', 'common']);
  const [data, setData] = useState<AgentHeartbeatInfo | null>(initialData ?? null);
  const [loading, setLoading] = useState(!initialData);
  const [recentRuns, setRecentRuns] = useState<ActivitySummary[]>([]);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const [triggering, setTriggering] = useState(false);
  const [triggerMsg, setTriggerMsg] = useState<string | null>(null);
  /** 唤醒取消的反馈。此前失败被 `catch {}` 静默吞掉，按钮点下去毫无反应。 */
  const [wakeupMsg, setWakeupMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const wakeupMsgTimer = useRef<number | null>(null);

  useEffect(() => () => {
    if (wakeupMsgTimer.current !== null) window.clearTimeout(wakeupMsgTimer.current);
  }, []);

  const refresh = useCallback(() => {
    return Promise.all([
      api.agents.getHeartbeat(agentId).then(setData).catch(() => {}),
      api.agents.getRecentActivities(agentId).then(d => {
        setRecentRuns(d.activities.filter(a => a.type === 'heartbeat'));
      }).catch(() => {}),
    ]);
  }, [agentId]);

  useEffect(() => {
    setLoading(true);
    refresh().finally(() => setLoading(false));
  }, [refresh]);

  // Auto-refresh when agent activity changes (heartbeat completes)
  useEffect(() => {
    const unsub = wsClient.on('agent:update', (event) => {
      if (event.payload?.agentId === agentId) refresh();
    });
    return unsub;
  }, [agentId, refresh]);

  const handleTrigger = async () => {
    setTriggering(true);
    setTriggerMsg(null);
    try {
      const r = await api.agents.triggerHeartbeat(agentId);
      setTriggerMsg(r.message);
      setTimeout(() => setTriggerMsg(null), 4000);
      setTimeout(refresh, 2000);
    } catch (err) {
      setTriggerMsg(String(err).replace('Error: ', ''));
    }
    setTriggering(false);
  };

  const handleCancelWakeup = async (wakeupId: string) => {
    if (wakeupMsgTimer.current !== null) window.clearTimeout(wakeupMsgTimer.current);
    setWakeupMsg(null);
    try {
      await api.agents.cancelWakeup(agentId, wakeupId);
      setWakeupMsg({ kind: 'ok', text: t('agent:profilePage.heartbeatTab.cancelWakeupOk') });
      wakeupMsgTimer.current = window.setTimeout(() => setWakeupMsg(null), 4000);
    } catch (err) {
      // 失败必须可见：静默吞错会与「取消不了」无法区分（概览页取消的同类体验问题）。
      // 404 是常见情形——该唤醒在别处已被触发/取消，此时更需要如实说明而非装作成功。
      const raw = err instanceof Error ? err.message : String(err);
      const gone = !raw || /no scheduled wakeup|404/i.test(raw);
      setWakeupMsg({
        kind: 'error',
        text: gone
          ? t('agent:profilePage.heartbeatTab.cancelWakeupGone')
          : `${t('agent:profilePage.heartbeatTab.cancelWakeupFailed')}: ${raw}`,
      });
    }
    // 无论成败都刷新：让 UI 回到真实状态，而不是停在用户以为的那个状态。
    refresh();
  };

  if (loading) return <div className="text-xs text-fg-tertiary py-8 text-center">{t('agent:profilePage.heartbeatTab.loading')}</div>;
  if (!data) return <div className="text-xs text-fg-tertiary py-8 text-center">{t('agent:profilePage.heartbeatTab.noData')}</div>;

  const formatDuration = (ms?: number) => {
    if (!ms) return null;
    if (ms < 1000) return `${ms}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
    return `${(ms / 60000).toFixed(1)}m`;
  };

  const formatRelativeTime = (iso?: string) => {
    if (!iso) return null;
    const ms = Date.now() - new Date(iso).getTime();
    if (ms < 0) {
      const abs = Math.abs(ms);
      if (abs < 60000) return t('agent:profilePage.relative.inSeconds', { count: Math.ceil(abs / 1000) });
      if (abs < 3600000) return t('agent:profilePage.relative.inMinutes', { count: Math.ceil(abs / 60000) });
      return t('agent:profilePage.relative.inHours', { hours: (abs / 3600000).toFixed(1) });
    }
    if (ms < 60000) return t('agent:profilePage.relative.secondsAgo', { count: Math.floor(ms / 1000) });
    if (ms < 3600000) return t('agent:profilePage.relative.minutesAgo', { count: Math.floor(ms / 60000) });
    return t('agent:profilePage.relative.hoursAgo', { hours: (ms / 3600000).toFixed(1) });
  };

  return (
    <div className="space-y-4">
      {/* Scheduler + Controls */}
      <Card title={t('agent:profilePage.heartbeatTab.scheduler')} action={
        <div className="flex items-center gap-2">
          <button onClick={refresh} className="text-[10px] text-fg-tertiary hover:text-fg-secondary transition-colors">
            {t('common:refresh')}
          </button>
          <button
            onClick={handleTrigger}
            disabled={triggering || !data.running}
            className="text-[10px] px-2.5 py-1 rounded-md bg-blue-600/20 text-blue-600 hover:bg-blue-600/30 border border-blue-500/30 transition-colors disabled:opacity-40"
          >
            {triggering ? t('agent:profilePage.heartbeatTab.triggering') : t('agent:profilePage.heartbeatTab.triggerNow')}
          </button>
        </div>
      }>
        <div className="grid grid-cols-4 gap-4">
          <StatBox label={t('agent:profilePage.overview.labels.status')} value={data.running ? t('agent:profilePage.heartbeatTab.running') : t('agent:profilePage.heartbeatTab.stopped')} color={data.running ? 'green' : 'gray'} />
          <HeartbeatIntervalEditor agentId={agentId} intervalMs={data.intervalMs} onChanged={refresh} />
          <StatBox label={t('agent:profilePage.heartbeatTab.lastRun')} value={data.lastHeartbeat ? formatRelativeTime(data.lastHeartbeat) ?? t('agent:profilePage.emDash') : t('agent:profilePage.never')} />
          <StatBox label={t('agent:profilePage.heartbeatTab.nextWake')} value={data.nextWakeAt ? formatRelativeTime(data.nextWakeAt) ?? t('agent:profilePage.emDash') : data.running ? t('agent:profilePage.heartbeatTab.pending') : t('agent:profilePage.emDash')} />
        </div>
        <p className="mt-2 text-[10px] text-fg-tertiary leading-relaxed">{t('agent:profilePage.heartbeatTab.rhythmHint')}</p>
        {triggerMsg && (
          <div className="mt-3 text-[11px] text-blue-600 bg-blue-500/10 border border-blue-500/20 rounded-lg px-3 py-2">
            {triggerMsg}
          </div>
        )}
      </Card>

      {/* 唤醒取消的反馈 —— 失败也必须可见（此前这里是静默吞错） */}
      {wakeupMsg && (
        <div className={`text-[11px] rounded-lg px-3 py-2 border ${
          wakeupMsg.kind === 'ok'
            ? 'text-green-600 bg-green-500/10 border-green-500/20'
            : 'text-red-500 bg-red-500/10 border-red-500/20'
        }`}>
          {wakeupMsg.text}
        </div>
      )}

      {/* Scheduled Wakeups */}
      {data.wakeups && data.wakeups.length > 0 && (
        <Card title={t('agent:profilePage.heartbeatTab.wakeupsTitle')} action={<span className="text-[10px] text-fg-tertiary">{t('agent:profilePage.heartbeatTab.wakeupsCount', { count: data.wakeups.length })}</span>}>
          <div className="divide-y divide-gray-800/50 -mx-5">
            {data.wakeups.map(w => (
              <div key={w.id} className="flex items-center gap-2.5 px-5 py-2.5">
                <span className="text-sm shrink-0 opacity-60"><Icon name="alarm" size={14} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-xs text-fg-secondary truncate">{w.note || t('agent:profilePage.heartbeatTab.wakeupNoNote')}</div>
                  <div className="text-[10px] text-fg-tertiary">
                    {formatRelativeTime(w.wakeAt) ?? new Date(w.wakeAt).toLocaleString()}
                    {w.recurringMs ? ` · ${t('agent:profilePage.heartbeatTab.recurring')}` : ''}
                    {` · ${w.deliveryMode === 'in_session' ? t('agent:profilePage.heartbeatTab.deliveryInSession') : t('agent:profilePage.heartbeatTab.deliveryMailbox')}`}
                  </div>
                </div>
                <button
                  onClick={() => handleCancelWakeup(w.id)}
                  className="text-[10px] px-2 py-0.5 rounded text-fg-tertiary hover:text-red-500 hover:bg-red-500/10 transition-colors shrink-0"
                >
                  {t('agent:profilePage.heartbeatTab.cancelWakeup')}
                </button>
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Pending Async Operations */}
      {data.pendingCallbacks && data.pendingCallbacks.length > 0 && (
        <Card title={t('agent:profilePage.heartbeatTab.pendingOpsTitle')} action={<span className="text-[10px] text-fg-tertiary">{t('agent:profilePage.heartbeatTab.pendingOpsCount', { count: data.pendingCallbacks.length })}</span>}>
          <div className="divide-y divide-gray-800/50 -mx-5">
            {data.pendingCallbacks.map(c => (
              <div key={c.id} className="flex items-center gap-2.5 px-5 py-2.5">
                <span className="text-sm shrink-0 opacity-60"><Icon name={c.type === 'background_exec' ? 'gear' : 'reply'} size={14} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-xs text-fg-secondary truncate font-mono">{c.label}</div>
                  <div className="text-[10px] text-fg-tertiary">
                    {t(`agent:profilePage.heartbeatTab.callbackType.${c.type}`)}
                    {` · ${t('agent:profilePage.heartbeatTab.timesOut')} ${formatRelativeTime(c.timeoutAt) ?? new Date(c.timeoutAt).toLocaleString()}`}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Last Heartbeat Summary */}
      {data.lastSummary && (
        <Card title={t('agent:profilePage.heartbeatTab.lastSummary')} action={
          data.lastSummaryAt ? <span className="text-[10px] text-fg-tertiary">{new Date(data.lastSummaryAt).toLocaleString()}</span> : undefined
        }>
          <div className="bg-surface-primary/50 rounded-lg px-4 py-3">
            <MarkdownMessage content={data.lastSummary} className="text-xs text-fg-secondary leading-relaxed" />
          </div>
        </Card>
      )}

      {/* Recent Runs */}
      {recentRuns.length > 0 ? (
        <Card title={t('agent:profilePage.heartbeatTab.recentRuns')} action={<span className="text-[10px] text-fg-tertiary">{t('agent:profilePage.heartbeatTab.runsThisSession', { count: recentRuns.length })}</span>}>
          <div className="divide-y divide-gray-800/50 -mx-5">
            {[...recentRuns].reverse().map(act => {
              const isExpanded = expandedRunId === act.id;
              return (
                <div key={act.id}>
                  <button
                    onClick={() => setExpandedRunId(isExpanded ? null : act.id)}
                    className="w-full flex items-center gap-2.5 px-5 py-2.5 text-left transition-colors hover:bg-surface-elevated/40 cursor-pointer"
                  >
                    <span className="w-2 h-2 rounded-full shrink-0 bg-blue-400" />
                    <span className="text-xs text-fg-secondary flex-1 truncate">{act.label}</span>
                    <span className="text-[10px] text-fg-tertiary shrink-0">{t('agent:profilePage.heartbeatTab.actionsCount', { count: act.logCount })}</span>
                    <span className="text-[10px] text-fg-tertiary shrink-0">{new Date(act.startedAt).toLocaleString()}</span>
                    <svg className={`w-3 h-3 text-fg-tertiary shrink-0 transition-transform ${isExpanded ? 'rotate-180' : ''}`} viewBox="0 0 12 12" fill="currentColor">
                      <path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                    </svg>
                  </button>
                  {isExpanded && (
                    <div className="border-t border-border-default/60 bg-surface-primary/40">
                      <ActivityLog agentId={agentId} activityId={act.id} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </Card>
      ) : !data.lastHeartbeat ? (
        <Card title={t('agent:profilePage.heartbeatTab.recentRuns')}>
          <div className="flex flex-col items-center justify-center py-8 text-center">
            <div className="text-xl mb-2 opacity-40"><Icon name="heart" size={24} /></div>
            <p className="text-xs text-fg-tertiary">{t('agent:profilePage.heartbeatTab.noRunsYet')}</p>
            <p className="text-[10px] text-fg-tertiary mt-1">
              {data.running
                ? t('agent:profilePage.heartbeatTab.firstHeartbeatSoon', { when: formatDuration(data.intervalMs - data.uptimeMs % data.intervalMs) ?? t('agent:profilePage.heartbeatTab.soon') })
                : t('agent:profilePage.heartbeatTab.schedulerStopped')}
            </p>
            {data.running && (
              <button onClick={handleTrigger} disabled={triggering}
                className="mt-3 text-[10px] px-3 py-1.5 rounded-md bg-blue-600/15 text-blue-600 hover:bg-blue-600/25 border border-blue-500/25 transition-colors disabled:opacity-40">
                {triggering ? t('agent:profilePage.heartbeatTab.triggering') : t('agent:profilePage.heartbeatTab.runFirstNow')}
              </button>
            )}
          </div>
        </Card>
      ) : null}
    </div>
  );
}

// ─── Task Log ────────────────────────────────────────────────────────────────

function TaskLog({ taskId, isLive }: { taskId: string; isLive: boolean }) {
  const { t } = useTranslation('agent');
  const [logs, setLogs] = useState<TaskLogEntry[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true); setStreamingText('');
    api.tasks.getLogs(taskId).then(d => { setLogs(d.logs); setLoading(false); }).catch(() => setLoading(false));
  }, [taskId]);

  useEffect(() => {
    if (!isLive) return;
    const unsubLog = wsClient.on('task:log', (event) => {
      const p = event.payload;
      if (p.taskId !== taskId) return;
      const entry: TaskLogEntry = { id: p.id as string, taskId: p.taskId as string, agentId: p.agentId as string, seq: p.seq as number, type: p.logType as string, content: p.content as string, metadata: p.metadata as Record<string, unknown> | undefined, createdAt: p.createdAt as string };
      setLogs(prev => { if (entry.id && prev.some(e => e.id === entry.id)) return prev; return [...prev, entry]; });
      if (entry.type === 'text') setStreamingText('');
    });
    const unsubDelta = wsClient.on('task:log:delta', (event) => {
      const p = event.payload;
      if (p.taskId !== taskId) return;
      setStreamingText(prev => prev + (p.text as string));
    });
    return () => { unsubLog(); unsubDelta(); };
  }, [taskId, isLive]);

  if (loading) return <div className="px-4 py-3 text-xs text-fg-tertiary">{t('profilePage.taskLog.loading')}</div>;
  if (logs.length === 0 && !streamingText) return <div className="px-4 py-3 text-xs text-fg-tertiary">{t('profilePage.taskLog.noLogs')}</div>;

  const streamEntries: ExecutionStreamEntryUI[] = logs.map(l => taskLogToStreamEntry(l));

  return (
    <div className="px-3 py-2">
      <ProcessTimeline entries={streamEntries} isStreaming={isLive} streamingText={streamingText} />
    </div>
  );
}


// ─── Activity Log (Heartbeat / A2A) ─────────────────────────────────────────

function ActivityLog({ agentId, activityId, isLive = false }: { agentId: string; activityId: string; isLive?: boolean }) {
  const { t } = useTranslation('agent');
  const [logs, setLogs] = useState<AgentActivityLogEntry[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    api.agents.getActivityLogs(agentId, activityId)
      .then(d => { setLogs(d.logs); setLoading(false); })
      .catch(() => setLoading(false));
  }, [agentId, activityId]);

  useEffect(() => {
    if (!isLive) return;
    const unsub = wsClient.on('agent:activity_log', (event) => {
      const p = event.payload;
      if (p.agentId !== agentId || p.activityId !== activityId) return;
      const entry: AgentActivityLogEntry = {
        seq: p.seq as number,
        type: p.type as AgentActivityLogEntry['type'],
        content: p.content as string,
        metadata: p.metadata as Record<string, unknown> | undefined,
        createdAt: p.createdAt as string,
      };
      setLogs(prev => {
        if (prev.some(e => e.seq === entry.seq)) return prev;
        return [...prev, entry];
      });
    });
    return unsub;
  }, [agentId, activityId, isLive]);

  if (loading) return <div className="px-4 py-3 text-xs text-fg-tertiary">{t('profilePage.activityLog.loading')}</div>;
  if (logs.length === 0) return <div className="px-4 py-3 text-xs text-fg-tertiary">{t('profilePage.activityLog.noLogs')}</div>;

  const streamEntries: ExecutionStreamEntryUI[] = logs.map(e => activityLogToStreamEntry(e, activityId, agentId)).filter((e): e is ExecutionStreamEntryUI => e !== null);

  return (
    <div className="px-3 py-2">
      <ProcessTimeline entries={streamEntries} isStreaming={isLive} />
    </div>
  );
}

// ─── Shared UI ───────────────────────────────────────────────────────────────

function Card({ title, action, children }: { title: React.ReactNode; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="bg-surface-elevated rounded-xl p-5">
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider">{title}</h3>
        {action}
      </div>
      {children}
    </div>
  );
}

function KV({ label, mono, children }: { label: string; mono?: boolean; children: React.ReactNode }) {
  return (<div className="flex flex-col gap-0.5"><span className="text-[10px] text-fg-tertiary">{label}</span><span className={`text-xs text-fg-secondary ${mono ? 'font-mono text-[10px]' : ''}`}>{children}</span></div>);
}

function StatBox({ label, value, color }: { label: string; value: string; color?: string }) {
  const c = color === 'green' ? 'text-green-500' : color === 'blue' ? 'text-blue-400' : color === 'indigo' ? 'text-brand-500' : color === 'red' ? 'text-red-400' : 'text-fg-secondary';
  return (<div className="flex items-baseline gap-1.5"><span className={`text-sm font-semibold ${c}`}>{value}</span><span className="text-[10px] text-fg-tertiary">{label}</span></div>);
}

const HEARTBEAT_PRESETS_MS = [
  30 * 60 * 1000,
  60 * 60 * 1000,
  3 * 60 * 60 * 1000,
  6 * 60 * 60 * 1000,
  12 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000,
];
const HEARTBEAT_MIN_MINUTES = 5;
const HEARTBEAT_MAX_MINUTES = 24 * 60;

// Editable safety-net interval control (mirrors the StatBox layout).
function HeartbeatIntervalEditor({ agentId, intervalMs, onChanged }: { agentId: string; intervalMs: number; onChanged: () => void }) {
  const { t } = useTranslation(['agent', 'common']);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showCustom, setShowCustom] = useState(false);
  const [customMin, setCustomMin] = useState(String(Math.round(intervalMs / 60000)));

  const presetLabel = (ms: number) =>
    ms % (60 * 60 * 1000) === 0
      ? t('agent:profilePage.heartbeatTab.intervalHours', { count: ms / (60 * 60 * 1000) })
      : t('agent:profilePage.heartbeatTab.intervalMinutes', { count: Math.round(ms / 60000) });

  const apply = async (ms: number) => {
    setSaving(true);
    setError(null);
    try {
      await api.agents.updateConfig(agentId, { heartbeatIntervalMs: ms });
      onChanged();
    } catch (err) {
      setError(String(err).replace('Error: ', ''));
    }
    setSaving(false);
  };

  const onSelectChange = (e: ChangeEvent<HTMLSelectElement>) => {
    if (e.target.value === 'custom') {
      setShowCustom(true);
      return;
    }
    setShowCustom(false);
    void apply(Number(e.target.value));
  };

  const applyCustom = () => {
    const min = Math.round(Number(customMin));
    if (!Number.isFinite(min) || min < HEARTBEAT_MIN_MINUTES || min > HEARTBEAT_MAX_MINUTES) {
      setError(t('agent:profilePage.heartbeatTab.intervalRangeHint'));
      return;
    }
    void apply(min * 60 * 1000);
  };

  const isPreset = HEARTBEAT_PRESETS_MS.includes(intervalMs);
  const selectValue = showCustom || !isPreset ? 'custom' : String(intervalMs);

  return (
    <div className="flex flex-col gap-1">
      <span className="text-[10px] text-fg-tertiary">{t('agent:profilePage.heartbeatTab.safetyNetInterval')}</span>
      <select
        value={selectValue}
        onChange={onSelectChange}
        disabled={saving}
        className="text-xs bg-bg-secondary border border-gray-700/50 rounded-md px-1.5 py-1 text-fg-secondary focus:outline-none focus:border-blue-500/50 disabled:opacity-40"
      >
        {!isPreset && <option value={String(intervalMs)}>{presetLabel(intervalMs)}</option>}
        {HEARTBEAT_PRESETS_MS.map(ms => (
          <option key={ms} value={String(ms)}>{presetLabel(ms)}</option>
        ))}
        <option value="custom">{t('agent:profilePage.heartbeatTab.intervalCustom')}</option>
      </select>
      {(showCustom || !isPreset) && (
        <div className="flex items-center gap-1.5 mt-1">
          <input
            type="number"
            min={HEARTBEAT_MIN_MINUTES}
            max={HEARTBEAT_MAX_MINUTES}
            value={customMin}
            onChange={e => setCustomMin(e.target.value)}
            disabled={saving}
            className="w-16 text-xs bg-bg-secondary border border-gray-700/50 rounded-md px-1.5 py-1 text-fg-secondary focus:outline-none focus:border-blue-500/50 disabled:opacity-40"
          />
          <span className="text-[10px] text-fg-tertiary">{t('agent:profilePage.heartbeatTab.intervalCustomUnit')}</span>
          <button
            onClick={applyCustom}
            disabled={saving}
            className="text-[10px] px-2 py-1 rounded-md bg-blue-600/20 text-blue-600 hover:bg-blue-600/30 border border-blue-500/30 transition-colors disabled:opacity-40"
          >
            {saving ? t('agent:profilePage.heartbeatTab.intervalSaving') : t('agent:profilePage.heartbeatTab.intervalSave')}
          </button>
        </div>
      )}
      {error && <span className="text-[10px] text-red-400">{error}</span>}
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <div className="text-xs text-fg-tertiary py-6 text-center">{text}</div>;
}

function fmtBytesLocal(bytes: number): string {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, i);
  return `${val < 10 ? val.toFixed(1) : Math.round(val)} ${units[i]}`;
}

// ─── Mind Tab (Mailbox & Attention) ──────────────────────────────────────────

const PRIORITY_KEYS: Record<number, string> = { 0: '0', 1: '1', 2: '2', 3: '3', 4: '4' };
const PRIORITY_COLORS: Record<number, string> = { 0: 'text-red-500', 1: 'text-amber-500', 2: 'text-fg-secondary', 3: 'text-fg-tertiary', 4: 'text-fg-tertiary/60' };
const DECISION_COLORS: Record<string, string> = {
  pick: 'bg-brand-500/20 text-brand-500',
  continue: 'bg-gray-500/20 text-gray-500',
  preempt: 'bg-amber-500/20 text-amber-500',
  merge: 'bg-blue-500/20 text-blue-500',
  defer: 'bg-purple-500/20 text-purple-500',
  delegate: 'bg-green-500/20 text-green-500',
  drop: 'bg-red-500/20 text-red-500',
};
const ATTENTION_COLORS: Record<string, string> = {
  idle: 'bg-green-500/20 text-green-500',
  focused: 'bg-brand-500/20 text-brand-500',
  deciding: 'bg-amber-500/20 text-amber-500',
};

// Icons and category membership come from the registry projection
// (lib/mailboxTypeMeta.ts) and are kept honest by
// packages/shared/test/mailbox-type-mirror.test.ts. The local map that used to
// live here had silently lost `workflow_update` and `callback_result`.
/**
 * 工作记录左栏的**实体类别**筛选：不再是 mailbox 源类型分类（交互/任务/通知/系统）——
 * 左栏列的是**实体**（任务 / 需求 / 会话 / 未归属），拿源类型筛选只会让人问「一条任务评论
 * 该算任务还是交互」。实体类别是左栏自己的轴。
 */
const ENTITY_FILTER_KEYS = ['all', 'task', 'requirement', 'channel', 'none'] as const;

const STATUS_COLORS: Record<string, string> = {
  completed: 'bg-green-500', processing: 'bg-blue-400 animate-pulse',
  deferred: 'bg-purple-400', merged: 'bg-brand-400', queued: 'bg-amber-400',
  // C3：`dropped` 终态已删（读路径归一为 bounced），这里给两个新退信态上色。
  bounced: 'bg-red-500', catch_all: 'bg-red-700',
};

const ACTIVITY_FILTER_KEYS: Array<AgentActivityType | 'all'> = ['all', 'task', 'chat', 'heartbeat', 'a2a', 'internal', 'respond_in_session'];

const ACTIVITY_ICONS: Record<string, IconName> = {
  task: 'check-square', chat: 'message', heartbeat: 'heart', a2a: 'link', internal: 'gear', respond_in_session: 'reply',
};

const STATUS_DISPLAY_COLORS: Record<string, string> = {
  pending: 'text-gray-400',
  assigned: 'text-blue-400',
  in_progress: 'text-brand-400',
  completed: 'text-green-400',
  failed: 'text-red-400',
  cancelled: 'text-gray-500',
  review: 'text-amber-400',
  approved: 'text-green-500',
  rejected: 'text-red-500',
  draft: 'text-gray-400',
};

/**
 * Extract the actual comment text from a mailbox content payload.
 * The content typically looks like:
 *   `... Comment from Author: <actual text>\n\n**MANDATORY ...`
 * We extract just the user-written comment, trimmed to a reasonable preview length.
 */
function extractCommentText(content: string): string | undefined {
  // Pattern: "Comment from AuthorName: actual comment text"
  const m = content.match(/Comment from .+?:\s*(.+?)(?:\n\n\*\*MANDATORY|\n\n---|\n\n\[|$)/s);
  if (m?.[1]) {
    const text = m[1].trim().replace(/\n/g, ' ');
    if (text.length > 80) return text.slice(0, 80) + '…';
    return text;
  }
  return undefined;
}

/**
 * Extract user-friendly display title and optional subtitle from a mailbox item,
 * replacing raw prompt text with structured information.
 */
function getMailboxItemDisplay(item: import('../api.ts').EnrichedMailboxItem, t: TFunction): { title: string; subtitle?: string; badge?: { label: string; color: string } } {
  const payload = item.payload;
  const summary = payload?.summary ?? '';
  const content = payload?.content ?? '';
  const sender = item.metadata?.senderName as string | undefined;

  switch (item.sourceType) {
    case 'task_status_update': {
      const titleMatch = summary.match(/^Task "(.+?)" status:/);
      const statusMatch = summary.match(/status:\s*(\S+)\s*→\s*(\S+)/);
      const taskTitle = titleMatch?.[1] ?? summary;
      if (statusMatch) {
        const from = statusMatch[1];
        const to = statusMatch[2];
        const fromLabel = taskStatusLabel(from, t);
        const fromColor = STATUS_DISPLAY_COLORS[from] ?? 'text-fg-tertiary';
        const toLabel = taskStatusLabel(to, t);
        const toColor = STATUS_DISPLAY_COLORS[to] ?? 'text-fg-secondary';
        return {
          title: taskTitle,
          subtitle: t('agent:profilePage.mind.mailbox.statusArrow', { from: fromLabel, to: toLabel }),
          badge: { label: toLabel, color: toColor },
        };
      }
      const execMatch = summary.match(/^Task:\s*(.+)/);
      if (execMatch) return { title: execMatch[1] };
      return { title: taskTitle };
    }

    case 'task_comment': {
      const m = parseCommentSummary(summary);
      const commentText = extractCommentText(content);
      if (m) {
        const sub = commentText
          ? t('agent:profilePage.mind.mailbox.commentFromAuthor', { author: m.author, text: commentText })
          : t('agent:profilePage.mind.mailbox.commentFrom', { name: m.author });
        return { title: m.subject, subtitle: sub };
      }
      return { title: summary };
    }

    case 'requirement_update': {
      const titleMatch = summary.match(/^Requirement "(.+?)"\s+(.*)/);
      if (titleMatch) return { title: titleMatch[1], subtitle: titleMatch[2] };
      return { title: summary };
    }

    case 'requirement_comment': {
      const m = parseCommentSummary(summary);
      const commentText = extractCommentText(content);
      if (m) {
        const sub = commentText
          ? t('agent:profilePage.mind.mailbox.commentFromAuthor', { author: m.author, text: commentText })
          : t('agent:profilePage.mind.mailbox.commentFrom', { name: m.author });
        return { title: m.subject, subtitle: sub };
      }
      return { title: summary };
    }

    case 'human_chat': {
      const preview = content.slice(0, 120).replace(/\n/g, ' ');
      return {
        title: sender ? t('agent:profilePage.mind.mailbox.chatFrom', { sender }) : t('agent:profilePage.mind.mailbox.humanChat'),
        subtitle: preview + (content.length > 120 ? '…' : ''),
      };
    }

    case 'a2a_message': {
      const preview = content.slice(0, 120).replace(/\n/g, ' ');
      return {
        title: sender ? t('agent:profilePage.mind.mailbox.messageFrom', { sender }) : t('agent:profilePage.mind.mailbox.agentMessage'),
        subtitle: preview + (content.length > 120 ? '…' : ''),
      };
    }

    case 'mention': {
      const m = summary.match(/from (.+)$/);
      const commentText = extractCommentText(content);
      return {
        title: m ? t('agent:profilePage.mind.mailbox.mentionedBy', { name: m[1] }) : t('agent:profilePage.mind.mailbox.mention'),
        subtitle: commentText || undefined,
      };
    }

    case 'review_request': {
      const preview = content.slice(0, 120).replace(/\n/g, ' ');
      return {
        title: sender ? t('agent:profilePage.mind.mailbox.reviewRequestFrom', { sender }) : t('agent:profilePage.mind.mailbox.reviewRequest'),
        subtitle: preview + (content.length > 120 ? '…' : ''),
      };
    }

    case 'session_reply': {
      const preview = content.slice(0, 120).replace(/\n/g, ' ');
      return {
        title: sender ? t('agent:profilePage.mind.mailbox.replyInSession', { sender }) : t('agent:profilePage.mind.mailbox.sessionReply'),
        subtitle: preview + (content.length > 120 ? '…' : ''),
      };
    }

    case 'heartbeat':
      return { title: t('agent:profilePage.mind.mailbox.scheduledHeartbeat') };

    case 'daily_report':
      return { title: t('agent:profilePage.mind.mailbox.dailyReport') };

    case 'memory_consolidation':
      return { title: t('agent:profilePage.mind.mailbox.memoryConsolidation') };

    case 'system_event': {
      const annoMatch = summary.match(/^\[Announcement]\s*(.+)/);
      if (annoMatch) return { title: annoMatch[1], subtitle: t('agent:profilePage.mind.mailbox.systemAnnouncement') };
      return { title: summary || t('agent:profilePage.mind.mailbox.systemEvent') };
    }

    default:
      return { title: summary || item.sourceType };
  }
}

function MindTab({ agentId, highlightId, agentStatus, canManageAgents }: { agentId: string; highlightId?: string; agentStatus?: string; canManageAgents?: boolean }) {
  const { t } = useTranslation(['agent', 'common', 'team']);
  const [mind, setMind] = useState<import('../api.ts').AgentMindState | null>(null);
  const [mailbox, setMailbox] = useState<import('../api.ts').AgentMailboxResponse | null>(null);
  const [loading, setLoading] = useState(true);
  /** 左栏实体类别筛选（task / requirement / channel / none）。 */
  const [entityKind, setEntityKind] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  /** 左栏实体类别计数（服务端在整段历史上聚合，不受当前页影响）。 */
  const [kindCounts, setKindCounts] = useState<Record<string, number>>({});
  /** 状态筛选片的计数（已按实体类别限定）。 */
  const [statusCounts, setStatusCounts] = useState<Record<string, number>>({});
  /** 「陈旧处理中」条数 —— 服务端权威读数（与「清理」按钮同一判据），不是可见那页的行数。 */
  const [staleProcessingCount, setStaleProcessingCount] = useState(0);
  const [expandedId, setExpandedId] = useState<string | null>(highlightId ?? null);
  const [highlightedId, setHighlightedId] = useState<string | null>(highlightId ?? null);
  const [queueExpanded, setQueueExpanded] = useState(false);
  const [notebookExpanded, setNotebookExpanded] = useState(false);
  const [cancelConfirmId, setCancelConfirmId] = useState<string | null>(null);
  const PAGE = 50;
  /**
   * 传统分页：0-based 页码 + 是否还有下一页。
   *
   * 翻页**整页替换**列表，不再自动追加。自动追加这条路只要「追加 → 依赖变化 →
   * 重新判定」三者同时成立就会退化成自我触发的连发（实测：加载期间一直卡，加载完
   * 就不卡），分页没有这个问题：每一页都是用户主动点出来的。
   */
  const [page, setPage] = useState(0);
  const [hasNext, setHasNext] = useState(false);
  const pageRef = useRef(0);
  /** 左栏：服务端聚合的实体分组（分页）。右栏：选中实体的全部记录（不分页）。 */
  const [serverGroups, setServerGroups] = useState<Array<{ key: string; kind: string; id: string; name: string; count: number; units: number; latestAt: string }>>([]);
  /** 左栏滚动加载（滑到底自动追加下一页实体）。 */
  const groupsEndRef = useRef<HTMLDivElement | null>(null);
  const hasNextRef = useRef(false);
  const groupsLoadingRef = useRef(false);
  const QUEUE_COLLAPSE_THRESHOLD = 3;
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);

  // C9-B：「在跑」只由 work_units 回答 —— 与 RunningWorkUnits 同一个权威，
  // 不再从 activity 的 endedAt 推断（僵尸行曾因此在 UI 上永远显示「在跑」）。
  const [runningUnitRefs, setRunningUnitRefs] = useState<Set<string>>(new Set());
  /** 工作记录左栏选中的 work unit。`undefined` = 默认选最上面（最近）那个。 */
  const [unitKey, setUnitKey] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const loadRunning = () => {
      api.agents.workUnits(agentId, 'running')
        .then(r => {
          if (cancelled) return;
          // 每 15s 新建一个 Set 会让 setState **恒判不等** → 无论有没有变化都重渲染
          // 整块工作记录。内容没变就把 prev 原样返回，把轮询成本降到零。
          setRunningUnitRefs(prev => {
            const next = liveRefSet(r.units);
            if (prev.size === next.size && [...next].every(x => prev.has(x))) return prev;
            return next;
          });
        })
        .catch(() => { /* 读不到就不主张在跑 */ });
    };
    void loadRunning();
    const timer = window.setInterval(loadRunning, 15000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [agentId]);

  const load = useCallback(async (reset = true, pageNo?: number) => {
    const target = Math.max(0, pageNo ?? pageRef.current);
    if (reset) setLoading(true);
    try {
      const kindParam = entityKind === 'all' ? undefined : entityKind;
      const statusParam = statusFilterParam(statusFilter);
      const [m, gr] = await Promise.all([
        api.agents.getMindState(agentId),
        api.agents.getMailbox(agentId, { mode: 'groups', limit: PAGE, offset: target * PAGE, entityKind: kindParam, status: statusParam }),
      ]);
      setMind(m);
      const raw = gr as unknown as {
        groups?: Array<{ key: string; kind: string; id: string; name: string; count: number; units: number; latestAt: string }>;
        hasNext?: boolean;
        kindCounts?: Record<string, number>;
        statusCounts?: Record<string, number>;
        staleProcessingCount?: number;
      };
      const gs = raw.groups ?? [];
      // 页码用 ref 承接：`load` 的身份不能随翻页变化，否则依赖它的 effect
      // （以及实时刷新订阅）会反复重新装载。
      pageRef.current = target;
      setPage(target);
      hasNextRef.current = Boolean(raw.hasNext);
      setHasNext(Boolean(raw.hasNext));
      setServerGroups(gs);
      setKindCounts(raw.kindCounts ?? {});
      setStatusCounts(raw.statusCounts ?? {});
      if (typeof raw.staleProcessingCount === 'number') setStaleProcessingCount(raw.staleProcessingCount);
      // 【为什么必须重新选一次】筛选变了之后，旧选中的实体很可能**不在新列表里**：
      // 此时右栏还在拉那个旧实体（表头却回退显示第一个）→「左栏变了、右栏没变」。
      // 常驻的 Loop 组是前端注入的（服务端聚合里本来就没有它），单独放行。
      setUnitKey(prev => {
        const loopKey = `channel:loop_${agentId}`;
        const noFilter = entityKind === 'all' && statusFilter === 'all';
        if (prev && ((noFilter && prev === loopKey) || gs.some(g => g.key === prev))) return prev;
        return gs.find(g => g.key)?.key ?? null;
      });
    } catch { /* ignore */ }
    setLoading(false);
  }, [agentId, entityKind, statusFilter]);

  /**
   * 右栏：选中实体的**全部记录**（不分页）。
   *
   * 左栏翻页只换实体列表；右栏只跟「选中的那个实体」走，一次拉全。
   */
  useEffect(() => {
    if (!unitKey) return;
    let cancelled = false;
    (async () => {
      try {
        // 右栏只跟「选中的实体 + 状态筛选」：实体类别已由选中的 key 本身回答。
        const statusParam = statusFilterParam(statusFilter);
        const r = await api.agents.getMailbox(agentId, { entity: unitKey, status: statusParam });
        if (!cancelled) {
          setMailbox(prev => (prev ? { ...prev, history: r.history } : r));
          if (typeof r.staleProcessingCount === 'number') setStaleProcessingCount(r.staleProcessingCount);
        }
      } catch { /* 取不到就保持现状 */ }
    })();
    return () => { cancelled = true; };
  }, [agentId, unitKey, statusFilter]);

  /**
   * 滑到底追加下一页**实体**（左栏）。
   *
   * 分页搬到服务端后，一页只是 20 个实体（几十字节一条），追加不再触发任何
   * 「重新分组 / 合并 / 全量重算」—— 所以自动加载在这里是安全的。
   * 依赖里不放 `serverGroups`：否则每次追加都换新身份，带动 observer 重建（旧的连发 bug）。
   */
  const loadMoreGroups = useCallback(async () => {
    if (groupsLoadingRef.current || !hasNextRef.current) return;
    groupsLoadingRef.current = true;
    const nextPage = pageRef.current + 1;
    try {
      const kindParam = entityKind === 'all' ? undefined : entityKind;
      const statusParam = statusFilterParam(statusFilter);
      const gr = await api.agents.getMailbox(agentId, { mode: 'groups', limit: PAGE, offset: nextPage * PAGE, entityKind: kindParam, status: statusParam });
      const raw = gr as unknown as { groups?: Array<{ key: string; kind: string; id: string; name: string; count: number; units: number; latestAt: string }>; hasNext?: boolean };
      const gs = raw.groups ?? [];
      pageRef.current = nextPage;
      setPage(nextPage);
      hasNextRef.current = Boolean(raw.hasNext);
      setHasNext(Boolean(raw.hasNext));
      setServerGroups(prev => [...prev, ...gs]);
    } catch { /* 下一页取不到就停在这里，不弹错 */ }
    finally { groupsLoadingRef.current = false; }
  }, [agentId, entityKind, statusFilter]);

  useEffect(() => {
    const el = groupsEndRef.current;
    if (!el || !hasNext) return;
    // root 必须是左栏自己的滚动容器：IO 默认 root 是视口，容器内滚动它感知不到。
    const io = new IntersectionObserver((entries) => {
      if (!entries.some(e => e.isIntersecting)) return;
      if (groupsLoadingRef.current) return;
      void loadMoreGroups().finally(() => {
        // IO **只在相交状态变化时**回调。追加后哨兵仍在视口里 → 不会再有回调
        // → 加载停死（上一版就是这么把「加载更多」弄没的）。强制重新判定一次：
        // 还在视口就继续拉下一页，滑出视口就自然停下。
        const node = groupsEndRef.current;
        if (node) { io.unobserve(node); io.observe(node); }
      });
    }, { root: el.parentElement, rootMargin: '120px' });
    io.observe(el);
    return () => io.disconnect();
  }, [loadMoreGroups, hasNext]);

  /** 丢弃：只丢这一条 mailbox 项，带理由（可回溯）——终态是 bounced(stale_signal) 并进 catch-all 概览。 */
  const handleDrop = useCallback(async (itemId: string) => {
    setActionBusyId(itemId);
    try {
      await api.agents.dropMailboxItem(agentId, itemId, 'operator');
      await load();
    } catch { /* ignore */ }
    finally { setActionBusyId(null); }
  }, [agentId, load]);

  /** 翻到指定页（整页替换，不追加）。 */
  const goToPage = useCallback((next: number) => {
    const target = Math.max(0, next);
    if (target === pageRef.current) return;
    void load(true, target);
  }, [load]);
  /**
   * 分组结果只在「历史变了」时重算。
   *
   * 旧写法把 `groupByEntity(mailbox.history)` 写在 render 里，而 MindTab 还有
   * 一个 15s 的在跑轮询会触发 render（以及用户每次展开/收起卡片）—— 于是每翻一页
   * 之后，**每一次 render 都要重新分组 + 排序 + 每组去重**，行数越多越卡。
   */
  /**
   * 左栏的实体列表来自**服务端聚合**（`mode=groups`）：聚合在整段历史上做，
   * 所以计数不会随当前页漂移；翻页只翻实体，不翻记录。
   * 决策循环是常驻实体：没有记录时也固定出现在第一位。
   */
  const memoGroups = useMemo(() => {
    // 带了筛选时**不**插常驻 Loop：那是「全局无主信号」的子，与当前筛选无关，
    // 强行插进去就会出现「筛选为空却还显示 0 条 · 0 轮」的怪状。
    const noFilter = entityKind === 'all' && statusFilter === 'all';
    if (!noFilter) return serverGroups;
    const loopKey = `channel:loop_${agentId}`;
    if (serverGroups.some(g => g.key === loopKey)) return serverGroups;
    return [
      { key: loopKey, kind: 'channel', id: `loop_${agentId}`, name: '', count: 0, units: 0, latestAt: '' },
      ...serverGroups,
    ];
  }, [serverGroups, agentId, entityKind, statusFilter]);
  /**
   * 右栏单次最多渲染多少条记录。
   *
   * 旧写法把选中组的**全部** items 一次性挂进 DOM：自动加载每次 append 50 条，
   * 滚 10 次就是 500 个重卡片（每张带决策、活动、操作区）。未归属那一组实测能到
   * 231 条，直接就是主线程卡顿源。这里给渲染硬上限，超出部分按住「显示更多」再展开
   * —— **数据不丢，只是不进 DOM**。
   */
  const GROUP_RENDER_CAP = 60;
  const [groupCap, setGroupCap] = useState(GROUP_RENDER_CAP);
  /** 窄容器下右栏是「右侧抽屉」而不是堆在下面。 */
  const [drawerOpen, setDrawerOpen] = useState(false);
  /**
   * 列表接口把正文截到 800 字（否则 50 条 = **2.68MB**，实测 human_chat 单条约 100KB），
   * 展开时再按 id 取全文并缓存在这里。取不到就继续显示摘要，不阻塞展开。
   */
  const [fullContent, setFullContent] = useState<Record<string, string>>({});
  const loadFullContent = useCallback(async (id: string) => {
    try {
      const r = await api.agents.getMailbox(agentId, { itemId: id });
      const full = (r.history?.[0]?.payload as { content?: string } | undefined)?.content;
      if (typeof full === 'string') setFullContent(prev => ({ ...prev, [id]: full }));
    } catch { /* 取不到全文就保持摘要，不弹错 */ }
  }, [agentId]);
  // 自动追加（哨兵 + IntersectionObserver）已整体移除，改为底部传统分页。

  // 「运行与注意力」stale processing 手动恢复入口（docs/records/message-stop-cancel-fix-plan.md §2.6 步骤 2c）：
  // 把卡在 processing 的陈旧行（无认领/租约已过期）标为 bounced(lease_expired) 并归集到
  // catch-all 概览，刷新后即自愈，不再只能重启。租约感知，不误杀其它实例/在飞项。
  const recoverStaleMailbox = useCallback(async () => {
    try {
      await api.agents.recoverStaleMailbox(agentId);
    } catch { /* 恢复失败不致命 — 保留原状，下次刷新只看结果 */ }
    await load();
  }, [agentId, load]);

  useEffect(() => {
    setExpandedId(highlightId ?? null);
    setHighlightedId(highlightId ?? null);
    load();
  }, [load, highlightId]);

  // Auto-load more history until the highlighted item appears, then scroll to it
  const autoLoadingForHighlightRef = useRef(false);
  useEffect(() => {
    if (!highlightedId || loading) return;
    const found = mailbox?.history?.some(h => h.id === highlightedId);
    if (found) {
      autoLoadingForHighlightRef.current = false;
      const el = document.getElementById(`mbx-${highlightedId}`);
      if (el) {
        setTimeout(() => el.scrollIntoView({ behavior: 'smooth', block: 'center' }), 100);
        const timer = setTimeout(() => setHighlightedId(null), 3000);
        return () => clearTimeout(timer);
      }
    } else if (hasNext && !autoLoadingForHighlightRef.current) {
      autoLoadingForHighlightRef.current = true;
      (async () => {
        // 分页模式：深链要的那条可能在后几页 —— 逐页往后找，找到就停在那页。
        let p = pageRef.current + 1;
        try {
          for (let guard = 0; guard < 20; guard++) {
            const mb = await api.agents.getMailbox(agentId, { limit: PAGE, offset: p * PAGE });
            if (mb.history.some(h => h.id === highlightedId)) {
              pageRef.current = p;
              setPage(p);
              setMailbox(mb);
              setHasNext((mb.history?.length ?? 0) >= PAGE);
              break;
            }
            if ((mb.history?.length ?? 0) < PAGE) break;
            p++;
          }
        } catch { /* 找不到就停在当前页 */ }
        autoLoadingForHighlightRef.current = false;
      })();
    }
  }, [highlightedId, loading, mailbox, hasNext, agentId]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refresh = (evt: { payload?: unknown }) => {
      if ((evt.payload as { agentId?: string })?.agentId !== agentId) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; load(false); }, 500);
    };
    const unsubs = [
      wsClient.on('agent:mailbox', refresh),
      wsClient.on('agent:decision', refresh),
      wsClient.on('agent:attention', refresh),
      wsClient.on('agent:focus', refresh),
      wsClient.on('agent:update', refresh),
      wsClient.on('agent:triage', refresh),
    ];
    return () => { if (timer) clearTimeout(timer); unsubs.forEach(u => u()); };
  }, [agentId, load]);

  if (loading && !mind) return <div className="text-fg-tertiary text-sm animate-pulse">{t('agent:profilePage.mind.loading')}</div>;

  const queueDepth = mind?.mailboxDepth ?? mind?.queuedItems?.length ?? 0;
  // 「心智」展示的是注意力循环的内部状态。进程停止时该循环不存在，因此所有派生
  // 结论（等待新消息 / 队列应即将被接手 / 有项卡在 processing）都是假的。
  const agentRunning = agentStatusPresentation(agentStatus).running;
  const effectiveAttentionState: string = (() => {
    const raw = mind?.attentionState ?? 'idle';
    if (raw === 'deciding') return 'deciding';
    // Focused without a focus object is a transient race — keep "focused" only when
    // we still have a focus; otherwise fall back. But idle + non-empty queue is NOT
    // truly idle (lost-wakeup / about to pick) — surface as deciding so the UI
    // doesn't claim "waiting for mail" while work is piled up.
    if (raw === 'idle' && queueDepth > 0) return 'deciding';
    if (raw !== 'idle' && !mind?.currentFocus) return 'idle';
    return raw;
  })();

  // 「陈旧处理中」= 服务端权威读数（同一判据：无认领 / 租约过期 / 认领者非本实例）。
  // 旧写法是「当前可见那一页记录里有多少条 status==='processing'」—— 那是把一个实体的
  // 一页当成整个邮箱的结论，于是换个实体/换个筛选条就自相矛盾。
  const hasStaleProcessingItems = agentRunning && staleProcessingCount > 0;
  const hasStuckQueue = (mind?.attentionState ?? 'idle') === 'idle' && queueDepth > 0;

  return (
    <div className="space-y-4">
      {/* ── Current State ── */}
      <section>
        <div className="flex items-center gap-3 mb-3">
          {/* 注意力状态 ≠ 进程状态：`attention.idle` 的意思是「循环在等活」，而进程
              停止时根本没有循环。它曾与进程状态共用「空闲」一词，于是概览页上出现两个
              含义不同的「空闲」，停止后还会声称「等待新消息」。 */}
          {!agentRunning ? (
            <span className="px-2.5 py-1 text-xs font-medium rounded-full bg-gray-500/20 text-fg-tertiary">
              {t('agent:profilePage.mind.agentStopped')}
            </span>
          ) : (
            <span className={`px-2.5 py-1 text-xs font-medium rounded-full ${ATTENTION_COLORS[effectiveAttentionState] ?? 'bg-gray-500/20 text-gray-500'}`}>
              {attentionStateLabel(effectiveAttentionState, t)}
            </span>
          )}
          {!agentRunning ? (
            <span className="text-sm text-fg-tertiary">{t('agent:profilePage.mind.stoppedHint')}</span>
          ) : mind?.currentFocus ? (() => {
            const focusDisplay = getMailboxItemDisplay({
              id: mind.currentFocus.mailboxItemId,
              agentId,
              sourceType: mind.currentFocus.type,
              priority: 0,
              status: 'processing',
              payload: { summary: mind.currentFocus.label, taskId: mind.currentFocus.taskId },
              metadata: {},
              queuedAt: mind.currentFocus.startedAt,
            } as import('../api.ts').EnrichedMailboxItem, t);
            return (
              <span className="text-sm text-fg-secondary inline-flex items-center gap-2">
                <span>
                  <Icon name={mailboxTypeIcon(mind.currentFocus.type)} size={13} />{' '}
                  <span className="text-fg-primary font-medium">{focusDisplay.title}</span>
                  {focusDisplay.subtitle && <span className="text-fg-tertiary ml-1.5 text-xs">{focusDisplay.subtitle}</span>}
                  <span className="text-fg-tertiary ml-2 text-xs">{t('agent:profilePage.mind.since', { time: new Date(mind.currentFocus.startedAt).toLocaleTimeString() })}</span>
                </span>
                {canManageAgents && (
                  <button
                    onClick={() => setCancelConfirmId(mind.currentFocus!.mailboxItemId)}
                    className="px-2 py-0.5 text-[10px] font-medium rounded-md bg-red-500/15 text-red-500 hover:bg-red-500/25 transition-colors shrink-0"
                  >
                    ✕ {t('agent:profilePage.mind.cancelCurrentBtn')}
                  </button>
                )}
              </span>
            );
          })() : hasStuckQueue ? (
            <span className="text-sm text-amber-500">{t('agent:profilePage.mind.queuedButIdle', { count: queueDepth, defaultValue: 'Queue has {{count}} item(s) — attention loop should pick them up…' })}</span>
          ) : effectiveAttentionState === 'deciding' ? (
            <span className="text-sm text-amber-500">{t('agent:profilePage.mind.decidingWaiting', { count: queueDepth })}</span>
          ) : (
            <span className="text-sm text-fg-tertiary">{t('agent:profilePage.mind.idleWaiting')}</span>
          )}
          {/* 【为什么不在这里放启停按钮】启停是 Agent 生命周期，归概览页那颗唯一
              按钮管（OverviewTab）。mind 曾经也画一颗，而概览页把两个区块叠在一起
              渲染，于是同一页出现两个「停止」。这里只留「刷新」。 */}
          <div className="ml-auto flex items-center gap-2">
            <button onClick={() => { load(); }} className="text-xs text-fg-tertiary hover:text-fg-secondary active:text-fg-primary transition-colors">{t('agent:profilePage.mind.refresh')}</button>
          </div>
        </div>

        {agentRunning && hasStaleProcessingItems && (
          <div className="mb-3 px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/30 flex items-center gap-2">
            <span className="text-amber-500 text-sm"><Icon name="alert-triangle" size={14} /></span>
            <span className="text-[11px] text-amber-600 flex-1">{t('agent:profilePage.mind.staleProcessingWarning')}</span>
            {canManageAgents && (
              <button
                onClick={() => { void recoverStaleMailbox(); }}
                className="px-2 py-0.5 text-[10px] font-medium rounded-md bg-amber-500/20 text-amber-700 hover:bg-amber-500/30 transition-colors shrink-0"
              >
                {t('agent:profilePage.mind.recoverStaleBtn')}
              </button>
            )}
          </div>
        )}

        {(mind?.queuedItems?.length ?? 0) > 0 && (() => {
          const items = mind!.queuedItems;
          const shouldCollapse = items.length > QUEUE_COLLAPSE_THRESHOLD;
          const visibleItems = shouldCollapse && !queueExpanded ? items.slice(0, QUEUE_COLLAPSE_THRESHOLD) : items;
          const typeCounts = items.reduce<Record<string, number>>((acc, item) => {
            acc[item.sourceType] = (acc[item.sourceType] ?? 0) + 1;
            return acc;
          }, {});
          return (
            <div className="mb-3">
              <div className="flex items-center gap-2 mb-1.5">
                <h4 className="text-xs font-medium text-amber-500 uppercase tracking-wider">{t('agent:profilePage.mind.queue', { count: items.length })}</h4>
                <div className="flex gap-1.5 flex-wrap">
                  {Object.entries(typeCounts).map(([type, count]) => (
                    <span key={type} className="text-[10px] text-fg-tertiary bg-amber-500/10 px-1.5 py-0.5 rounded">
                      <Icon name={mailboxTypeIcon(type)} size={11} /> {count}
                    </span>
                  ))}
                </div>
              </div>
              <div className="space-y-1">
                {visibleItems.map((item, i) => (
                  <div key={item.id} className="flex items-center gap-2 px-3 py-1.5 rounded bg-amber-500/5 border border-amber-500/20 text-sm">
                    <span className="text-fg-tertiary w-4 text-right text-xs">{i + 1}</span>
                    <span className="text-sm flex items-center"><Icon name={mailboxTypeIcon(item.sourceType)} size={13} /></span>
                    <span className={`text-[10px] ${PRIORITY_COLORS[item.priority] ?? 'text-fg-tertiary'}`}>{t(`agent:profilePage.mind.priority.${PRIORITY_KEYS[item.priority] ?? item.priority}`, { defaultValue: `P${item.priority}` })}</span>
                    <span className="text-fg-secondary truncate flex-1 text-xs">{item.summary}</span>
                    <span className="text-[10px] text-fg-tertiary">{new Date(item.queuedAt).toLocaleTimeString()}</span>
                  </div>
                ))}
                {shouldCollapse && (
                  <button
                    onClick={() => setQueueExpanded(!queueExpanded)}
                    className="w-full text-center text-[11px] text-amber-500 hover:text-amber-400 py-1 transition-colors"
                  >
                    {queueExpanded
                      ? t('agent:profilePage.mind.collapseQueue')
                      : t('agent:profilePage.mind.expandQueue', { count: items.length - QUEUE_COLLAPSE_THRESHOLD })}
                  </button>
                )}
              </div>
            </div>
          );
        })()}
      </section>

      {/* ── Notebook (Cognitive Workspace) ── */}
      {(mind?.notebook?.length ?? 0) > 0 && (() => {
        const nb = sliceNotebookForDisplay(mind!.notebook, notebookExpanded);
        return (
          <section className="bg-surface-elevated rounded-lg border border-border-subtle p-3">
            <details>
              <summary className="flex items-center gap-2 cursor-pointer list-none">
                <span className="text-sm"><Icon name="book" size={14} /></span>
                <h4 className="text-xs font-medium text-fg-secondary uppercase tracking-wider">{t('agent:profilePage.mind.notebook')}</h4>
                <span className="text-[10px] text-fg-muted ml-auto">
                  {t('agent:profilePage.mind.notebookEntries', { count: mind!.notebook!.length })}
                </span>
              </summary>
              <p className="mt-2 text-[10px] text-fg-muted leading-relaxed">{t('agent:profilePage.mind.notebookHint', { count: NOTEBOOK_DISPLAY_LIMIT })}</p>
              <div className="mt-2 space-y-2">
                {nb.visible.map(entry => {
                  const age = formatNotebookAge(entry.updatedAt);
                  const ageLabel = t(`agent:profilePage.relative.${age.unit === 'seconds' ? 'secondsAgo' : age.unit === 'minutes' ? 'minutesAgo' : 'hoursAgo'}`, { count: age.count, hours: age.count });
                  const managedColor = entry.managed === 'system' ? 'text-blue-400' : 'text-emerald-400';
                  return (
                    <div key={entry.key} className="px-3 py-2 rounded bg-surface-overlay border border-border-subtle">
                      <div className="flex items-center gap-2 mb-1">
                        <span className="text-xs font-medium text-fg-primary">{entry.key}</span>
                        <span className={`text-[10px] ${managedColor}`}>[{entry.managed}]</span>
                        <span className="text-[10px] text-fg-muted ml-auto">{ageLabel}</span>
                      </div>
                      <pre className="text-[11px] text-fg-secondary whitespace-pre-wrap break-words leading-relaxed max-h-32 overflow-y-auto">{entry.text.length > 500 ? entry.text.slice(0, 500) + '…' : entry.text}</pre>
                    </div>
                  );
                })}
                {nb.collapsible && (
                  <button
                    onClick={() => setNotebookExpanded(!notebookExpanded)}
                    className="w-full text-center text-[11px] text-accent-primary hover:opacity-80 py-1 transition-colors"
                  >
                    {notebookExpanded
                      ? t('agent:profilePage.mind.collapseQueue')
                      : t('agent:profilePage.mind.expandNotebook', { count: nb.hiddenCount })}
                  </button>
                )}
              </div>
            </details>
          </section>
        );
      })()}

      {/* ── Mailbox History ── */}
      <section>
        <div className="flex items-center gap-2 mb-2">
          <h3 className="text-xs font-medium text-fg-tertiary uppercase tracking-wider">{t('agent:profilePage.mind.mailboxHistory')}</h3>
          <div className="flex gap-1 ml-auto flex-wrap">
            {ENTITY_FILTER_KEYS.map(key => {
              const cnt = key === 'all'
                ? Object.values(kindCounts).reduce((a, b) => a + b, 0)
                : kindCounts[key];
              return (
                <button key={key} onClick={() => setEntityKind(key)}
                  className={`px-2 py-0.5 text-[10px] rounded-md border transition-colors ${
                    entityKind === key
                      ? 'bg-brand-500/20 border-brand-500/40 text-brand-300'
                      : 'bg-surface-elevated border-border-subtle text-fg-secondary hover:bg-surface-overlay'
                  }`}
                >{t(`agent:profilePage.mind.entityFilters.${key}`)}{cnt != null && cnt > 0 && <span className="ml-1 opacity-60">{cnt}</span>}</button>
              );
            })}
          </div>
        </div>
        <div className="flex gap-1 mb-2 flex-wrap">
          {MAILBOX_STATUS_FILTERS.map(f => {
            const sc = statusCounts;
            const cnt = f.key === 'all'
              ? Object.values(sc).reduce((a, b) => a + b, 0)
              : sc[f.key];
            return (
              <button key={f.key} onClick={() => setStatusFilter(f.key)}
                className={`px-2 py-0.5 text-[10px] rounded-md border transition-colors flex items-center gap-1 ${
                  statusFilter === f.key
                    ? 'bg-brand-500/20 border-brand-500/40 text-brand-300'
                    : 'bg-surface-elevated border-border-subtle text-fg-secondary hover:bg-surface-overlay'
                }`}
              >{f.dot && <span className={`w-1.5 h-1.5 rounded-full ${f.dot}`} />}{t(`agent:profilePage.mind.statusFilters.${f.key}`)}{cnt != null && cnt > 0 && <span className="ml-1 opacity-60">{cnt}</span>}</button>
            );
          })}
        </div>

        {serverGroups.length === 0 && !loading && (
          <div className="text-center text-fg-tertiary text-sm py-8">
            {entityKind === 'all' && statusFilter === 'all'
              ? t('agent:profilePage.mind.noHistory', '暂无邮箱历史')
              : t('agent:profilePage.mind.noMatch', '这个筛选下没有记录')}
          </div>
        )}

        {/* 工作记录：左 = 工作单元，右 = 该单元的记录。右栏行渲染与旧邮箱历史同一份代码。 */}
        {(() => {
          // 分组只在「历史变了 / 选中项变了」时重算。旧写法在每次 render 都跑一遍
          // groupByEntity（需要分组 + 排序 + 每组去重统计 unit），而 MindTab 里还有
          // 15s 一次的在跑轮询会触发 render —— 于是越加载越卡。这里用 useMemo 把
          // 重算闸在真正的输入变化上。
          const groups = memoGroups;
          const activeGroup = groups.find(g => g.key === unitKey) ?? groups[0];
          // 右栏 = 选中实体的**完整记录**（服务端按 entity 过滤后返回，不再翻页）。
          const items = mailbox?.history ?? [];
          return (
        /* 断点必须看**容器宽度**，不能看视口：这个面板只有几百像素宽，而窗口可能是宽的。
           之前用 `sm:`（视口 640px）→ 窗口宽就强行左右分栏，右栏被挤成一条缝、卡片被裁。 */
        /* 最短高度：窄容器下右栏是 `absolute inset-y-0` 的抽屉，高度由左栏内容撑起来。
           左栏只有一两个实体时整块会塌到 3~4rem，抽屉里连一条 session 记录都放不下。
           `min-h` 必须落在**定位祖先**（这个 div）上，抽屉才拿得到这 30rem。 */
        <div className="@container relative overflow-hidden min-h-[30rem]">
        <div className="flex flex-col @2xl:flex-row gap-3 items-stretch">
          <div className="w-full @2xl:w-48 shrink-0 space-y-1 max-h-[30rem] overflow-y-auto pr-1">
            {groups.map((g) => {
              const isActive = (activeGroup?.key ?? '') === g.key;
              const entityIcon = workUnitEntityIcon(g.key);
              return (
                <button key={g.key || '__none__'} onClick={() => { setUnitKey(g.key); setGroupCap(GROUP_RENDER_CAP); setDrawerOpen(true); }}
                  className={`w-full text-left px-2 py-1.5 rounded-md border transition-colors ${
                    isActive
                      ? 'bg-brand-500/20 border-brand-500/40 text-brand-300'
                      : 'bg-surface-elevated border-border-subtle text-fg-secondary hover:bg-surface-overlay'
                  }`}
                >
                  <div className="flex items-center gap-1.5">
                    {/* 字形区分类别、中性色；颜色留给状态（红边 = 投递失败） */}
                    <span className="w-4 shrink-0 text-center text-[11px]">
                      {entityIcon && <Icon name={entityIcon} size={11} />}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[11px] font-medium">
                      {g.name || (g.kind === 'none' || !g.key ? t('agent:profilePage.mind.unitOrphan', '历史记录') : workUnitEntityLabel(g.key))}
                    </span>
                  </div>
                  <div className="text-[10px] text-fg-tertiary tabular-nums">
                    {t('agent:profilePage.mind.itemCount', { count: g.count })} · {g.latestAt ? new Date(g.latestAt).toLocaleTimeString() : '—'}
                  </div>
                </button>
              );
            })}
            {hasNext && (
              <div ref={groupsEndRef} className="flex items-center justify-center py-2 text-[10px] text-fg-tertiary">
                {t('agent:profilePage.mind.scrollForMore', '下滑加载更多')}
              </div>
            )}
          </div>
          {/* 窄容器：右侧抽屉（不是堆在下面）。宽容器（@2xl）：恢复并排两栏。 */}
          {drawerOpen && (
            <div className="@2xl:hidden absolute inset-0 z-30 bg-black/40" onClick={() => setDrawerOpen(false)} />
          )}
          <div
            className={`
              absolute inset-y-0 right-0 z-40 w-full max-w-none @sm:w-[86%] @sm:max-w-md overflow-y-auto bg-surface-primary border-l border-border-default shadow-2xl px-3 pb-3
              transition-transform duration-200 ease-out
              ${drawerOpen ? 'translate-x-0' : 'translate-x-full'}
              @2xl:static @2xl:z-auto @2xl:w-auto @2xl:max-w-none @2xl:translate-x-0 @2xl:overflow-y-auto
              @2xl:bg-transparent @2xl:border-0 @2xl:shadow-none @2xl:p-0
              @2xl:flex-1 @2xl:min-w-0 @2xl:max-h-[30rem] space-y-1
            `}
          >
            {/* 【为什么没有负上边距】sticky 的吸附边界是滚动容器的 padding 边缘。
                之前抽屉有 `pt-3`、标题靠 `-mt-3` 反向出血去贴顶边 —— 两个补偿互相抵消
                不干净，滚动时内容就从错位的那条缝里透出来（看起来像标题背景“镂空”）。
                现在抽屉取消上内边距，标题自然贴着容器顶边，`top-0` 与静态位置重合，
                不透明背景就能严密盖住滚过去的内容。 */}
            <div className="@2xl:hidden sticky top-0 z-10 -mx-3 mb-2 px-3 py-2 bg-surface-primary border-b border-border-default flex items-center gap-2">
              <span className="text-[11px] font-medium text-fg-secondary truncate flex-1">
                {activeGroup?.name || (activeGroup?.key ? workUnitEntityLabel(activeGroup.key) : '')}
              </span>
              <button onClick={() => setDrawerOpen(false)} className="text-fg-tertiary hover:text-fg-primary text-sm px-1" aria-label={t('common:close')}><Icon name="x" size={14} /></button>
            </div>
          {/* 「本轮决策」——把这条实体下所有记录的决策聚合成一行一条。
              数据来源是邮箱响应里已经带的 `decisions`（
              `agent_decisions` 按 `mailbox_item_id` 关联），不新造接口、不猜。
              这样一条工作单元读起来是「收到 X → 决定 Y」，而不是一堆输入。 */}
          {(() => {
            type Dec = { id: string; decisionType: string; reasoning?: string; createdAt?: string };
            const all = items.flatMap(i => ((i as { decisions?: Dec[] }).decisions ?? []));
            if (all.length === 0) return null;
            const byType = new Map<string, Dec[]>();
            for (const d of all) {
              const bucket = byType.get(d.decisionType);
              if (bucket) bucket.push(d); else byType.set(d.decisionType, [d]);
            }
            return (
              <div className="mb-2 rounded-lg border border-border-subtle bg-surface-elevated/40 px-2 py-1.5">
                <div className="text-[10px] uppercase tracking-wider text-fg-tertiary mb-1">
                  {t('agent:profilePage.mind.roundDecisions', '本轮决策')}
                </div>
                <div className="space-y-0.5">
                  {[...byType.entries()].map(([type, list]) => (
                    <div key={type} className="flex items-baseline gap-2 text-[11px]">
                      <span className="shrink-0 font-medium text-fg-primary">{type}</span>
                      <span className="shrink-0 tabular-nums text-fg-tertiary">×{list.length}</span>
                      <span className="truncate text-fg-secondary" title={list[0]?.reasoning ?? ''}>
                        {list[0]?.reasoning ?? ''}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            );
          })()}
          {/* 只有「确实选中了一个实体、但它没有记录」时才说这句。否则会和外层的
              「这个筛选下没有记录」重复成两条空态，又丑又互相矛盾。 */}
          {items.length === 0 && serverGroups.length > 0 && (
            <p className="text-xs text-fg-tertiary py-6 text-center">
              {activeGroup && activeGroup.key.startsWith('channel:loop_')
                ? t('agent:profilePage.mind.loopIdle', '这段时间没有需要它判断的信号 —— 它在睡或已完成处置')
                : t('agent:profilePage.mind.unitEmpty', '这个实体目前没有记录')}
            </p>
          )}
          {items.map(item => {
            const isExpanded = expandedId === item.id;
            const icon = mailboxTypeIcon(item.sourceType);
            const display = getMailboxItemDisplay(item, t);
            // 【2d 收敛】行状态点的"处理中"以在途流为权威：DB processing 但
            // 不是当前 focus / agent 已停止 → stale（不再蓝色脉冲谎称在处理）。
            const rowDisplayStatus = deriveMailboxRowDisplayStatus({
              itemStatus: item.status,
              agentRunning,
              currentFocusMailboxItemId: mind?.currentFocus?.mailboxItemId ?? null,
              itemId: item.id,
            });
            const senderName = item.metadata?.senderName as string | undefined;
            const senderRole = item.metadata?.senderRole as string | undefined;
            const isHighlighted = highlightedId === item.id;
            return (
              <div key={item.id} id={`mbx-${item.id}`} className={`bg-surface-elevated rounded-lg border transition-colors duration-1000 ${isHighlighted ? 'border-brand-500 ring-1 ring-brand-500/40' : item.status === 'bounced' || item.status === 'catch_all' ? 'border-border-subtle border-l-2 border-l-red-500' : 'border-border-subtle'}`}>
                <button
                  className="w-full px-3 py-2.5 flex items-start gap-2 text-left hover:bg-surface-overlay/50 transition-colors rounded-lg"
                  onClick={() => {
                    const next = isExpanded ? null : item.id;
                    setExpandedId(next);
                    // 正文被后端截断过 → 展开时补取全文（每条只取一次）
                    if (next && (item as { contentTruncated?: boolean }).contentTruncated && !fullContent[next]) {
                      void loadFullContent(next);
                    }
                  }}
                >
                  {/* 极窄容器下不显示展开桥：整行本来就可点，桥上 12px + gap 在 300px 级宽度上
                      就是白白吃掉标题宽度。@sm（容器 384px）以上再显示。 */}
                  <span className="hidden @sm:inline text-xs mt-0.5 text-fg-tertiary">{isExpanded ? '▾' : '▸'}</span>
                  <span className={`w-2 h-2 mt-1.5 rounded-full shrink-0 ${rowDisplayStatus === 'stale' ? 'bg-amber-400/70' : (STATUS_COLORS[item.status] ?? 'bg-gray-400')}`} />
                  <span className="text-sm flex items-center"><Icon name={icon} size={13} /></span>
                  <div className="flex-1 min-w-0">
                    {/* 标题独占一行。上一版是 `flex-wrap` + 标题 `flex-1` —— 但 `flex-1`
                        允许无限收缩，flex-wrap 因此**永不触发**：标题被压成窄柱（实测
                        275px 容器里标题只剩 ~117px）、每个字都换行，卡片反而更高。
                        现在标题块级占满整行（实测同容器 283px）；徽标 / 优先级降到元信息行；
                        `sourceType` 收起态**不显示**（左边图标已编码类型，常驻会再折一行、
                        实测卡片比旧版高 4px），展开态给。 */}
                    <div className={`text-xs font-medium text-fg-primary break-words ${isExpanded ? '' : 'truncate'}`}>{display.title}</div>
                    {display.subtitle && (
                      <div className={`text-[11px] text-fg-secondary mt-0.5 break-words ${isExpanded ? '' : 'truncate'}`}>{display.subtitle}</div>
                    )}
                    <div className="text-[10px] text-fg-tertiary mt-0.5 flex gap-2 flex-wrap items-center">
                      <span>{fmtDateTime(item.queuedAt)}</span>
                      {item.completedAt && <span>→ {fmtTime(item.completedAt)}</span>}
                      {item.activity && (
                        <>
                          {item.activity.totalTokens > 0 && <span className="hidden @sm:inline">{t('agent:profilePage.mind.tokensCount', { count: fmtNum(item.activity.totalTokens) })}</span>}
                          {item.activity.totalTools > 0 && <span className="hidden @sm:inline">{t('agent:profilePage.mind.toolsCount', { count: item.activity.totalTools })}</span>}
                        </>
                      )}
                      {display.badge && (
                        <span className={`font-medium ${display.badge.color}`}>{display.badge.label}</span>
                      )}
                      <span className={PRIORITY_COLORS[item.priority] ?? 'text-fg-tertiary'}>{t(`agent:profilePage.mind.priority.${PRIORITY_KEYS[item.priority] ?? item.priority}`, { defaultValue: '' })}</span>
                    </div>
                  </div>
                  {canManageAgents && canCancelMailboxItem({
                    agentRunning,
                    itemId: item.id,
                    currentFocusId: mind?.currentFocus?.mailboxItemId ?? null,
                    itemStatus: item.status,
                  }) && (
                    <button
                      onClick={(e) => { e.stopPropagation(); setCancelConfirmId(item.id); }}
                      className="px-2 py-0.5 text-[10px] font-medium rounded-md bg-red-500/15 text-red-500 hover:bg-red-500/25 transition-colors shrink-0"
                    >
                      ✕ {t('agent:profilePage.mind.cancelCurrentBtn')}
                    </button>
                  )}
                </button>

                {isExpanded && (
                  <div className="border-t border-border-subtle px-3 py-3 space-y-3">
                    {/* 收起态不显示 sourceType（见上方注释）：类型在展开态给，信息不丢。 */}
                    <div className="text-[10px] text-fg-tertiary">
                      <span className="bg-surface-overlay px-1.5 py-0.5 rounded">{item.sourceType}</span>
                    </div>
                    {/* Sender & contextual metadata */}
                    {senderName && (
                      <div className="text-[10px] text-fg-tertiary">
                        {t('agent:profilePage.mind.from')} <span className="text-fg-secondary">{senderName}</span>
                        {senderRole && <span className="text-fg-tertiary"> ({senderRole})</span>}
                      </div>
                    )}

                    {/* Full content for message-type items (chat, a2a, comments, reviews) */}
                    {['human_chat', 'a2a_message', 'task_comment', 'requirement_comment', 'review_request', 'session_reply', 'mention'].includes(item.sourceType) && (
                      <div className="text-xs text-fg-secondary bg-surface-primary/50 rounded-md p-2.5 whitespace-pre-wrap break-words max-h-60 overflow-y-auto">
                        {fullContent[item.id] ?? item.payload?.content ?? (
                          <span className="text-fg-tertiary">{t('agent:profilePage.mind.loadingContent', '正在载入完整正文…')}</span>
                        )}
                      </div>
                    )}

                    {/* Decisions for this item */}
                    {item.decisions && item.decisions.length > 0 && (
                      <div>
                        <h5 className="text-[10px] font-medium text-fg-tertiary uppercase tracking-wider mb-1">{t('agent:profilePage.mind.decisions')}</h5>
                        <div className="space-y-1">
                          {item.decisions.map((d: import('../api.ts').MailboxHistoryDecision) => (
                            <div key={d.id} className="flex items-start gap-2 text-xs">
                              <span className={`px-1.5 py-0.5 rounded shrink-0 ${DECISION_COLORS[d.decisionType] ?? 'bg-gray-500/20 text-gray-500'}`}>{d.decisionType}</span>
                              <span className="text-fg-secondary flex-1">{d.reasoning}</span>
                              <span className="text-fg-tertiary shrink-0">{new Date(d.createdAt).toLocaleTimeString()}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* 操作：丢弃这一条（停止/打断走已有的 ✕ 按钮）——不必离开本页 */}
                    {canManageAgents && (
                      <div className="space-y-2">
                        <h5 className="text-[10px] font-medium text-fg-tertiary uppercase tracking-wider">{t('agent:profilePage.mind.actions')}</h5>
                        <div className="flex gap-2">
                          <button
                            disabled={actionBusyId === item.id}
                            onClick={() => { void handleDrop(item.id); }}
                            className="px-2 py-0.5 text-[10px] font-medium rounded-md bg-red-500/15 text-red-400 hover:bg-red-500/25 disabled:opacity-40 transition-colors"
                          >{t('agent:profilePage.mind.dropBtn')}</button>
                        </div>
                      </div>
                    )}

                    {/* Activity log */}
                    {item.activity ? (
                      <div>
                        <h5 className="text-[10px] font-medium text-fg-tertiary uppercase tracking-wider mb-1">
                          {t('agent:profilePage.mind.activityHeading', { label: item.activity.label })}
                          <span className={`ml-2 inline-block px-1 py-0 rounded text-[9px] ${item.activity.success ? 'bg-green-500/15 text-green-500' : 'bg-red-500/15 text-red-500'}`}>
                            {item.activity.success ? t('agent:profilePage.mind.success') : t('agent:profilePage.mind.failed')}
                          </span>
                        </h5>
                        {item.activity.type === 'task' && item.payload?.taskId ? (
                          <TaskLog taskId={item.payload.taskId as string} isLive={isActivityLive(item.activity, runningUnitRefs)} />
                        ) : (
                          <ActivityLog agentId={agentId} activityId={item.activity.id} isLive={isActivityLive(item.activity, runningUnitRefs)} />
                        )}
                      </div>
                    ) : rowDisplayStatus === 'processing' ? (
                      <div className="text-xs text-fg-tertiary text-center py-2 animate-pulse">{t('agent:profilePage.mind.processing')}</div>
                    ) : rowDisplayStatus === 'stale' ? (
                      <div className="text-xs text-amber-600 text-center py-2">{t('agent:profilePage.mind.staleProcessingWarning')}</div>
                    ) : item.status === 'completed' ? (
                      <div className="text-xs text-fg-tertiary text-center py-2">{t('agent:profilePage.mind.noActivityLog')}</div>
                    ) : null}
                  </div>
                )}
              </div>
            );
          })}
          {items.length > groupCap && (
            <button onClick={() => setGroupCap(c => c + GROUP_RENDER_CAP)}
              className="w-full text-center text-[11px] text-brand-400 hover:text-brand-300 py-2">
              {t('agent:profilePage.mind.showMoreCount', { count: items.length - groupCap })}
            </button>
          )}
          </div>
        </div>
        </div>
          );
        })()}

        {/* 右栏是选中实体的完整记录，不分页（分页在左栏）。 */}
      </section>

      {cancelConfirmId && (
        <ConfirmModal
          title={t('agent:profilePage.mind.cancelConfirmTitle')}
          message={t('agent:profilePage.mind.cancelConfirmMessage')}
          confirmLabel={t('agent:profilePage.mind.cancelCurrentBtn')}
          onConfirm={() => {
            // 【为什么必须带上 itemId】cancelConfirmId 就是用户点的那一条 mailbox
            // item。并发模式（workerCount > 1）下不带 target，后端
            // resolveCancelTargetWorker() 第一行 `if (!target) return undefined`
            // 会直接走 ALS 兼容路径；而取消是从 HTTP 请求线程发起的，那条线程
            // 没有 ALS 上下文，于是取消落不到真正在跑该 item 的 worker 上 ——
            // 表现就是「点了取消没反应，行一直停在处理中」。
            // 同源问题见 core/test/agent-concurrent-cancel-isolation.test.ts「根因 1」。
            const targetItemId = cancelConfirmId;
            setCancelConfirmId(null);
            api.agents.cancelProcessing(agentId, { itemId: targetItemId }).then(() => {
              // Cancel takes effect at the next yield — poll so the row leaves
              // "processing" / "思考中" instead of looking unchanged.
              let tries = 0;
              const poll = () => {
                tries += 1;
                void load();
                if (tries < 8) window.setTimeout(poll, 750);
              };
              poll();
            }).catch(() => { void load(); });
          }}
          onCancel={() => setCancelConfirmId(null)}
        />
      )}
    </div>
  );
}

// ─── Deliverables Tab ────────────────────────────────────────────────────────

function DeliverablesTab({ agentId }: { agentId: string }) {
  const { t } = useTranslation(['agent', 'common']);
  const layout = useLayout();
  /**
   * R9 · 交付物列表：读失败**不等于**「这个 agent 没有交付物」。
   * 三态判据只有一处（`hooks/useProfileReads.ts`），旧代码在 catch 里 `setItems([])`，
   * 把「没读到」渲染成一句「还没有交付物」的**断言**。
   */
  const deliverablesRead = useReadResource<DeliverableInfo>(
    () => api.deliverables.search({ agentId, limit: 200 }).then(r => r.results),
    { deps: [agentId] },
  );
  const items = deliverablesRead.resource.items;
  const loading = deliverablesRead.view.loading;
  const refresh = deliverablesRead.reload;

  /**
   * 点击产出：
   *  - 桌面端（当前页确实渲染了右侧栏）→ 在右侧栏就地预览，不离开当前页；
   *  - 移动端 / 无右侧栏宿主 → 跳到该产出物自己的页面（那里才是完整的详情与操作）。
   *
   * 【为什么判据是 hostAvailable 而不是「openRightPanel 是否存在」】后者永远为真
   * （它是 LayoutContext 上的常量），而「宿主页面此刻是否真的渲染右侧栏」是另一件事：
   * Team 页在移动端把 hostAvailable 设成 false
   * （`setHostAvailable(isActive && !isMobile)`）。旧判断因此**总是**走右侧栏分支——
   * 移动端点击只是往一个不存在的面板里塞了个 tab，表现就是「点了没反应」。
   * 规则本体在 lib/agentOverview.ts，便于用测试锁住（纯函数测试，本包无 jsdom）。
   */
  const openDeliverable = useCallback((item: DeliverableInfo) => {
    if (deliverableClickTarget(layout?.hostAvailable) === 'right-panel') {
      layout?.openRightPanel({ kind: 'deliverable', deliverable: item });
      return;
    }
    navBus.navigate(PAGE.DELIVERABLES, { openDeliverable: item.id });
  }, [layout]);

  useEffect(() => {
    const unsub1 = wsClient.on('deliverable:created', () => refresh());
    const unsub2 = wsClient.on('deliverable:updated', () => refresh());
    const unsub3 = wsClient.on('deliverable:removed', () => refresh());
    return () => { unsub1(); unsub2(); unsub3(); };
  }, [refresh]);

  if (loading) {
    return (
      <div className="space-y-3 py-4">
        {[1, 2, 3].map(i => (
          <div key={i} className="animate-pulse space-y-2">
            <div className="h-4 bg-surface-elevated rounded w-3/4" />
            <div className="h-3 bg-surface-elevated rounded w-1/2" />
          </div>
        ))}
      </div>
    );
  }

  if (deliverablesRead.view.error) {
    return (
      <ReadErrorNotice
        variant="inline"
        subject={t('common:deliverables')}
        error={deliverablesRead.resource.error ?? t('common:readFailed')}
        notEquals={t('agent:profilePage.noDeliverables')}
        onRetry={refresh}
      />
    );
  }

  if (items.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-center">
        <span className="text-3xl mb-3"><Icon name="package" size={36} /></span>
        <p className="text-sm text-fg-secondary">{t('agent:deliverables.empty')}</p>
        <p className="text-xs text-fg-tertiary mt-1">{t('agent:deliverables.emptyHint')}</p>
      </div>
    );
  }

  return (
    <>
      <div className="space-y-2">
        <div className="text-xs text-fg-tertiary mb-3">
          {t('agent:deliverables.count', { count: items.length })}
        </div>
        {items.map(item => {
          const typeMeta: { icon: IconName; color: string } =
            DELIVERABLE_TYPE_META[item.type] ?? { icon: 'paperclip', color: 'bg-surface-elevated text-fg-secondary' };
          const statusMeta = DELIVERABLE_STATUS_META[item.status] ?? DELIVERABLE_STATUS_META.active!;
          return (
            <button
              key={item.id}
              onClick={() => openDeliverable(item)}
              className="w-full text-left rounded-xl border border-border-default bg-surface-elevated/30 overflow-hidden transition-colors hover:border-brand-500/40 hover:bg-surface-elevated/50 px-4 py-3 flex items-start gap-3"
            >
              <span className={`inline-flex items-center justify-center w-8 h-8 rounded-lg text-sm shrink-0 ${typeMeta.color}`}>
                <Icon name={typeMeta.icon} size={16} />
              </span>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-medium text-fg-primary truncate">{item.title}</span>
                  <span className={`px-1.5 py-0.5 text-[10px] rounded font-medium ${statusMeta.color}`}>{item.status}</span>
                </div>
                {item.summary && (
                  <p className="text-xs text-fg-tertiary mt-0.5 line-clamp-1">{item.summary}</p>
                )}
                <div className="flex items-center gap-3 mt-1 text-[10px] text-fg-tertiary">
                  <span>{new Date(item.createdAt).toLocaleDateString()}</span>
                  {item.tags.length > 0 && <span>{item.tags.slice(0, 3).join(', ')}</span>}
                </div>
              </div>
              <svg className="w-4 h-4 text-fg-tertiary shrink-0 mt-1" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
              </svg>
            </button>
          );
        })}
      </div>
    </>
  );
}
