import { useEffect, useMemo, useRef, useState, useCallback, memo } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useIsMobile } from '../hooks/useIsMobile.ts';
import { usePageActive } from '../hooks/usePageActive.ts';
import { MobileMenuButton } from './MobileMenuButton.tsx';
import {
  api, wsClient,
  type AgentInfo, type TeamInfo, type TeamMemberInfo,
  type TaskInfo, type HumanUserInfo, type ExternalAgentInfo, type AuthUser,
} from '../api.ts';
import { navBus } from '../navBus.ts';
import { PAGE } from '../routes.ts';
import { ConfirmModal } from './ConfirmModal.tsx';
import { DeletionJobRows } from './DeletionJobRows.tsx';
import { useDeletionJobs } from '../hooks/useDeletionJobs.ts';
import { deletionJobStore } from '../lib/deletionJobStore.ts';
import { sessionStreamState, useSessionStreamRevision } from '../lib/sessionStreamState.ts';
import {
  NewTeamModal, AddHumanModal, AddExistingModal,
  OpenClawImportModal,
} from './TeamModals.tsx';
import { Avatar } from './Avatar.tsx';
import { useLayout } from '../contexts/LayoutContext.tsx';
import { useEscapeDismiss } from '../hooks/useEscapeStack.ts';
import { isEditableTarget } from '../lib/keyboard-shortcuts.ts';
import { teamChannelKey } from '../lib/mobileTeamNav.ts';
import {
  deriveL1Roster,
  loadSidebarUiPrefs,
  orderDmChannels,
  resolveRosterCursor,
  rosterTeamAgents,
  rosterTeams,
  saveSidebarUiPrefs,
  splitGroupChats,
  type L1RosterItem,
} from '../lib/l1Roster.ts';
// (useChatStore 已删除：存活性权威见 ../lib/sessionStreamState.ts)
import { resolveAgentStatus } from '../lib/agentOverview.ts';
import { stripThinkingBlocks } from '../pages/ChatHelpers.ts';
import { formatL1Stamp, stripMarkdownForPreview } from '../lib/previewText.ts';
import { teamTintStyle } from '../lib/teamTint.ts';
import { useTeamTintOverrides } from '../lib/teamTintPrefs.ts';
import { teamIdForAgent } from '../lib/teamMembership.ts';

// Module-level cache so last-message previews survive unmount/remount cycles on mobile
/** L1 预览缓存：正文 + 该条消息的时间（W19：第一行右侧要时间戳，不必为时间二次拉会话） */
interface AgentLastMsg { text: string; at: string }
/** 团队群聊最新一条（W29）：key = 群聊 channelKey，与 agent 预览同一形状。
 *  Owner 明确：团队行第二行要的是**群聊**的最新消息，不是成员的消息。 */
let _teamLastMsgCache: Map<string, AgentLastMsg> = new Map();
let _lastMsgCache: Map<string, AgentLastMsg> = new Map();
/** W41（Owner 2026-12-07）：每个 agent **最早会话的 createdAt**。
 *  团队行/群聊行在有最新消息之前要显示「团队创建时间」，而这个时间只能来自
 *  会话创建时间。绝不能借用 `_lastMsgCache.at`——对有消息的 agent 那个字段是
 *  **最新消息时间**，拿它当创建时间就是错的时间源（Owner 指出的 bug）。 */
let _agentCreatedCache: Map<string, string> = new Map();
/** 移动端 L1 滚动位置（W19 第 3 点）：组件在聊天层仍挂载、只是 display:none，
 *  隐藏期间 scrollTop 会被重置为 0，所以位置存在模块级变量里。 */
let _l1ScrollTop = 0;
/** W33（2026-12-07 实测）：移动端 L1 的内层 div **不滚动**（clientHeight === scrollHeight），
 *  真正滚的是 document（docScrollH 2056 > viewport 844）。只记 el.scrollTop 等于没记，
 *  所以移动端必须同时记/还原 document.scrollingElement.scrollTop。 */
let _l1DocScrollTop = 0;
// LN-28: the cache is keyed by agentId and survives unmount/remount. Remember which
// user it belongs to so a re-login never repaints the previous account's previews.
let _lastMsgCacheUser: string | undefined;

// ─── Types ────────────────────────────────────────────────────────────────────

type ChatMode = 'channel' | 'direct' | 'dm';

interface ChatTeamSidebarProps {
  authUser?: AuthUser;
  agents: AgentInfo[];
  teams: TeamInfo[];
  humans: HumanUserInfo[];
  tasks: TaskInfo[];
  externalAgents: ExternalAgentInfo[];
  groupChats: Array<{ id: string; name: string; type: string; channelKey: string; memberCount?: number; teamId?: string; creatorId?: string; creatorName?: string; members?: Array<{ id: string; name: string; type: 'human' | 'agent' }> }>;
  chatMode: ChatMode;
  selectedAgent: string;
  activeChannel: string;
  activeDmUserId: string;
  onSelectAgent: (agentId: string) => void;
  onSelectChannel: (channelKey: string) => void;
  onSelectDm: (userId: string) => void;
  onSelectTeam?: (teamId: string) => void;
  selectedTeamId?: string | null;
  onRefreshTeams: () => void;
  onRefreshAgents: () => void;
  onRefreshHumans?: () => void;
  onRefreshGroupChats: () => void;
  onViewProfile: (agentId: string) => void;
  onManageGroupMembers?: (channelKey: string) => void;
  /** Per-agent unread notification count (agentId → count) */
  unreadByAgent?: Map<string, number>;
  /** Per-channel unread message count (channelKey → count) */
  unreadByChannel?: Record<string, number>;
  width?: number;
  onResizeStart?: (e: React.PointerEvent) => void;
  hidden?: boolean;
  /**
   * 导航落地信号（单调递增）。变化时把「当前会话」那一行滚进视口。
   * 用序号而不是布尔：连续两次落到同一行也要能再露一次。
   */
  revealActiveSeq?: number;
  /** Callback to collapse both L1 and L2 sidebars */
  onCollapse?: () => void;
  /** True while the initial data load is in progress; sidebar shows skeleton placeholders */
  initialLoading?: boolean;
  /** When true, auto-scroll to the Teams section on mount */
  previewMode?: boolean;
  /** Keyboard focus is on this L1 pane (H/L navigation). */
  focused?: boolean;
  /** 右侧主区域 header 的齿轮唤起**同一份**管理弹窗（用 nonce 触发一次，不另写一套动作）。 */
  openMenuRequest?: { kind: 'agent' | 'team'; id: string; teamId?: string; x: number; y: number; nonce: number } | null;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function agentInitials(name: string) {
  return name.split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2);
}

// ─── Create Group Chat Modal ────────────────────────────────────────────────

function CreateGroupChatModal({ agents, humans, authUser, onClose, onCreate }: {
  agents: AgentInfo[];
  humans: HumanUserInfo[];
  authUser?: AuthUser;
  onClose: () => void;
  onCreate: (name: string, memberIds: string[], memberTypes: Record<string, string>, memberNames: Record<string, string>) => Promise<void>;
}) {
  const { t } = useTranslation(['team', 'common']);
  const [name, setName] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);

  const allMembers = useMemo(() => {
    const list: Array<{ id: string; name: string; type: 'human' | 'agent'; subtitle: string }> = [];
    for (const a of agents) {
      list.push({ id: a.id, name: a.name, type: 'agent', subtitle: a.role || 'Agent' });
    }
    for (const h of humans) {
      if (h.id === authUser?.id) continue;
      list.push({ id: h.id, name: h.name, type: 'human', subtitle: h.email || h.role || 'Human' });
    }
    return list;
  }, [agents, humans, authUser]);

  const filtered = useMemo(() => {
    if (!search) return allMembers;
    const q = search.toLowerCase();
    return allMembers.filter(m => m.name.toLowerCase().includes(q) || m.subtitle.toLowerCase().includes(q));
  }, [allMembers, search]);

  const toggleMember = (id: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const handleCreate = async () => {
    if (!name.trim() || selected.size === 0) return;
    setCreating(true);
    const memberIds = [...selected];
    const memberTypes: Record<string, string> = {};
    const memberNames: Record<string, string> = {};
    for (const id of memberIds) {
      const m = allMembers.find(x => x.id === id);
      if (m) { memberTypes[id] = m.type; memberNames[id] = m.name; }
    }
    await onCreate(name.trim(), memberIds, memberTypes, memberNames);
    setCreating(false);
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={onClose}>
      <div className="bg-surface-elevated rounded-xl border border-border-default shadow-2xl w-[400px] max-w-[90vw] max-h-[80vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-border-default">
          <h3 className="text-sm font-semibold">{t('modals.createGroupChat.title')}</h3>
          <p className="text-[11px] text-fg-tertiary mt-0.5">{t('modals.createGroupChat.subtitle')}</p>
        </div>
        <div className="px-5 py-3 border-b border-border-default">
          <input
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder={t('modals.createGroupChat.groupNamePlaceholder')}
            className="w-full bg-surface-primary border border-border-default rounded-lg px-3 py-2 text-sm text-fg-primary placeholder:text-fg-muted outline-none focus:ring-1 focus:ring-brand-500/50"
            autoFocus
          />
        </div>
        <div className="px-5 py-2 border-b border-border-default">
          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder={t('modals.createGroupChat.searchPlaceholder')}
            className="w-full bg-surface-primary border border-border-default rounded-lg px-3 py-1.5 text-xs text-fg-primary placeholder:text-fg-muted outline-none focus:ring-1 focus:ring-brand-500/50"
          />
        </div>
        <div className="flex-1 overflow-y-auto px-3 py-2 min-h-0 max-h-[300px]">
          {filtered.length === 0 && <p className="text-xs text-fg-tertiary px-2 py-4 text-center">{t('modals.createGroupChat.noMembersFound')}</p>}
          {filtered.map(m => (
            <button
              key={m.id}
              onClick={() => toggleMember(m.id)}
              className={`w-full flex items-center gap-2.5 px-2 py-1.5 rounded-lg text-xs mb-0.5 transition-colors ${
                selected.has(m.id) ? 'bg-brand-500/10 text-brand-500' : 'text-fg-secondary hover:bg-surface-overlay'
              }`}
            >
              <div className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 transition-colors ${
                selected.has(m.id) ? 'bg-brand-500 border-brand-500' : 'border-border-default'
              }`}>
                {selected.has(m.id) && <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>}
              </div>
              <Avatar name={m.name} size={20} bgClass={m.type === 'agent' ? 'bg-brand-500/15 text-brand-500' : 'bg-green-500/15 text-green-600'} />
              <div className="flex-1 min-w-0 text-left">
                <span className="truncate text-[11px] font-medium block">{m.name}</span>
                <span className="text-[9px] text-fg-tertiary">{m.subtitle}</span>
              </div>
              <span className={`text-[8px] px-1.5 py-0.5 rounded-full font-medium ${
                m.type === 'agent' ? 'bg-brand-500/10 text-brand-500' : 'bg-green-500/10 text-green-600'
              }`}>{m.type === 'agent' ? t('modals.addExisting.typeAgent') : t('modals.addExisting.typeHuman')}</span>
            </button>
          ))}
        </div>
        <div className="px-5 py-3 border-t border-border-default flex items-center justify-between">
          <span className="text-[10px] text-fg-tertiary">{t('modals.createGroupChat.selected', { count: selected.size })}</span>
          <div className="flex gap-2">
            <button onClick={onClose} className="px-3 py-1.5 text-xs text-fg-secondary hover:text-fg-primary rounded-lg hover:bg-surface-overlay transition-colors">{t('common:cancel')}</button>
            <button
              onClick={handleCreate}
              disabled={!name.trim() || selected.size === 0 || creating}
              className="px-4 py-1.5 text-xs font-medium text-on-brand bg-brand-600 hover:bg-brand-500 rounded-lg transition-colors disabled:opacity-50 disabled:pointer-events-none"
            >
              {creating ? t('modals.createGroupChat.creating') : t('modals.createGroupChat.create')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Main Component ───────────────────────────────────────────────────────────

export const ChatTeamSidebar = memo(function ChatTeamSidebar({
  authUser, agents, teams, humans, tasks, externalAgents, groupChats,
  chatMode, selectedAgent, activeChannel, activeDmUserId,
  onSelectAgent, onSelectChannel, onSelectDm, onSelectTeam, selectedTeamId,
  onRefreshTeams, onRefreshAgents, onRefreshHumans, onRefreshGroupChats, onViewProfile,
  onManageGroupMembers,
  unreadByAgent,
  unreadByChannel,
  width, onResizeStart, hidden, revealActiveSeq, onCollapse,
  initialLoading,
  previewMode,
  focused,
  openMenuRequest,
}: ChatTeamSidebarProps) {
  const { t } = useTranslation(['team', 'common']);
  const isMobile = useIsMobile();
  const isActive = usePageActive(PAGE.TEAM);
  const layout = useLayout();
  const isAdmin = authUser?.role === 'owner' || authUser?.role === 'admin';
  const externalMarkusIds = useMemo(() => new Set(externalAgents.map(ea => ea.markusAgentId).filter(Boolean) as string[]), [externalAgents]);

  // 存活性权威（服务端推送/轮询喂入）：订阅 revision（任何变化都重渲染），集合读自同一
  // store —— 与侧栏点、顶部徽章同源。此前读的 chatStore（客户端近似）已整体删除。
  useSessionStreamRevision();
  const streamingAgents = sessionStreamState.streamingAgentIds();
  // W22：团队主题色可被人工覆盖（团队设置里选色），未覆盖则回 teamId 哈希默认值。
  const tintOverrides = useTeamTintOverrides();

  // W24（Owner 2026-12-07）：**高亮必须先出**。点 L1 时主区域的会话切换是重活，
  // 会跟高亮挤在同一次提交里，用户看到的就是“点了半天才变色”。这里先把“乐观选中”
  // 用 flushSync 单独落一帧（只重渲染侧栏，几毫秒），重活随后再跑。
  const [optimisticSelection, setOptimisticSelection] = useState<string | null>(null);
  /**
   * 高亮落屏之后才跑重活。
   * flushSync 只保证 DOM 已改，**不保证浏览器已经画出来**：如果紧接着同步跑会话切换，
   * 主线程被占，paint 仍会被拖到重活之后（Owner 实测“还是卡”就是这个）。
   * 所以先 rAF 再 setTimeout：rAF 回调在 paint 前执行，setTimeout 排到下一轮任务，
   * 保证中间至少有一次真正的绘制。
   */
  const afterPaint = useCallback((fn: () => void) => {
    if (typeof requestAnimationFrame !== 'function') { setTimeout(fn, 0); return; }
    requestAnimationFrame(() => setTimeout(fn, 0));
  }, []);
  const markOptimisticSelection = useCallback((key: string) => {
    // W36：移动端不渲染选中态（见 l1SelectedClass），乐观高亮只是白跑一次 flushSync。
    if (isMobile) return;
    flushSync(() => setOptimisticSelection(key));
  }, [isMobile]);
  // 父组件的真实选中态追上后清掉乐观值，不让它变成第二个事实源
  useEffect(() => {
    if (!optimisticSelection) return;
    const [kind, id] = optimisticSelection.split(':');
    const matched = kind === 'agent'
      ? chatMode === 'direct' && selectedAgent === id
      : chatMode === 'channel' && (selectedTeamId === id || activeChannel === `group:${id}`);
    if (matched) setOptimisticSelection(null);
  }, [optimisticSelection, chatMode, selectedAgent, selectedTeamId, activeChannel]);

  // Ungrouped members (from teams API)
  const [ungrouped, setUngrouped] = useState<TeamMemberInfo[]>([]);

  // Team section expansion — LN-23: an expanded team's member rows render
  // nested under the team row and join the L1 roster (j/k) in visual order.
  const [expandedTeams, setExpandedTeams] = useState<Set<string>>(() => new Set(loadSidebarUiPrefs().expandedTeams));
  // W51：gg 双击序列的时间窗（Vimium 的 gg = 跳到顶部）。
  const lastGPressRef = useRef(0);

  // Modals
  const [showNewTeam, setShowNewTeam] = useState(false);
  const [showAddHuman, setShowAddHuman] = useState(false);
  const [showAddExisting, setShowAddExisting] = useState<string | null>(null);
  const [showOpenClaw, setShowOpenClaw] = useState(false);
  const [showCreateGroupChat, setShowCreateGroupChat] = useState(false);
  const [showMethodChoice, setShowMethodChoice] = useState<'agent' | 'team' | null>(null);

  // Context menus
  const [teamMenu, setTeamMenu] = useState<{ teamId: string; x: number; y: number } | null>(null);
  const [agentMenu, setAgentMenu] = useState<{ agentId: string; teamId?: string; x: number; y: number } | null>(null);
  const [moveToOpen, setMoveToOpen] = useState(false);
  const [moveToQuery, setMoveToQuery] = useState('');
  const [humanMenu, setHumanMenu] = useState<{ userId: string; x: number; y: number } | null>(null);
  const [addMenu, setAddMenu] = useState<string | null>(null); // teamId for which add menu is open
  const [gcMenu, setGcMenu] = useState<{ gcId: string; x: number; y: number } | null>(null);

  // Action bar dropdown
  const [actionMenu, setActionMenu] = useState(false);
  // W13/LN-26: Escape closes the topmost context menu. j/k must stop driving the
  // roster while any menu/confirm is open (the cursor used to run off into rows
  // the user could not see). anyMenuOpenRef is read by the keydown handler.
  useEscapeDismiss(!!(agentMenu || teamMenu || humanMenu || actionMenu || gcMenu), () => {
    setAgentMenu(null); setTeamMenu(null); setHumanMenu(null); setActionMenu(false); setGcMenu(null);
  });
  const anyMenuOpenRef = useRef(false);
  const actionMenuRef = useRef<HTMLDivElement>(null);

  // Highlight newly created team
  const [highlightTeamId, setHighlightTeamId] = useState<string | null>(null);

  // Preview mode: scroll sidebar to teams section
  const sidebarScrollRef = useRef<HTMLDivElement>(null);

  // W19 第 3 点：移动端从 L1 进聊天、再退回 L1 时停在原来的滚动位置。
  // 只在用户还没自己滚动（scrollTop 仍为 0）时还原，不抢手势。
  // W33：移动端真正的滚动容器是 document（内层 div 客户端高度 == 内容高度），
  // 所以两个都要记、都要还原。
  useEffect(() => {
    const el = sidebarScrollRef.current;
    if (!el || hidden) return;
    const doc = document.scrollingElement as HTMLElement | null;
    const onScroll = () => {
      _l1ScrollTop = el.scrollTop;
      if (isMobile && doc) _l1DocScrollTop = doc.scrollTop;
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    if (isMobile) window.addEventListener('scroll', onScroll, { passive: true });
    const restore = () => {
      if (_l1ScrollTop > 0 && el.scrollTop === 0) el.scrollTop = _l1ScrollTop;
      if (isMobile && doc && _l1DocScrollTop > 0 && doc.scrollTop === 0) doc.scrollTop = _l1DocScrollTop;
    };
    restore();
    const raf = requestAnimationFrame(restore);
    const timer = setTimeout(restore, 80); // 列表数据到齐后高度变大，再补一次
    const timer2 = setTimeout(restore, 260); // 移动端头像/预览异步填充，再补一次
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
      clearTimeout(timer2);
      el.removeEventListener('scroll', onScroll);
      if (isMobile) window.removeEventListener('scroll', onScroll);
    };
  }, [hidden, isMobile]);
  const teamsSectionRef = useRef<HTMLDivElement>(null);

  // Toast
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  const showToast = (message: string, type: 'success' | 'error' = 'success') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 3000);
  };

  // 停 / 启只有两个作用域：单个 agent、整个团队。没有「暂停 / 冻结全局」这一层
  // （Owner 2026-11-08：停止就是停止，反过来就是启动）。

  useEffect(() => {
    if (!previewMode) return;
    const timer = setTimeout(() => {
      const el = teamsSectionRef.current;
      const container = sidebarScrollRef.current;
      if (el && container) {
        container.scrollTo({ top: el.offsetTop - container.offsetTop - 8, behavior: 'instant' });
      }
    }, 100);
    return () => clearTimeout(timer);
  }, [previewMode]);


  // Confirm dialog
  const [pendingConfirm, setPendingConfirm] = useState<{
    title: string; message: string; confirmLabel?: string;
    checkboxes?: { id: string; label: string; defaultChecked?: boolean }[];
    onConfirm: (checked?: Record<string, boolean>) => void;
  } | null>(null);
  anyMenuOpenRef.current = !!(agentMenu || teamMenu || humanMenu || actionMenu || gcMenu || pendingConfirm);
  const askConfirm = (
    title: string, message: string, onConfirm: (checked?: Record<string, boolean>) => void,
    confirmLabel?: string, checkboxes?: { id: string; label: string; defaultChecked?: boolean }[]
  ) => {
    setPendingConfirm({ title, message, onConfirm, confirmLabel, checkboxes });
  };

  // Drag-and-drop state — one explicit machine (LN-29): idle → pending (200ms press)
  // → dragging (hovering a team) → idle on drop/cancel. Previously five parallel
  // booleans described this same machine and click suppression read a stale
  // isDragging snapshot; this reducer is the single transition table.
  type DragState =
    | { phase: 'idle' }
    | { phase: 'pending'; agentId: string; fromTeamId?: string; x: number; y: number }
    | { phase: 'dragging'; agentId: string; fromTeamId?: string; overTeam: string | null };
  type DragAction =
    | { type: 'press'; agentId: string; fromTeamId?: string; x: number; y: number }
    | { type: 'start' }
    | { type: 'cancel' }
    | { type: 'over'; teamId: string | null }
    | { type: 'drop' };
  const dragReducer = (state: DragState, action: DragAction): DragState => {
    switch (action.type) {
      case 'press':
        return { phase: 'pending', agentId: action.agentId, fromTeamId: action.fromTeamId, x: action.x, y: action.y };
      case 'start':
        return state.phase === 'pending'
          ? { phase: 'dragging', agentId: state.agentId, fromTeamId: state.fromTeamId, overTeam: null }
          : state;
      case 'over':
        return state.phase === 'dragging' ? { ...state, overTeam: action.teamId } : state;
      case 'drop':
      case 'cancel':
        return { phase: 'idle' };
      default:
        return state;
    }
  };
  const [dragState, setDragState] = useState<DragState>({ phase: 'idle' });
  const dispatchDrag = (action: DragAction) => setDragState(prev => dragReducer(prev, action));
  const dragTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Set when a real drop happened so the row's click-select cannot fire afterwards
  // (no reliance on the browser's "no click after drag" assumption).
  const suppressClickRef = useRef(false);
  const dragAgent = dragState.phase === 'dragging'
    ? { agentId: dragState.agentId, fromTeamId: dragState.fromTeamId }
    : null;
  const dragOverTeam = dragState.phase === 'dragging' ? dragState.overTeam : null;
  const isDragging = dragState.phase === 'dragging';

  // Editing team name
  const [editingTeam, setEditingTeam] = useState<string | null>(null);
  const [editTeamName, setEditTeamName] = useState('');

  const clampMenuPos = useCallback((pos: { clientX: number; clientY: number }, menuW = 176, menuH = 220) => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pad = 8;
    // Anchor to the pointer for context menus. Using a huge assumed height with
    // the row rect previously flipped the menu to y≈8 (top of the viewport).
    let x = pos.clientX;
    let y = pos.clientY;
    if (x + menuW > vw - pad) x = Math.max(pad, vw - menuW - pad);
    if (y + menuH > vh - pad) y = Math.max(pad, vh - menuH - pad);
    x = Math.max(pad, Math.min(x, vw - menuW - pad));
    y = Math.max(pad, Math.min(y, vh - menuH - pad));
    return { x, y };
  }, []);

  // ── 长按唤起管理弹窗（移动端，W18）──────────────────────────────────────
  // 桌面端齿轮按钮 hover 才出现；触屏没有 hover，改为长按同一行。两者写的是
  // 同一份菜单状态（agentMenu / teamMenu），不存在第二种入口语义。
  const LONG_PRESS_MS = 500;
  const LONG_PRESS_MOVE_TOLERANCE = 8;
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressStartRef = useRef<{ x: number; y: number } | null>(null);

  const cancelLongPress = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressStartRef.current = null;
  }, []);

  const startLongPress = useCallback((e: React.PointerEvent, open: (x: number, y: number) => void) => {
    if (!isMobile || e.pointerType === 'mouse') return;
    cancelLongPress();
    longPressStartRef.current = { x: e.clientX, y: e.clientY };
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null;
      // 长按不是点击：吃掉紧随其后的 click，不要顺便切换会话。
      suppressClickRef.current = true;
      const at = longPressStartRef.current ?? { x: e.clientX, y: e.clientY };
      open(at.x, at.y);
    }, LONG_PRESS_MS);
  }, [isMobile, cancelLongPress]);

  const trackLongPressMove = useCallback((e: React.PointerEvent) => {
    const start = longPressStartRef.current;
    if (!start) return;
    if (Math.abs(e.clientX - start.x) > LONG_PRESS_MOVE_TOLERANCE
      || Math.abs(e.clientY - start.y) > LONG_PRESS_MOVE_TOLERANCE) {
      cancelLongPress(); // 滚动优先：一移动就取消长按
    }
  }, [cancelLongPress]);

  const openAgentMenuAt = useCallback((agentId: string, teamId: string | undefined, x: number, y: number) => {
    setMoveToOpen(false);
    setMoveToQuery('');
    setAgentMenu({ agentId, teamId, ...clampMenuPos({ clientX: x, clientY: y }) });
  }, [clampMenuPos]);

  const openTeamMenuAt = useCallback((teamId: string, x: number, y: number) => {
    setTeamMenu({ teamId, ...clampMenuPos({ clientX: x, clientY: y }) });
  }, [clampMenuPos]);

  useEffect(() => () => cancelLongPress(), [cancelLongPress]);

  // W21：主区域 header 的齿轮唤起**同一份**菜单（单一实现，不复制第二套管理动作）。
  useEffect(() => {
    const req = openMenuRequest;
    if (!req) return;
    const pos = clampMenuPos({ clientX: req.x, clientY: req.y });
    if (req.kind === 'agent') {
      setMoveToOpen(false);
      setMoveToQuery('');
      setAgentMenu({ agentId: req.id, teamId: req.teamId, ...pos });
    } else {
      setTeamMenu({ teamId: req.id, ...pos });
    }
  }, [openMenuRequest, clampMenuPos]);

  // ── Last messages per agent ──────────────────────────────────────────────
  const [agentLastMsg, setAgentLastMsg] = useState<Map<string, AgentLastMsg>>(_lastMsgCache);
  const [teamLastMsg, setTeamLastMsg] = useState<Map<string, AgentLastMsg>>(_teamLastMsgCache);
  const [agentCreatedAt, setAgentCreatedAt] = useState<Map<string, string>>(_agentCreatedCache);
  const agentIdsKey = useMemo(() => agents.map(a => a.id).sort().join(','), [agents]);

  // W29：团队行第二行要的是**群聊**的最新消息（Owner 2026-12-07），不是成员的消息。
  // 一次拉取后写模块缓存，重挂载/切页不再重复请求；失败或空频道则留空，回落创建时间。
  useEffect(() => {
    if (!teams.length || !isActive) return;
    let cancelled = false;
    const entries: Array<[string, AgentLastMsg]> = [];
    const need = teams.map(t => teamChannelKey(t.id)).filter(k => !_teamLastMsgCache.has(k));
    if (!need.length) return;
    void Promise.allSettled(need.map(async (chKey) => {
      try {
        const { messages } = await api.channels.getMessages(chKey, 1);
        const m = messages[messages.length - 1];
        if (m?.text) entries.push([chKey, { text: stripMarkdownForPreview(m.text), at: m.createdAt }]);
      } catch { /* 无权限/空频道：不写好过写错 */ }
    })).then(() => {
      if (cancelled || !entries.length) return;
      setTeamLastMsg(prev => {
        const next = new Map(prev);
        for (const [k, v] of entries) next.set(k, v);
        _teamLastMsgCache = next;
        return next;
      });
    });
    return () => { cancelled = true; };
  }, [teams, isActive]);

  // LN-28: scope the module-level cache to the signed-in user. A different user
  // (re-login in the same tab) must never inherit the previous account's previews.
  useEffect(() => {
    if (_lastMsgCacheUser === authUser?.id) return;
    _lastMsgCacheUser = authUser?.id;
    _lastMsgCache = new Map();
    _agentCreatedCache = new Map();
    setAgentLastMsg(new Map());
    setAgentCreatedAt(new Map());
  }, [authUser?.id]);

  useEffect(() => {
    if (!agents.length || !isActive) return;
    let cancelled = false;

    // One-shot initial load: batch all agents, no periodic polling
    const fetchInitial = async () => {
      const entries: Array<[string, AgentLastMsg]> = [];
      const createdEntries: Array<[string, string]> = [];
      await Promise.allSettled(
        agents.map(async (a) => {
          // W41：早退条件必须两个缓存都命中，否则拿不到创建时间。
          if (_lastMsgCache.has(a.id) && _agentCreatedCache.has(a.id)) return;
          try {
            // W41（Owner 2026-12-07）：一次取 50 个会话 —— ss[0] 是最新会话（消息预览用），
            // 其中最早的 createdAt = 该 agent 的创建时间近似，是「团队创建时间」的唯一来源。
            // 旧实现只在「没有消息」时才拉 50 个会话，导致有消息的成员拿不到创建时间，
            // 团队时间戳只能借用成员的最新消息时间（Owner 指的错）。
            const { sessions: ss } = await api.sessions.listByAgent(a.id, 50);
            if (!ss.length) return;
            const earliestCreated = ss.reduce((min, s) => (s.createdAt < min ? s.createdAt : min), ss[0]!.createdAt);
            createdEntries.push([a.id, earliestCreated]);
            const { messages } = await api.sessions.getMessages(ss[0].id, 1);
            if (messages.length) {
              const msg = messages[0];
              const segs = msg.metadata?.segments;
              let raw = msg.content;
              if (segs && segs.length > 0) {
                const last = [...segs].reverse().find(s => s.type === 'text');
                if (last && last.type === 'text') raw = last.content;
              }
              const txt = raw
                .replace(/<think>[\s\S]*?(<\/think>|$)/g, '')
                .replace(/<(invoke|function_calls|antml:\w+)\b[\s\S]*?(<\/\1>|$)/g, '')
                .replace(/\n+/g, ' ').trim().slice(0, 80);
              if (txt) entries.push([a.id, { text: txt, at: ss[0].lastMessageAt }]);
            }
            if (!entries.some(([id]) => id === a.id)) {
              // 没有消息 → 行内预览留空，时间戳兜底走 createdEntries（W41）。
            }
          } catch { /* ignore */ }
        }),
      );
      if (!cancelled && entries.length) {
        setAgentLastMsg(prev => {
          const next = new Map(prev);
          for (const [id, entry] of entries) next.set(id, entry);
          _lastMsgCache = next;
          return next;
        });
      }
      if (!cancelled && createdEntries.length) {
        setAgentCreatedAt(prev => {
          const next = new Map(prev);
          for (const [id, at] of createdEntries) next.set(id, at);
          _agentCreatedCache = next;
          return next;
        });
      }
    };
    fetchInitial();

    // WS-driven updates: listen for real-time message events
    const agentIdSet = new Set(agents.map(a => a.id));
    // LN-28: prune rows for agents no longer on the roster (the Map used to grow
    // without bound — a deleted agent's preview lingered forever).
    setAgentLastMsg(prev => {
      let changed = false;
      const next = new Map<string, AgentLastMsg>();
      for (const [id, entry] of prev) { if (agentIdSet.has(id)) next.set(id, entry); else changed = true; }
      if (!changed) return prev;
      _lastMsgCache = next;
      return next;
    });
    const stripMarkup = (raw: string) => stripMarkdownForPreview(stripThinkingBlocks(raw)
      .replace(/<(invoke|function_calls|antml:\w+)\b[\s\S]*?(<\/\1>|$)/g, '')).slice(0, 120);
    const updateLastMsg = (agentId: string, message: string) => {
      if (!agentId || !message || !agentIdSet.has(agentId)) return;
      const txt = stripMarkup(message);
      if (!txt) return;
      setAgentLastMsg(prev => {
        const next = new Map(prev);
        next.set(agentId, { text: txt, at: new Date().toISOString() });
        _lastMsgCache = next;
        return next;
      });
    };
    const unsubProactive = wsClient.on('chat:proactive_message', (event) => {
      const p = event.payload;
      updateLastMsg((p['agentId'] as string) ?? '', (p['message'] as string) ?? '');
    });
    // NO `chat:message` subscription here — deliberately.
    //
    // That event is **channel** traffic (group / team / a2a-DM / notes). Its
    // `senderId` happens to be an agent id, so the old handler accepted it and
    // painted a GROUP reply as the agent's “latest message” in L1 — i.e. channel
    // content showing up on an agent's 1:1 entry (reproduced live 2026-10-24:
    // a group message + the agent's group answer both surfaced under the agent's
    // row). The agent's 1:1 preview has exactly two legitimate sources: its own
    // session transcript (fetchInitial above) and `chat:proactive_message`
    // (session traffic pushed by the server). Channel broadcasts are neither, so
    // the correct fix is to not subscribe at all rather than to filter one field
    // — there is no channel message that could ever belong in this preview.
    return () => { cancelled = true; unsubProactive(); };
  }, [agentIdsKey, isActive]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Data loading ──────────────────────────────────────────────────────────
  const refreshUngrouped = useCallback(() => {
    if (previewMode) return;
    api.teams.list().then(d => setUngrouped(d.ungrouped)).catch(() => {});
  }, [previewMode]);

  useEffect(() => {
    refreshUngrouped();
  }, [refreshUngrouped]);

  useEffect(() => {
    if (!isActive) return;
    const unsub1 = wsClient.on('team:update', refreshUngrouped);
    const unsub2 = wsClient.on('agent:removed', refreshUngrouped);
    return () => { unsub1(); unsub2(); };
  }, [refreshUngrouped, isActive]);

  // Close menus on outside click
  useEffect(() => {
    if (!teamMenu && !agentMenu && !humanMenu && !actionMenu && !gcMenu) return;
    const handler = () => {
      setTeamMenu(null);
      setAgentMenu(null);
      setHumanMenu(null);
      setGcMenu(null);
      setActionMenu(false);
    };
    const timer = setTimeout(() => document.addEventListener('click', handler), 0);
    return () => { clearTimeout(timer); document.removeEventListener('click', handler); };
  }, [teamMenu, agentMenu, humanMenu, actionMenu, gcMenu]);

  // ── Team actions ──────────────────────────────────────────────────────────

  // Deletion jobs started from here (or from the team profile). Single row set +
  // single poller live in lib/deletionJobStore.ts; this only renders team rows.
  const { jobs: teamDeletionJobs, retry: retryTeamDeletion, dismiss: dismissTeamDeletion } =
    useDeletionJobs({ kinds: ['team'] });

  const handleDeleteTeam = (teamId: string, teamName: string) => {
    askConfirm(
      `${t('common:delete')} "${teamName}"?`,
      t('modals.deleteTeam.message'),
      async (checked) => {
        const deleteMembers = checked?.['deleteMembers'] ?? true;
        const purgeFiles = checked?.['purgeFiles'] ?? false;
        try {
          const result = await api.teams.delete(teamId, deleteMembers, { purgeFiles });
          // 202 = accepted, not finished: the team row is already gone server-side but
          // its directories are still being cleaned in the background. Surface that as a
          // tracked row instead of keeping the click waiting.
          if (result?.jobId) {
            deletionJobStore.trackResponse({ jobId: result.jobId, kind: 'team', labels: [teamName], teamId });
            showToast(t('common:deletionJobs.queuedToast'));
          }
          onRefreshTeams();
          refreshUngrouped();
          window.dispatchEvent(new CustomEvent('markus:data-changed'));
        } catch (err) {
          showToast(
            t('common:deletionJobs.requestFailed', { error: err instanceof Error ? err.message : String(err) }),
            'error',
          );
        }
      },
      t('contextMenu.deleteTeam'),
      [
        { id: 'deleteMembers', label: t('modals.deleteTeam.deleteMembers'), defaultChecked: true },
        { id: 'purgeFiles', label: t('modals.deleteTeam.purgeFiles'), defaultChecked: false },
      ],
    );
  };

  const handleBatchAction = async (teamId: string, action: 'start' | 'stop') => {
    try {
      const fn = action === 'start' ? api.teams.startAll : api.teams.stopAll;
      const result = await fn(teamId);
      const ok = result.success?.length ?? 0;
      const fail = result.failed?.length ?? 0;
      if (fail > 0) showToast(t('batchAction.failed', { action: t(`batchAction.operation.${action}`), ok, fail }), 'error');
      else if (ok > 0) showToast(t('batchAction.succeeded', { count: ok, action: t(`batchAction.past.${action}`) }), 'success');
      onRefreshAgents();
    } catch (err) {
      showToast(t('batchAction.failedToRun', { action: t(`batchAction.operation.${action}`), error: err instanceof Error ? err.message : String(err) }), 'error');
    }
  };

  const handleSetManager = async (teamId: string, memberId: string, memberType: 'human' | 'agent') => {
    await api.teams.update(teamId, { managerId: memberId, managerType: memberType });
    onRefreshTeams();
  };

  const handleRenameTeam = async (teamId: string) => {
    if (!editTeamName.trim()) { setEditingTeam(null); return; }
    await api.teams.update(teamId, { name: editTeamName.trim() });
    setEditingTeam(null);
    onRefreshTeams();
  };

  // ── Agent actions ──────────────────────────────────────────────────────────

  const handleStartStop = async (agentId: string, status: string) => {
    if (status === 'offline') {
      await api.agents.start(agentId);
      onRefreshAgents();
      return;
    }
    // A human-initiated stop is sticky on the backend: no agent-initiated wakeup
    // will restart it — only a human starting it (individually or by starting the
    // whole team). Say that out loud before stopping, otherwise "stop" reads as a
    // resumable "pause" that does not exist.
    askConfirm(
      t('modals.stopAgent.title'),
      t('modals.stopAgent.message'),
      async () => {
        await api.agents.stop(agentId);
        onRefreshAgents();
      },
      t('contextMenu.stop'),
    );
  };

  const handleRemoveFromTeam = (teamId: string, memberId: string) => {
    askConfirm(
      t('modals.removeFromTeam.title'),
      t('modals.removeFromTeam.message'),
      async () => {
        await api.teams.removeMember(teamId, memberId);
        onRefreshTeams();
        refreshUngrouped();
      },
      t('common:remove'),
    );
  };

  const handleRemoveFromOrg = (id: string, name: string, type: 'agent' | 'human', teamId?: string) => {
    askConfirm(
      `${t('common:remove')} "${name}"?`,
      type === 'agent'
        ? t('modals.removeAgent.message')
        : t('modals.removeHuman.message'),
      async (checked) => {
        // If removing a team member, navigate to the team group chat after removal
        if (type === 'agent' && teamId) {
          const teamGc = groupChats.find(gc => gc.type === 'team' && gc.teamId === teamId);
          if (teamGc?.channelKey) {
            localStorage.setItem('markus_nav_after_remove', 'channel:' + teamGc.channelKey);
          }
        }
        if (type === 'agent') {
          const purgeFiles = checked?.['purgeFiles'] ?? false;
          await api.agents.remove(id, { purgeFiles });
        } else {
          await api.users.remove(id);
        }
        onRefreshAgents();
        onRefreshTeams();
        onRefreshHumans?.();
        refreshUngrouped();
        window.dispatchEvent(new CustomEvent('markus:data-changed'));
      },
      t('common:remove'),
      type === 'agent' ? [{ id: 'purgeFiles', label: t('modals.removeAgent.purgeFiles'), defaultChecked: false }] : undefined,
    );
  };

  /** Org-level Secretary — protected system agent. Not team「协调秘书」. */
  const isOrgSecretary = (a: AgentInfo) => {
    if (a.isOrgSecretary || a.protected) return true;
    if (a.teamId) return false;
    const role = (a.role ?? '').toLowerCase().trim();
    const name = (a.name ?? '').trim();
    // Customized ROLE.md titles become e.g. "Secretary 角色定义", not bare "secretary".
    return name === 'Secretary'
      || name === '秘书'
      || role === 'secretary'
      || role.startsWith('secretary');
  };

  // ── Drag-and-drop handlers ────────────────────────────────────────────────

  const handlePointerDown = (e: React.PointerEvent, agentId: string, fromTeamId?: string) => {
    // 移动端不做「按住拖动换团队」：列表本身要纵向滚动，200ms 就会被误判成拖拽，
    // 200ms→500ms 又变成点击死区。移动端把这个手势让给长按管理弹窗（W18）。
    if (isMobile) return;
    const agent = agents.find(ag => ag.id === agentId);
    if (agent && isOrgSecretary(agent)) return; // system Secretary cannot be moved
    dispatchDrag({ type: 'press', agentId, fromTeamId, x: e.clientX, y: e.clientY });
    dragTimerRef.current = setTimeout(() => {
      dispatchDrag({ type: 'start' });
    }, 200);
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (dragState.phase !== 'pending' || !dragTimerRef.current) return;
    const dx = Math.abs(e.clientX - dragState.x);
    const dy = Math.abs(e.clientY - dragState.y);
    if (dx > 5 || dy > 5) {
      // Moved before the press timer fired — it's a normal click/scroll, cancel drag.
      clearTimeout(dragTimerRef.current);
      dragTimerRef.current = null;
      dispatchDrag({ type: 'cancel' });
    }
  };

  const handlePointerUp = async () => {
    if (dragTimerRef.current) {
      clearTimeout(dragTimerRef.current);
      dragTimerRef.current = null;
    }
    if (dragState.phase !== 'dragging') {
      if (dragState.phase !== 'idle') dispatchDrag({ type: 'cancel' });
      return;
    }
    const { agentId, fromTeamId, overTeam } = dragState;
    suppressClickRef.current = true;
    dispatchDrag({ type: 'drop' });
    if (!overTeam) return;
    const targetTeamId = overTeam === '_ungrouped' ? undefined : overTeam;
    try {
      if (fromTeamId && fromTeamId !== targetTeamId) {
        await api.teams.removeMember(fromTeamId, agentId);
      }
      if (targetTeamId && targetTeamId !== fromTeamId) {
        const a = agents.find(ag => ag.id === agentId);
        await api.teams.addMember(targetTeamId, agentId, 'agent');
      }
      onRefreshTeams();
      onRefreshAgents();
      refreshUngrouped();
    } catch (err) {
      showToast(t('batchAction.moveFailed', { error: err instanceof Error ? err.message : String(err) }), 'error');
    }
  };

  // ── Computed ──────────────────────────────────────────────────────────────

  const teamMap = useMemo(() => new Map(teams.map(t => [t.id, t])), [teams]);
  const agentById = useMemo(() => new Map(agents.map(a => [a.id, a])), [agents]);
  const agentsByTeam = useMemo(() => {
    const map = new Map<string, AgentInfo[]>();
    const ug: AgentInfo[] = [];
    for (const a of agents) {
      if (a.teamId && teamMap.has(a.teamId)) {
        const list = map.get(a.teamId) ?? [];
        list.push(a);
        map.set(a.teamId, list);
      } else {
        ug.push(a);
      }
    }
    return { byTeam: map, ungrouped: ug };
  }, [agents, teamMap]);

  const toggleTeam = useCallback((tid: string) => setExpandedTeams(prev => {
    const next = new Set(prev);
    if (next.has(tid)) next.delete(tid); else next.add(tid);
    return next;
  }), []);

  // 跳转落点一致性（Owner 2026-12-08）：任何入口选中一个 agent，都把它所属团队
  // 展开。否则 L1 虽然展开了，光标却停在一个收起的团队行上，用户看不出这个 agent
  // 属于哪个团队 —— Cmd+P 搜索跳转最典型（搜到的是 agent 名，落点却是个闭合的组）。
  //
  // 「每个选中项只自动展开一次」：用户随后手动收起该团队必须被尊重，不能因为
  // agents 轮询刷新导致 agentsByTeam 重建就把它弹回来。
  const autoExpandedForRef = useRef<string | null>(null);
  useEffect(() => {
    const key = chatMode === 'direct' && selectedAgent ? `direct:${selectedAgent}` : null;
    if (!key) {
      autoExpandedForRef.current = null;
      return;
    }
    if (autoExpandedForRef.current === key) return;
    autoExpandedForRef.current = key;
    const teamId = teamIdForAgent(agentsByTeam.byTeam, selectedAgent);
    if (!teamId) return;
    setExpandedTeams(prev => (prev.has(teamId) ? prev : new Set(prev).add(teamId)));
  }, [chatMode, selectedAgent, agentsByTeam]);

  // ── Agent sidebar item renderer ──────────────────────────────────────────

  const renderAgentItem = (a: AgentInfo, teamId?: string) => {
    const selected = (chatMode === 'direct' && selectedAgent === a.id) || optimisticSelection === `agent:${a.id}`;
    const isExt = externalMarkusIds.has(a.id);
    const isStopped = a.status === 'offline';
    // Busy = backend says working, OR this client has an in-flight streaming
    // reply for the agent (a streamed response can outlive status → idle).
    // Routed through the SAME resolver the chat header badge uses — two local
    // derivations is exactly how the header ended up saying 空闲 while this
    // sidebar said 工作中 for the same agent at the same instant.
    // NOTE: an agent that is offline CANNOT be streaming — authoritative stop
    // must always win over a stale frontend refcount (missed endStream pair).
    const statusPres = resolveAgentStatus(a.status, !isStopped && streamingAgents.has(a.id));
    const isBusy = statusPres.tone === 'busy';
    const statusColor = statusPres.dotClass;

    const team = teamId ? teamMap.get(teamId) : undefined;
    const isManager = team?.managerId === a.id;

    // W19：第二行 = 最新消息（已去 markdown）；没消息时用角色描述（原来挤在第一行括号里）。
    const lastMsg = agentLastMsg.get(a.id);
    // W19：显示层统一去 markdown —— 无论预览来自首屏拉取还是 WS 推送，
    // 列表里都不允许出现 `**`/`#`/链接地址（两个写入路径就无需各管一遍）。
    const subtitle = lastMsg?.text ? stripMarkdownForPreview(lastMsg.text) : (a.role || '');
    // 第一行右侧时间戳：有消息用消息时间；没消息用 agent 创建时间（后端未下发则留空，不编造）。
    const stamp = formatL1Stamp(lastMsg?.at ?? agentCreatedAt.get(a.id));
    // W45：右侧通道同一时刻**只显示一个语义** —— 未读 > 积压 > 时间戳，互斥替代。
    // 三者并排就得为空列预留宽度，那正是“右侧一块空白”的来源；
    // 互斥之后时间戳直接贴右边缘，所有行天然对齐。
    const unreadCount = unreadByAgent?.get(a.id) ?? 0;

    const statusTitle = isBusy ? t('common:status.working') : a.status === 'error' ? t('common:status.error') : isStopped ? t('common:status.offline') : t('common:status.online');

    return (
      <div
        key={a.id}
        className={`relative mb-1 last:mb-0 ${isDragging && dragAgent?.agentId === a.id ? 'opacity-40' : ''}`}
        onPointerDown={e => { handlePointerDown(e, a.id, teamId); if (isAdmin) startLongPress(e, (x, y) => openAgentMenuAt(a.id, teamId, x, y)); }}
        onPointerMove={e => { handlePointerMove(e); trackLongPressMove(e); }}
        onPointerUp={() => { cancelLongPress(); void handlePointerUp(); }}
        onPointerCancel={cancelLongPress}
        onPointerLeave={cancelLongPress}
      >
        {/* 行容器拥有选中底色（含右侧管理按钮），按钮本体透明 —— W17 第 2/3 点 */}
        {/* W26：**不做颜色过渡**（Owner 2026-12-07 “旧项高亮应该立刻消失”）。
            选中态里的 ring 是 box-shadow，transition-colors 根本不管它，
            结果就是“边框先没、底色后没”的残影；干脆整个行容器不过渡。 */}
        <div className={`group/agentrow relative flex items-center rounded-lg ${l1SelectedClass(selected)}`}>
        <button
          data-l1-nav-id={`agent:${a.id}`}
          onClick={() => {
            // LN-29: a real drop must not also select the agent; the flag is consumed
            // exactly once so ordinary clicks still select.
            if (suppressClickRef.current) suppressClickRef.current = false;
            else { markOptimisticSelection(`agent:${a.id}`); afterPaint(() => onSelectAgent(a.id)); }
          }}
          onContextMenu={e => {
            if (!isAdmin) return;
            e.preventDefault();
            const pos = clampMenuPos(e);
            setMoveToOpen(false);
            setMoveToQuery('');
            setAgentMenu({ agentId: a.id, teamId, ...pos });
          }}
          className={`flex-1 min-w-0 flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-xs select-none text-fg-primary ${
            isMobile ? '' : 'touch-none'
          }`}
        >
          {/* W20：状态只由头像右下角那个点表达——不再用文字变灰 / “离线”字样。
              鼠标悬停头像时点放大；点头像 = 看概览（不是进聊天）。 */}
          <span className="group/avatar relative shrink-0">
            <Avatar
              name={a.name}
              avatarUrl={a.avatarUrl}
              size={28}
              bgClass="bg-surface-overlay text-fg-primary"
            />
            <span
              role="button"
              tabIndex={-1}
              title={statusTitle}
              onClick={e => { e.stopPropagation(); onViewProfile(a.id); }}
              className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-surface-primary transition-transform duration-150 group-hover/avatar:scale-150 ${statusColor}`}
            />
          </span>
          <div className="flex-1 min-w-0 text-left">
            <div className="flex items-center gap-1">
              <span className="truncate font-medium text-[12px] leading-tight">{a.name}</span>
              {isManager && <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" className="text-amber-500 shrink-0"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" /></svg>}
              {isExt && <span className="text-[8px] px-1 py-0 rounded bg-brand-500/20 text-brand-400 font-medium shrink-0 leading-relaxed">EXT</span>}
              {/* W45：单通道互斥（未读 > 积压 > 时间戳）。hover 时齿轮绝对定位
                  覆盖同一位置，所以这一列不需要为任何东西预留宽度。 */}
              <span className="ml-auto pl-1.5 shrink-0 flex items-center transition-opacity group-hover/agentrow:opacity-0">
                {unreadCount > 0 ? (
                  <span className="min-w-[16px] h-[16px] flex items-center justify-center text-[9px] font-semibold text-white bg-red-500 rounded-full px-1 leading-none">{unreadCount}</span>
                ) : stamp ? (
                  <span className="text-[9px] tabular-nums text-fg-tertiary">{stamp}</span>
                ) : null}
              </span>
            </div>
            <div className="truncate text-[10px] leading-tight mt-1 text-fg-secondary">
              {subtitle || '\u00A0'}
            </div>
          </div>
        </button>
        {isAdmin && !isMobile && (
          <button
            onClick={e => {
              e.stopPropagation();
              if (agentMenu?.agentId === a.id) { setAgentMenu(null); }
              else {
                const pos = clampMenuPos(e);
                setMoveToOpen(false);
                setMoveToQuery('');
                setAgentMenu({ agentId: a.id, teamId, ...pos });
              }
            }}
            className={`absolute right-1 top-1/2 -translate-y-1/2 w-7 h-7 flex items-center justify-center text-fg-muted hover:text-fg-primary rounded-md bg-surface-primary/80 backdrop-blur-sm hover:bg-white/[0.08] transition-opacity ${agentMenu?.agentId === a.id
              ? 'opacity-100'
              : 'opacity-0 pointer-events-none group-hover/agentrow:opacity-100 group-hover/agentrow:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto'}`}
            title={t('chat.rowActions')}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>
          </button>
        )}
        </div>
      </div>
    );
  };

  // ── Team row renderer (L1: simple clickable row, no nested agents) ────────

  const renderTeamRow = (tid: string, team: TeamInfo | null, memberCount: number, label: string) => {
    const isDropTarget = isDragging && dragOverTeam === tid && dragAgent?.fromTeamId !== tid;
    const isHighlighted = highlightTeamId === tid;
    const agentUnread = unreadByAgent ? (agentsByTeam.byTeam.get(tid) ?? []).reduce((sum, a) => sum + (unreadByAgent.get(a.id) ?? 0), 0) : 0;
    const teamGc = groupChats.find(gc => gc.type === 'team' && gc.teamId === tid);
    // Count under the SAME key this row opens. Team channels are synthetic
    // (`group:<teamId>`) and normally have no groupChats entry, so keying the
    // unread lookup on `teamGc` alone silently dropped their counts from the row
    // badge while the nav badge still counted them — the two numbers disagreed
    // and the extra could not be found anywhere on screen.
    const teamChKey = teamGc?.channelKey ?? teamChannelKey(tid);
    const channelUnread = unreadByChannel ? (unreadByChannel[teamChKey] ?? 0) : 0;
    const teamUnread = agentUnread + channelUnread;
    // W17 高亮只属于「主区域正在显示的那个对话」：团队行亮 = 它的群聊开着；
    // 成员行亮 = 该成员的单聊开着。上下文团队（成员被选中）靠展开组的底色表达，
    // 不再让团队行与成员行同时亮（Owner 2026-12-07 第 3 点）。
    const isTeamChatActive = (chatMode === 'channel' && activeChannel === teamChKey)
      || optimisticSelection === `team:${tid}`;

    const teamAgentList = agentsByTeam.byTeam.get(tid) ?? [];
    const stoppedCount = teamAgentList.filter(a => a.status === 'offline').length;
    const totalAgents = teamAgentList.length;
    const allStopped = totalAgents > 0 && stoppedCount === totalAgents;
    const someStopped = stoppedCount > 0 && !allStopped;
    const teamStatusDot = allStopped ? 'bg-gray-500' : someStopped ? 'bg-amber-500' : 'bg-green-500';
    // LN-23: expanded teams render their member rows nested (roster-consumed).
    const isExpanded = expandedTeams.has(tid);
    // W29：团队行的时间戳/预览 = 该团队**群聊**的最新一条；没有则留空（不拿成员消息凑）。
    const teamLatest = teamLastMsg.get(teamChKey);
    const teamLatestText = teamLatest?.text ?? '';
    // W41（Owner 2026-12-07）：群聊没消息时要显示**团队创建时间**。
    // TeamInfo 没有 createdAt，用成员「最早会话的 createdAt」近似 —— 注意不能取
    // agentLastMsg.at：对有消息的成员那是「最新消息时间」，拿它当创建时间是错的。
    const teamCreatedApprox = teamAgentList
      .map(a => agentCreatedAt.get(a.id))
      .filter((at): at is string => !!at)
      .sort()[0];
    const teamStamp = formatL1Stamp(teamLatest?.at ?? teamCreatedApprox);

    return (
      <div
        key={tid}
        data-team-id={tid}
        // W48（Owner）：组间间距 = L1 左右内距（mb-3 = px-3 = 12px）。
        // 原来 mb-1(4px) 与组内 agent 行距相同，加上组色不再有描边（W47），
        // 两个相邻团队的色块几乎连成一片，分组语义被压平。
        // 正确层级：组内行距(4px) < 组间(12px) = 内容与边界(12px)。
        className={`mb-3 rounded-xl ${isExpanded ? 'p-0.5' : ''} ${isDropTarget ? 'ring-1 ring-brand-500/50 bg-brand-500/5' : ''} ${isHighlighted ? 'ring-2 ring-brand-500 bg-brand-500/10' : ''}`}
        style={isExpanded ? teamTintStyle(tid, tintOverrides[tid]) : undefined}
        onPointerDown={e => { if (isAdmin && team) startLongPress(e, (x, y) => openTeamMenuAt(tid, x, y)); }}
        onPointerMove={trackLongPressMove}
        onPointerUp={cancelLongPress}
        onPointerCancel={cancelLongPress}
        onPointerEnter={() => { if (isDragging) dispatchDrag({ type: 'over', teamId: tid }); }}
        onPointerLeave={() => { cancelLongPress(); if (isDragging && dragOverTeam === tid) dispatchDrag({ type: 'over', teamId: null }); }}
      >
        <div className={`group/teamhdr relative flex items-center rounded-lg ${l1SelectedClass(isTeamChatActive)}`}>
          <button
            data-l1-nav-id={`team:${tid}`}
            onClick={() => {
              if (tid === '_ungrouped') return;
              // W37（Owner 2026-12-07）：移动端团队 item 只展开/收起成员列表，
              // 绝不进群聊——否则「想展开」就会误进群聊页。
              // 进群聊的唯一入口是展开后组内的「团队群聊」行（见下方 data-team-chat）。
              if (isMobile) {
                if (totalAgents > 0) toggleTeam(tid);
                return;
              }
              // Owner 2026-12-07（第 2 版）：只有当主区域**已经**在显示这个团队的群聊时，
              // 点击才收起成员；否则（例如当前选中的是团队成员）先切到群聊、成员保持展开，
              // 再点一次才收起。展开状态不因「切到团队」而丢。
              if (totalAgents > 0 && (isTeamChatActive || !isExpanded)) toggleTeam(tid);
              markOptimisticSelection(`team:${tid}`);
              afterPaint(() => onSelectTeam?.(tid));
            }}
            onContextMenu={e => {
              if (!isAdmin || !team) return;
              e.preventDefault();
              const pos = clampMenuPos(e);
              setTeamMenu({ teamId: tid, ...pos });
            }}
            className={`flex-1 flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-xs min-w-0 text-fg-primary`}
          >
            <div className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 relative ${allStopped ? 'bg-surface-overlay/60 text-fg-tertiary' : 'bg-surface-overlay text-fg-primary'}`}>
              {team?.avatarUrl ? (
                <img
                  src={team.avatarUrl}
                  alt={label}
                  className="w-full h-full rounded-full object-cover"
                  onError={(e) => {
                    (e.target as HTMLImageElement).style.display = 'none';
                    (e.target as HTMLImageElement).nextElementSibling?.classList.remove('hidden');
                  }}
                />
              ) : null}
              <svg className={`w-3 h-3 ${team?.avatarUrl ? 'hidden' : ''}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></svg>
              {totalAgents > 0 && <span className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-surface-primary ${teamStatusDot}`} />}
            </div>
            <div className="flex-1 min-w-0 text-left">
              {editingTeam === tid ? (
                <input
                  className="bg-transparent border-b border-brand-500 text-fg-primary text-[12px] font-medium outline-none w-full"
                  value={editTeamName}
                  onChange={e => setEditTeamName(e.target.value)}
                  onBlur={() => handleRenameTeam(tid)}
                  onKeyDown={e => { if (e.key === 'Enter') handleRenameTeam(tid); if (e.key === 'Escape') setEditingTeam(null); }}
                  onClick={e => e.stopPropagation()}
                  autoFocus
                />
              ) : (
                <div className="flex items-center gap-1 min-w-0">
                  <span className="truncate font-medium text-[12px] leading-tight min-w-0">{label}</span>
                  {/* W29：展开/收起箭头常显（名字可截断，箭头永不被挤掉）。
                      W35：移动端改用右侧**独立可点**的箭头按钮（见下方 data-team-toggle
                      那个 button），行内这个只做视觉提示，避免屏上出现两个看起来一样的箭头。 */}
                  {!isMobile && (
                    <svg
                      className="shrink-0 w-3 h-3 text-fg-tertiary"
                      viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"
                      strokeLinecap="round" strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      {isExpanded ? <polyline points="6 9 12 15 18 9" /> : <polyline points="9 6 15 12 9 18" />}
                    </svg>
                  )}
                  {/* W45：团队行同样是单通道互斥 —— 未读替代时间戳，不再并排。 */}
                  <span className="ml-auto pl-1.5 shrink-0 flex items-center transition-opacity group-hover/teamhdr:opacity-0">
                    {teamUnread > 0 ? (
                      <span className="min-w-[16px] h-[16px] flex items-center justify-center text-[9px] font-semibold text-white bg-red-500 rounded-full px-1 leading-none">{teamUnread}</span>
                    ) : teamStamp ? (
                      <span className="text-[9px] tabular-nums text-fg-tertiary">{teamStamp}</span>
                    ) : null}
                  </span>
                </div>
              )}
              <div className="text-[10px] text-fg-secondary leading-tight mt-1 flex items-center gap-1.5">
                {teamLatestText ? (
                  <>
                    <span className="truncate min-w-0">{teamLatestText}</span>
                    <span className="ml-auto shrink-0">{t('chat.members_other', { count: memberCount })}</span>
                  </>
                ) : (
                  <span className="shrink-0">{t('chat.members_other', { count: memberCount })}</span>
                )}
                {someStopped && <span className="text-[8px] px-1 py-0 rounded bg-amber-500/20 text-amber-500 font-medium leading-relaxed">{stoppedCount}/{totalAgents}</span>}
              </div>
            </div>
          </button>

          {/* W35（Owner 2026-12-07）：移动端团队行右侧箭头**独立可点**——
              只展开/收起成员列表，绝不因为「想展开」而误进团队群聊。
              热区由 .touch-hot 撑到 44px，可见图标仍是 14px，不改行高。 */}
          {isMobile && totalAgents > 0 && (
            <button
              type="button"
              data-team-toggle={tid}
              aria-expanded={isExpanded}
              aria-label={isExpanded ? t('chat.collapseTeam') : t('chat.expandTeam')}
              onClick={e => {
                e.preventDefault();
                e.stopPropagation();
                toggleTeam(tid);
              }}
              className="touch-hot shrink-0 w-8 h-8 flex items-center justify-center rounded-md text-fg-tertiary active:bg-surface-overlay transition-colors"
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                {isExpanded ? <polyline points="6 9 12 15 18 9" /> : <polyline points="9 6 15 12 9 18" />}
              </svg>
            </button>
          )}

          {isAdmin && team && !isMobile && (
            <button
              onClick={e => { e.stopPropagation(); if (teamMenu?.teamId === tid) { setTeamMenu(null); } else { const pos = clampMenuPos(e); setTeamMenu({ teamId: tid, ...pos }); } }}
              className={`absolute right-1 top-1/2 -translate-y-1/2 w-7 h-7 flex items-center justify-center text-fg-muted hover:text-fg-primary rounded-md bg-surface-primary/80 backdrop-blur-sm hover:bg-white/[0.08] transition-opacity ${teamMenu?.teamId === tid
                ? 'opacity-100'
                : 'opacity-0 pointer-events-none group-hover/teamhdr:opacity-100 group-hover/teamhdr:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto'}`}
              title={t('chat.rowActions')}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>
            </button>
          )}
        </div>

        {isDropTarget && isDragging && (
          <div className="text-[9px] text-brand-500 px-4 py-0.5 animate-pulse">{t('chat.dropHere')}</div>
        )}
        {isExpanded && (
          <div className="ml-0.5 mt-0.5 pb-0.5">
            {/* W37（Owner 2026-12-07）：移动端进团队群聊的**唯一入口**。
                团队 item 本身只负责展开/收起，所以把「进群聊」做成组内第一行。
                W38：按 agent 行同一套视觉规则 —— 图标 + 两行（名字/时间 + 最新消息/未读）。 */}
            {isMobile && tid !== '_ungrouped' && (
              <button
                data-team-chat={tid}
                onClick={() => onSelectChannel?.(teamChKey)}
                className="w-full flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-[11px] text-fg-primary active:bg-surface-overlay transition-colors"
              >
                <div className="w-7 h-7 rounded-full bg-brand-500/15 flex items-center justify-center shrink-0">
                  <svg className="w-3.5 h-3.5 text-brand-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>
                </div>
                <div className="flex-1 min-w-0 text-left">
                  <div className="flex items-center gap-1 min-w-0">
                    <span className="truncate font-medium text-[12px] leading-tight min-w-0">{teamGc?.name ?? label}</span>
                    {/* W45：与 agent 行同一套单通道互斥 —— 未读替代时间戳，不再并排。 */}
                    <span className="ml-auto pl-1.5 shrink-0 flex items-center">
                      {channelUnread > 0 ? (
                        <span className="min-w-[16px] h-[16px] flex items-center justify-center text-[9px] font-semibold text-white bg-red-500 rounded-full px-1 leading-none">{channelUnread}</span>
                      ) : teamStamp ? (
                        <span className="text-[9px] tabular-nums text-fg-tertiary">{teamStamp}</span>
                      ) : null}
                    </span>
                  </div>
                  <div className="text-[10px] text-fg-secondary leading-tight mt-1 flex items-center gap-1.5">
                    <span className="truncate min-w-0">{teamLatestText || t('chat.groupChat')}</span>
                  </div>
                </div>
                {/* W45：群聊行与 agent 行同一套「单通道互斥」（未读 > 时间戳），
                    所以不再需要 W39b 那个为对齐而存在的空徽标列占位。 */}
              </button>
            )}
            {rosterTeamAgents(roster, tid).map(it => {
              const a = agentById.get(it.agentId);
              return a ? renderAgentItem(a, tid) : null;
            })}
          </div>
        )}
      </div>
    );
  };

  // ── Render ────────────────────────────────────────────────────────────────

  // Group chats split — ONE source shared with the roster (W7 / LN-23): the
  // render sections and deriveL1Roster consume the same buckets.
  const groupChatsByTeam = useMemo(() => splitGroupChats(groupChats, teams), [groupChats, teams]);

  // ── Agent 私聊频道：确定性排序（对应「L1 底部私聊顺序错乱」）──────────────────
  // W7 / LN-23: the inline order map was a THIRD copy of the L1 agent order —
  // ordering now comes from lib/l1Roster's canonicalAgentOrder (shared with
  // the roster), so the DM order can never drift from the roster again.
  const dmChannelsOrdered = useMemo(
    () => orderDmChannels(groupChatsByTeam.dmChannels, agents, teams),
    [groupChatsByTeam.dmChannels, agents, teams],
  );

  const [dmSectionExpanded, setDmSectionExpanded] = useState(() => loadSidebarUiPrefs().dmSectionExpanded);

  // LN-24: ONE persisted prefs object (markus_team_sidebar_ui), ONE writer —
  // both prefs save together on any change. Best-effort (load/save are guarded).
  useEffect(() => {
    saveSidebarUiPrefs({ expandedTeams: [...expandedTeams], dmSectionExpanded });
  }, [expandedTeams, dmSectionExpanded]);

  const dmHasActiveChannel = chatMode === 'channel' && groupChatsByTeam.dmChannels.some(gc => gc.channelKey === activeChannel);
  // Auto-expand once when a DM channel becomes active so the selected chat is
  // visible, but keep the toggle fully user-controlled afterwards (a derived
  // `expanded || hasActive` made it impossible to collapse while a DM was open).
  useEffect(() => {
    if (dmHasActiveChannel) setDmSectionExpanded(true);
  }, [dmHasActiveChannel]);

  // Flat L1 roster in VISUAL order — the single derivation (W7 / LN-23) that
  // the teams render section, j/k navigation, scrollIntoView and the DM
  // ordering all consume. An expanded team contributes its member rows inline
  // (right after its team row), so the keyboard cursor never loses a visible row.
  const roster = useMemo((): L1RosterItem[] => deriveL1Roster({
    authUserId: authUser?.id,
    humans,
    agents,
    teams,
    groupChats,
    expandedTeams,
    dmSectionExpanded,
  }), [authUser?.id, humans, agents, teams, groupChats, expandedTeams, dmSectionExpanded]);

  const rosterRef = useRef(roster);
  rosterRef.current = roster;

  // 单一游标解析：j/k 与 L/Enter 共用同一份选择状态，不复制第二份派生。
  const resolveCursor = useCallback(() => resolveRosterCursor(rosterRef.current, {
    chatMode,
    selectedAgent,
    activeChannel,
    activeDmUserId,
    selectedTeamId: selectedTeamId ?? null,
    authUserId: authUser?.id,
  }), [chatMode, selectedAgent, activeChannel, activeDmUserId, selectedTeamId, authUser?.id]);

  /**
   * 导航落地时把「当前会话」那一行滚进视口。
   *
   * 为什么不复用上面的滚动记忆：记忆回答的是「上次停在哪」，导航要的是
   * 「目标在哪」。两者不是同一个位置时，目标行就落在视口外 —— 用户被送到
   * 一个会话，却在名单里找不到它。
   *
   * 只在 revealActiveSeq 变化（导航落地）时抢滚动；用户自己点行 / 滚列表
   * 一律不干预。落地即作废滚动记忆，否则下面 80ms / 260ms 的补偿还原会把
   * 视口拽回旧位置。
   */
  useEffect(() => {
    if (!revealActiveSeq || hidden || isMobile) return;
    _l1ScrollTop = 0;
    _l1DocScrollTop = 0;
    let raf = 0;
    let tries = 0;
    const reveal = () => {
      const idx = resolveCursor();
      const item = idx >= 0 ? rosterRef.current[idx] : null;
      if (!item) return;
      // 目标行可能不在 DOM 里：团队群聊渲染在**可折叠的团队行**下面，团队收起时
      // 它没有节点（真机实测：channel:group:team_xxx 查不到，team:team_xxx 在）。
      // 退到它的团队行 —— 至少把用户带到正确的位置；不去自动展开团队，
      // 那是会落盘的侧栏偏好，不该被一次导航改掉。
      const candidates = [item.id];
      const ck = (item as { channelKey?: string }).channelKey;
      if (ck && ck.startsWith('group:team_')) {
        candidates.push(`team:${ck.slice('group:team_'.length)}`);
      }
      for (const id of candidates) {
        const el = document.querySelector<HTMLElement>(`[data-l1-nav-id="${id}"]`);
        if (el) { el.scrollIntoView({ block: 'nearest' }); return; }
      }
      // 列表还在渲染（首次数据未到）→ 再等一帧。
      if (tries++ < 12) raf = requestAnimationFrame(reveal);
    };
    reveal();
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealActiveSeq, hidden, isMobile]);

  const activateL1Item = useCallback((item: L1RosterItem) => {
    if (item.kind === 'dm') onSelectDm(item.userId);
    else if (item.kind === 'channel') onSelectChannel(item.channelKey);
    else if (item.kind === 'agent') onSelectAgent(item.agentId);
    else if (item.kind === 'team') onSelectTeam?.(item.teamId);
    requestAnimationFrame(() => {
      document.querySelector(`[data-l1-nav-id="${item.id}"]`)?.scrollIntoView({ block: 'nearest' });
    });
  }, [onSelectDm, onSelectChannel, onSelectAgent, onSelectTeam]);

  // L1 keyboard: j/k move roster, H → L0, L / → / Enter 在团队行上展开或收起成员
  useEffect(() => {
    if (previewMode || isMobile || !isActive || hidden) return;
    const onKey = (e: KeyboardEvent) => {
      const pane = layout?.keyboardPane ?? 'content';
      if (pane === 'l0') return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;

      if (anyMenuOpenRef.current) return; // LN-26: an open menu owns the keyboard
      const bare = e.key.length === 1 ? e.key.toLowerCase() : e.key;

      if (bare === 'h' || bare === 'ArrowLeft') {
        if (pane !== 'l1') return; // Team.tsx / L2 handle other panes
        e.preventDefault();
        e.stopPropagation();
        // W51（Owner 2026-12-08）：Vim 树语义 —— h = 收起，且逐层向外。
        // 选中项是已展开的团队 → 先收起它；能收的都收完了，才回 L0。
        const itemsH = rosterRef.current;
        const idxH = resolveCursor();
        const itemH = idxH >= 0 ? itemsH[idxH] : undefined;
        if (itemH?.kind === 'team' && expandedTeams.has(itemH.teamId)) {
          toggleTeam(itemH.teamId);
          return;
        }
        layout?.setL0FocusPageId(PAGE.TEAM);
        layout?.setLeftCollapsed(false);
        layout?.setKeyboardPane('l0');
        return;
      }
      if (bare === 'l' || bare === 'ArrowRight' || bare === 'Enter') {
        if (pane !== 'l1') return;
        e.preventDefault();
        e.stopPropagation();
        // W51 + W53（Owner 2026-12-08）：l = 深入一层。
        //   团队未展开 → 展开（进入该团队）
        //   已展开 / 非团队行 → 焦点进入内容区（再深入一层）
        // 与 h 的「退出一层」对称，h/l 在自己层级永远是进/出，不需要记两套语义。
        const items = rosterRef.current;
        const idx = resolveCursor();
        const item = idx >= 0 ? items[idx] : undefined;
        if (item?.kind === 'team' && !expandedTeams.has(item.teamId)) {
          toggleTeam(item.teamId);
        } else {
          layout?.setKeyboardPane('content');
        }
        return;
      }

      // ── W51（Owner 2026-12-08）：Vimium 式纵向跳转 + 团队展开/收起 ──────────
      // 注意：G / K / J 必须在 bare（会 toLowerCase）**之前**判，否则 g/G 不可分。
      // j/k 仍是上下移动：如果把 j/k 也绑成收起/展开，每次导航都会翻转团队
      // 展开态、列表长度变化 → 光标乱跳，导航本身坏掉。所以方向直觉放到大写。
      if (pane === 'l1') {
        const items = rosterRef.current;
        const idx = resolveCursor();
        const item = idx >= 0 ? items[idx] : undefined;

        // G（Shift+g）：跳到最后一项
        if (e.key === 'G') {
          e.preventDefault();
          e.stopPropagation();
          layout?.setKeyboardPane('l1');
          if (items.length > 0) activateL1Item(items[items.length - 1]!);
          return;
        }

        // gg：500ms 内连按两次 g → 跳到第一项（Vimium 语义）
        if (bare === 'g') {
          const now = Date.now();
          if (now - lastGPressRef.current < 500) {
            lastGPressRef.current = 0;
            e.preventDefault();
            e.stopPropagation();
            layout?.setKeyboardPane('l1');
            if (items.length > 0) activateL1Item(items[0]!);
            return;
          }
          lastGPressRef.current = now;
          return; // 第一次 g 先记账，等第二次
        }

      }

      if (pane !== 'l1' && !(focused && (bare === 'j' || bare === 'k' || bare === 'ArrowDown' || bare === 'ArrowUp'))) {
        return;
      }
      const move = bare === 'j' || bare === 'ArrowDown' ? 1
        : bare === 'k' || bare === 'ArrowUp' ? -1
        : 0;
      if (!move) return;
      e.preventDefault();
      e.stopPropagation();
      layout?.setKeyboardPane('l1');

      const items = rosterRef.current;
      if (items.length === 0) return;

      // W7 / LN-23: cursor resolution is a pure lib function now — an agent
      // that is not listed (member of a collapsed team) anchors on its team
      // row instead of jumping the cursor to the top of the list.
      const resolved = resolveCursor();
      const cur = resolved < 0 ? (move > 0 ? -1 : 0) : resolved;
      const nextIdx = Math.max(0, Math.min(items.length - 1, cur + move));
      activateL1Item(items[nextIdx]!);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [
    previewMode, isMobile, isActive, hidden, layout, focused,
    resolveCursor, activateL1Item, toggleTeam, expandedTeams,
  ]);

  // W15(LN-25) / W17：选中色是语义 token，不是散落的 className。三层视觉：
  //   ① 展开团队的组底色（bg-surface-overlay/25，包住团队行 + 成员行）
  //   ② 当前对话行（bg-surface-overlay，比组底色更亮；人类 DM 用绿色语义令牌）
  //   ③ 键盘焦点行（brand 底色 + inset ring）
  // 选中底色挂在**行容器**而不是行内按钮上，右侧管理按钮也一起吃这层底色。
  // W36（Owner 2026-12-07）：移动端 L1 与内容区是**不同页面**（列表独占全屏），
  // 列表上看不到主体，选中底色失去指代意义，只剩「刚才点过」的误读；
  // 高亮只属于桌面端（列表与主体同屏，用来标识主体内容属于哪个 item）。
  // 注：展开团队的组底色不是选中态，它表「组归属」，移动端照旧。
  const l1SelectedClass = (isSelected: boolean, kind: 'default' | 'human' = 'default') => {
    if (isMobile) return '';
    return isSelected
      ? (focused
          ? 'bg-brand-500/25 ring-1 ring-inset ring-brand-500/40'
          : kind === 'human' ? 'bg-green-500/15' : 'bg-brand-500/15 ring-1 ring-inset ring-brand-500/25')
      : 'hover:bg-surface-overlay/60';
  };

  return (
    <>
      {/* W46（Owner）：L1 不做 pane 级边框 —— 键盘焦点不再画整圈 ring。
          列表本身已有「当前选中行」高亮作为反馈，外圈只是把 L1 框起来，
          视觉上等于「整块 L1 有边框」。与主体之间的唯一分隔 = 拖拽手柄里那根
          w-px bg-border-default（与右栏分割线同一表达）。 */}
      <div data-keyboard-pane="l1" className={`bg-surface-primary flex flex-col ${width != null ? 'shrink-0' : 'flex-1 min-w-0'}`} style={hidden ? { display: 'none' } : width != null ? { width } : undefined}>
        {/* Header with title + manage button */}
        <div data-electron-drag className="px-4 h-14 flex items-center shrink-0 gap-2">
          {isMobile && <MobileMenuButton />}
          {!isMobile && onCollapse && (
            <button
              onClick={onCollapse}
              className="w-8 h-8 flex items-center justify-center rounded-lg transition-colors shrink-0 bg-brand-500/15 text-brand-500 hover:bg-brand-500/25"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                <line x1="9" y1="3" x2="9" y2="21" />
              </svg>
            </button>
          )}
          <h2 className="text-lg font-semibold">{t('chat.title')}</h2>
          {isAdmin && (
            <div data-no-drag className="ml-auto relative" ref={actionMenuRef}>
              <button
                onClick={() => setActionMenu(!actionMenu)}
                className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-on-brand bg-brand-600 hover:bg-brand-700 rounded-lg shadow-sm transition-colors"
              >
                <span className="opacity-70">+</span> {t('chat.manage')}
                <svg className={`w-2.5 h-2.5 transition-transform ${actionMenu ? 'rotate-180' : ''}`} fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
                </svg>
              </button>
              {actionMenu && (
                <div ref={el => {
                  if (!el) return;
                  const rect = el.getBoundingClientRect();
                  const vw = window.innerWidth;
                  const pad = 8;
                  if (rect.right > vw - pad) { el.style.left = 'auto'; el.style.right = '0'; }
                  if (rect.left < pad) { el.style.left = '0'; el.style.right = 'auto'; }
                }} className="absolute right-0 top-full mt-1 w-48 max-w-[calc(100vw-1rem)] bg-surface-elevated border border-border-default rounded-lg shadow-xl z-50 overflow-hidden">
                  <button onClick={() => { setActionMenu(false); setShowMethodChoice('agent'); }}
                    className="w-full text-left px-4 py-2.5 text-xs text-fg-secondary hover:bg-surface-elevated transition-colors">
                    <div className="font-medium flex items-center gap-1.5">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="11" width="18" height="10" rx="2" /><circle cx="12" cy="5" r="2" /><path d="M12 7v4" /><circle cx="9" cy="16" r="1" fill="currentColor" stroke="none" /><circle cx="15" cy="16" r="1" fill="currentColor" stroke="none" /></svg>
                      {t('chat.addAgent')}
                    </div>
                    <div className="text-[10px] text-fg-tertiary mt-0.5 pl-[18px]">{t('chat.addAgentDesc')}</div>
                  </button>
                  <button onClick={() => { setActionMenu(false); setShowMethodChoice('team'); }}
                    className="w-full text-left px-4 py-2.5 text-xs text-fg-secondary hover:bg-surface-elevated border-t border-border-default transition-colors">
                    <div className="font-medium flex items-center gap-1.5">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><line x1="19" y1="8" x2="19" y2="14" /><line x1="22" y1="11" x2="16" y2="11" /></svg>
                      {t('chat.newTeam')}
                    </div>
                    <div className="text-[10px] text-fg-tertiary mt-0.5 pl-[18px]">{t('chat.newTeamDesc')}</div>
                  </button>
                  <button onClick={() => { setActionMenu(false); setShowAddHuman(true); }}
                    className="w-full text-left px-4 py-2.5 text-xs text-green-600 hover:bg-surface-elevated border-t border-border-default transition-colors">
                    <div className="font-medium flex items-center gap-1.5">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M20 8v6" /><path d="M23 11h-6" /></svg>
                      {t('chat.addHuman')}
                    </div>
                    <div className="text-[10px] text-fg-tertiary mt-0.5 pl-[18px]">{t('chat.addHumanDesc')}</div>
                  </button>
                  <button onClick={() => { setActionMenu(false); setShowCreateGroupChat(true); }}
                    className="w-full text-left px-4 py-2.5 text-xs text-fg-secondary hover:bg-surface-elevated border-t border-border-default transition-colors">
                    <div className="font-medium flex items-center gap-1.5">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z" /><path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1" /></svg>
                      {t('chat.newGroupChat')}
                    </div>
                    <div className="text-[10px] text-fg-tertiary mt-0.5 pl-[18px]">{t('chat.newGroupChatDesc')}</div>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Sidebar content */}
        <div ref={sidebarScrollRef} className="flex-1 overflow-y-auto px-3 py-2 flex flex-col">

          {/* People — shown first, flat list */}
          <div className="mb-2">
            <p className="text-[10px] font-semibold text-fg-muted uppercase tracking-wider mb-1.5 px-2.5">{t('chat.people')}</p>

            {authUser && (
              <button
                data-l1-nav-id={`dm:${authUser.id}`}
                onClick={() => onSelectDm(authUser.id)}
                className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs mb-0.5 transition-colors text-fg-primary ${
                  l1SelectedClass(chatMode === 'dm' && (activeDmUserId === authUser.id || !activeDmUserId))
                }`}
              >
                <Avatar
                  name={authUser.name}
                  avatarUrl={authUser.avatarUrl}
                  size={28}
                  bgClass="bg-brand-500/15 text-brand-400"
                />
                <div className="flex-1 min-w-0 text-left">
                  <div className="truncate font-medium text-[12px] leading-tight">{authUser.name}</div>
                  <div className="text-fg-secondary truncate text-[10px] leading-tight mt-0.5">{t('chat.myNotes')}</div>
                </div>
                <span className="text-fg-secondary shrink-0"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" /><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" /></svg></span>
              </button>
            )}

            {humans.filter(h => h.id !== authUser?.id).map(h => {
              const dmChKey = authUser?.id ? `dm:${[authUser.id, h.id].sort().join(':')}` : '';
              const dmUnread = dmChKey && unreadByChannel ? (unreadByChannel[dmChKey] ?? 0) : 0;
              return (
              <button
                key={h.id}
                data-l1-nav-id={`dm:${h.id}`}
                onClick={() => onSelectDm(h.id)}
                onContextMenu={e => {
                  if (!isAdmin || h.id === authUser?.id) return;
                  e.preventDefault();
                  const pos = clampMenuPos(e);
                  setHumanMenu({ userId: h.id, ...pos });
                }}
                className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs mb-0.5 transition-colors text-fg-primary ${
                  l1SelectedClass(chatMode === 'dm' && activeDmUserId === h.id, 'human')
                }`}
              >
                <Avatar
                  name={h.name}
                  avatarUrl={h.avatarUrl}
                  size={28}
                  bgClass="bg-green-500/10 text-green-500"
                />
                <div className="flex-1 min-w-0 text-left">
                  <div className="truncate font-medium text-[12px] leading-tight">{h.name}</div>
                  <div className="text-fg-secondary truncate text-[10px] leading-tight mt-0.5">{h.email || h.role}</div>
                </div>
                {dmUnread > 0 ? (
                  <span className="min-w-[16px] h-[16px] flex items-center justify-center text-[9px] font-semibold text-white bg-red-500 rounded-full px-1 leading-none shrink-0">{dmUnread}</span>
                ) : (
                  <span className="w-2 h-2 rounded-full bg-green-500 shrink-0" />
                )}
              </button>
              );
            })}
          </div>

          {/* Custom group chats */}
          {groupChatsByTeam.custom.length > 0 && (
            <div className="mb-2">
              <p className="text-[10px] font-semibold text-fg-muted uppercase tracking-wider mb-1 px-2.5">{t('chat.groups')}</p>
              {groupChatsByTeam.custom.map(gc => {
                const isActive = chatMode === 'channel' && activeChannel === gc.channelKey;
                return (
                  <button
                    key={gc.id}
                    data-l1-nav-id={`channel:${gc.channelKey}`}
                    onClick={() => onSelectChannel(gc.channelKey)}
                    onContextMenu={e => {
                      e.preventDefault();
                      const pos = clampMenuPos(e);
                      setGcMenu({ gcId: gc.id, ...pos });
                    }}
                    className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs mb-0.5 transition-colors text-fg-primary ${
                      l1SelectedClass(isActive)
                    }`}
                  >
                    <div className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 bg-surface-overlay text-fg-primary">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>
                    </div>
                    <div className="flex-1 min-w-0 text-left">
                      <span className="truncate font-medium text-[12px] leading-tight block">{gc.name}</span>
                      <div className="text-[10px] text-fg-secondary leading-tight mt-0.5">{t('chat.members_other', { count: gc.memberCount ?? 0 })}</div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {/* Teams + Agents */}
          {initialLoading ? (
            <div className="space-y-3 px-1 mb-2">
              {[...Array(6)].map((_, i) => (
                <div key={i} className="flex items-center gap-2.5 animate-pulse">
                  <div className="w-6 h-6 rounded-lg bg-surface-overlay shrink-0" />
                  <div className="flex-1 space-y-1.5">
                    <div className="h-2.5 bg-surface-overlay rounded w-24" />
                    <div className="h-2 bg-surface-overlay rounded w-36" />
                  </div>
                  <div className="w-2 h-2 rounded-full bg-surface-overlay shrink-0" />
                </div>
              ))}
            </div>
          ) : agents.length === 0 && teams.length === 0 ? (
            <p className="text-xs text-fg-tertiary px-1 mb-2">{t('chat.noAgentsYet')}</p>
          ) : null}

          {/* Unmatched group chats (no matching team) */}
          {groupChatsByTeam.unmatched.map(gc => {
            const chUnread = unreadByChannel?.[gc.channelKey] ?? 0;
            return (
              <button
                key={gc.id}
                data-l1-nav-id={`channel:${gc.channelKey}`}
                onClick={() => onSelectChannel(gc.channelKey)}
                className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs mb-0.5 transition-colors text-fg-primary ${
                  l1SelectedClass(chatMode === 'channel' && activeChannel === gc.channelKey)
                }`}
              >
                <div className="w-7 h-7 rounded-full flex items-center justify-center shrink-0 bg-surface-overlay text-fg-primary">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>
                </div>
                <div className="flex-1 min-w-0 text-left">
                  <span className="truncate font-medium text-[12px] leading-tight block">{gc.name}</span>
                  <div className="text-[10px] text-fg-secondary leading-tight mt-0.5">{t('chat.groupChat')}</div>
                </div>
                {chUnread > 0 ? (
                  <span className="min-w-[16px] h-[16px] flex items-center justify-center text-[9px] font-semibold text-white bg-red-500 rounded-full px-1 leading-none">{chUnread}</span>
                ) : gc.memberCount !== undefined && gc.memberCount > 0 ? (
                  <span className="text-[9px] text-fg-secondary shrink-0">{gc.memberCount}</span>
                ) : null}
              </button>
            );
          })}

          {/* Ungrouped agents listed individually */}
          {agentsByTeam.ungrouped.length > 0 && (
            <div className="mb-2">
              <p className="text-[10px] font-semibold text-fg-muted uppercase tracking-wider mb-1.5 px-2.5">{t('chat.agents')}</p>
              {agentsByTeam.ungrouped.map(a => renderAgentItem(a))}
            </div>
          )}
          {/* Teams as clickable rows — iterated in ROSTER order (W7 / LN-23:
              the keyboard list and the render list used to be two separate
              derivations and they drifted). Click drills into L2; an expanded
              team renders its member rows nested (roster-consumed). */}
          {teams.length > 0 && (
            <div className="mb-2" ref={teamsSectionRef}>
              <p className="text-[10px] font-semibold text-fg-muted uppercase tracking-wider mb-1.5 px-2.5">{t('chat.teams')}</p>
              {rosterTeams(roster).map(teamItem => {
                const tm = teamMap.get(teamItem.teamId);
                if (!tm) return null;
                const agentList = agentsByTeam.byTeam.get(tm.id) ?? [];
                const memberCount = tm.members?.length || agentList.length;
                return renderTeamRow(tm.id, tm, memberCount, tm.name);
              })}
              {teamDeletionJobs.length > 0 && (
                <div className="mt-1.5" data-testid="team-deletion-jobs">
                  <p className="text-[10px] text-fg-muted uppercase tracking-wider mb-1 px-2.5">
                    {t('common:deletionJobs.cleaning')}
                  </p>
                  <DeletionJobRows
                    jobs={teamDeletionJobs}
                    onRetry={async id => {
                      try { await retryTeamDeletion(id); }
                      catch (err) {
                        showToast(
                          t('common:deletionJobs.requestFailed', { error: err instanceof Error ? err.message : String(err) }),
                          'error',
                        );
                      }
                    }}
                    onDismiss={dismissTeamDeletion}
                  />
                </div>
              )}
            </div>
          )}

          {/* No teams and no ungrouped agents — flat agent list as fallback */}
          {teams.length === 0 && agentsByTeam.ungrouped.length === 0 && agents.length > 0 && agents.map(a => renderAgentItem(a))}

          {/* Agent-to-Agent DM channels — collapsible */}
          {dmChannelsOrdered.length > 0 && (
            <div className="mb-2">
              <button
                onClick={() => setDmSectionExpanded(v => !v)}
                className="w-full flex items-center gap-1.5 px-2.5 py-1 text-[10px] font-semibold text-fg-muted uppercase tracking-wider hover:text-fg-secondary transition-colors"
              >
                <svg className={`w-2.5 h-2.5 transition-transform ${dmSectionExpanded ? 'rotate-90' : ''}`} fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M7.21 14.77a.75.75 0 01.02-1.06L11.168 10 7.23 6.29a.75.75 0 111.04-1.08l4.5 4.25a.75.75 0 010 1.08l-4.5 4.25a.75.75 0 01-1.06-.02z" clipRule="evenodd" />
                </svg>
                {t('chat.agentDMs')}
                <span className="ml-auto text-[9px] font-normal text-fg-tertiary">{dmChannelsOrdered.length}</span>
              </button>
              {dmSectionExpanded && dmChannelsOrdered.map(gc => {
                const isActive = chatMode === 'channel' && activeChannel === gc.channelKey;
                const chUnread = unreadByChannel?.[gc.channelKey] ?? 0;
                const dmLabel = gc.name.replace(/^DM:\s*/, '');
                return (
                  <button
                    key={gc.id}
                    data-l1-nav-id={`channel:${gc.channelKey}`}
                    onClick={() => onSelectChannel(gc.channelKey)}
                    className={`w-full flex items-center gap-2.5 px-2.5 pl-5 py-1.5 rounded-lg text-xs mb-0.5 transition-colors text-fg-primary ${
                      l1SelectedClass(isActive)
                    }`}
                  >
                    <div className="w-5 h-5 rounded-full flex items-center justify-center shrink-0 bg-surface-overlay/60 text-fg-tertiary text-[9px]">
                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                      </svg>
                    </div>
                    <span className="flex-1 min-w-0 text-left truncate text-[11px] text-fg-secondary">{dmLabel}</span>
                    {chUnread > 0 && (
                      <span className="min-w-[14px] h-[14px] flex items-center justify-center text-[8px] font-semibold text-white bg-red-500 rounded-full px-0.5 leading-none">{chUnread}</span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Resize handle */}
      {onResizeStart && (
        <div
          className="w-1.5 cursor-col-resize touch-none shrink-0 group relative z-10 flex items-stretch justify-center"
          onPointerDown={onResizeStart}
        >
          {/* W28：与右栏分割线同一表达（常显实线 border-default → hover 更亮 → 拖动 brand），
              原来这里是 1px 虚线且默认透明，暗色下基本看不见。 */}
          <div className="w-px h-full bg-border-default group-hover:bg-fg-tertiary group-active:bg-brand-500 transition-colors" />
        </div>
      )}

      {/* ── Context Menu: Team ── */}
      {teamMenu && (() => {
        const teamAgents = agentsByTeam.byTeam.get(teamMenu.teamId) ?? [];
        const hasOffline = teamAgents.some(a => a.status === 'offline');
        const hasActive = teamAgents.some(a => a.status !== 'offline');
        return (
          <div
            className="fixed bg-surface-elevated border border-border-default rounded-lg shadow-xl py-1 z-50 w-44 max-w-[calc(100vw-1rem)] max-h-[calc(100dvh-1rem)] overflow-y-auto"
            style={{ left: teamMenu.x, top: teamMenu.y }}
            onClick={e => e.stopPropagation()}
          >
            <button onClick={() => {
              const t = teamMap.get(teamMenu.teamId);
              if (t) { setEditingTeam(teamMenu.teamId); setEditTeamName(t.name); }
              setTeamMenu(null);
            }} className="w-full text-left px-3 py-2 text-xs hover:bg-surface-overlay text-fg-secondary flex items-center gap-2">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" /><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" /></svg>
              {t('contextMenu.renameTeam')}
            </button>
            {hasOffline && (
              <button onClick={() => { handleBatchAction(teamMenu.teamId, 'start'); setTeamMenu(null); }}
                className="w-full text-left px-3 py-2 text-xs hover:bg-surface-overlay text-green-600 flex items-center gap-2">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3" /></svg>
                {t('contextMenu.startAll')}
              </button>
            )}
            {hasActive && (
              <button onClick={() => { handleBatchAction(teamMenu.teamId, 'stop'); setTeamMenu(null); }}
                className="w-full text-left px-3 py-2 text-xs hover:bg-surface-overlay text-red-500 flex items-center gap-2">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="2" /></svg>
                {t('contextMenu.stopAll')}
              </button>
            )}
            <div className="border-t border-border-default/50 my-1" />
            <button onClick={() => { setTeamMenu(null); navBus.navigate(PAGE.STORE); }}
              className="w-full text-left px-3 py-2 text-xs hover:bg-surface-overlay text-brand-500 flex items-center gap-2">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
              {t('chat.addAgent')}
            </button>
            {ungrouped.length > 0 && (
              <button onClick={() => { setTeamMenu(null); setShowAddExisting(teamMenu.teamId); }}
                className="w-full text-left px-3 py-2 text-xs hover:bg-surface-overlay text-fg-secondary flex items-center gap-2">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="8.5" cy="7" r="4" /><polyline points="17 11 19 13 23 9" /></svg>
                {t('contextMenu.addExisting')}
              </button>
            )}
            <div className="border-t border-border-default/50 my-1" />
            <button onClick={() => {
              const tm = teamMap.get(teamMenu.teamId);
              if (tm) handleDeleteTeam(teamMenu.teamId, tm.name);
              setTeamMenu(null);
            }} className="w-full text-left px-3 py-2 text-xs hover:bg-surface-overlay text-red-500 flex items-center gap-2">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></svg>
              {t('contextMenu.deleteTeam')}
            </button>
          </div>
        );
      })()}

      {/* ── Context Menu: Agent ── */}
      {agentMenu && (() => {
        const a = agents.find(ag => ag.id === agentMenu.agentId);
        if (!a) return null;
        if (!isAdmin) return null;
        const team = agentMenu.teamId ? teamMap.get(agentMenu.teamId) : undefined;
        const isManager = team?.managerId === a.id;
        const isSelf = a.id === authUser?.id;
        const orgSecretary = isOrgSecretary(a);
        return (
          <div
            className="fixed bg-surface-elevated border border-border-default rounded-lg shadow-xl py-1 z-50 w-48 max-w-[calc(100vw-1rem)] overflow-y-auto"
            style={{
              left: agentMenu.x,
              top: agentMenu.y,
              maxHeight: Math.max(160, window.innerHeight - agentMenu.y - 8),
            }}
            onClick={e => e.stopPropagation()}
          >
            {orgSecretary && (
              <>
                <div className="px-3 py-2 text-[10px] leading-snug text-fg-secondary font-medium">
                  {t('contextMenu.orgSecretaryProtected')}
                </div>
                <div className="border-t border-border-default/50 my-1" />
              </>
            )}
            <button onClick={() => { setAgentMenu(null); onViewProfile(a.id); }}
              className="w-full text-left px-3 py-2 text-xs hover:bg-surface-overlay text-brand-500 flex items-center gap-2">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg>
              {t('contextMenu.viewProfile')}
            </button>
            {a.status === 'offline' ? (
              <button onClick={() => { handleStartStop(a.id, 'offline'); setAgentMenu(null); }}
                className="w-full text-left px-3 py-2 text-xs hover:bg-surface-overlay text-green-600 flex items-center gap-2">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3" /></svg>
                {t('contextMenu.start')}
              </button>
            ) : (
              <button onClick={() => { handleStartStop(a.id, a.status ?? 'idle'); setAgentMenu(null); }}
                className="w-full text-left px-3 py-2 text-xs hover:bg-surface-overlay text-red-500 flex items-center gap-2">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="2" /></svg>
                {t('contextMenu.stop')}
              </button>
            )}
            {!orgSecretary && agentMenu.teamId && !isManager && (
              <button onClick={() => { handleSetManager(agentMenu.teamId!, a.id, 'agent'); setAgentMenu(null); }}
                className="w-full text-left px-3 py-2 text-xs hover:bg-surface-overlay text-amber-600 flex items-center gap-2">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" /></svg>
                {t('contextMenu.setAsManager')}
              </button>
            )}
            {!orgSecretary && agentMenu.teamId && (
              <button onClick={() => { handleRemoveFromTeam(agentMenu.teamId!, a.id); setAgentMenu(null); }}
                className="w-full text-left px-3 py-2 text-xs hover:bg-surface-overlay text-fg-secondary flex items-center gap-2">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 14 4 9 9 4" /><path d="M20 20v-7a4 4 0 0 0-4-4H4" /></svg>
                {t('contextMenu.removeFromTeam')}
              </button>
            )}
            {!orgSecretary && (() => {
              const moveTargets = teams.filter(tm => tm.id !== agentMenu.teamId);
              if (moveTargets.length === 0) return null;
              const q = moveToQuery.trim().toLowerCase();
              const filtered = q
                ? moveTargets.filter(tm => tm.name.toLowerCase().includes(q))
                : moveTargets;
              return (
                <>
                  <div className="border-t border-border-default/50 my-1" />
                  <button
                    type="button"
                    onClick={() => setMoveToOpen(v => !v)}
                    className="w-full text-left px-3 py-2 text-xs hover:bg-surface-overlay text-fg-secondary flex items-center gap-2"
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12h14" /><path d="M12 5l7 7-7 7" /></svg>
                    <span className="flex-1">{t('contextMenu.moveTo')}</span>
                    <svg
                      width="10"
                      height="10"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className={`shrink-0 text-fg-tertiary transition-transform ${moveToOpen ? 'rotate-180' : ''}`}
                    >
                      <polyline points="6 9 12 15 18 9" />
                    </svg>
                  </button>
                  {moveToOpen && (
                    <div className="px-2 pb-1.5" onClick={e => e.stopPropagation()}>
                      <input
                        autoFocus
                        value={moveToQuery}
                        onChange={e => setMoveToQuery(e.target.value)}
                        onKeyDown={e => e.stopPropagation()}
                        placeholder={t('contextMenu.moveToSearch')}
                        className="w-full mb-1 px-2 py-1.5 text-xs rounded-md bg-surface-overlay border border-border-default text-fg-primary placeholder:text-fg-tertiary outline-none focus:border-brand-500/50"
                      />
                      <div className="max-h-36 overflow-y-auto rounded-md">
                        {filtered.length === 0 ? (
                          <div className="px-2 py-2 text-[10px] text-fg-tertiary">{t('contextMenu.moveToEmpty')}</div>
                        ) : (
                          filtered.map(tm => (
                            <button
                              key={tm.id}
                              type="button"
                              onClick={async () => {
                                if (agentMenu.teamId) await api.teams.removeMember(agentMenu.teamId, a.id);
                                await api.teams.addMember(tm.id, a.id, 'agent');
                                onRefreshTeams(); onRefreshAgents(); refreshUngrouped();
                                setAgentMenu(null);
                              }}
                              className="w-full text-left px-2 py-1.5 text-xs hover:bg-surface-overlay text-fg-secondary rounded truncate"
                              title={tm.name}
                            >
                              {tm.name}
                            </button>
                          ))
                        )}
                      </div>
                    </div>
                  )}
                </>
              );
            })()}
            {!orgSecretary && !isSelf && (
              <>
                <div className="border-t border-border-default/50 my-1" />
                <button onClick={() => { handleRemoveFromOrg(a.id, a.name, 'agent', agentMenu.teamId); setAgentMenu(null); }}
                  className="w-full text-left px-3 py-2 text-xs hover:bg-surface-overlay text-red-500 flex items-center gap-2">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></svg>
                  {t('contextMenu.removeFromOrg')}
                </button>
              </>
            )}
          </div>
        );
      })()}

      {/* ── Context Menu: Human ── */}
      {humanMenu && (() => {
        const h = humans.find(u => u.id === humanMenu.userId);
        if (!h || !isAdmin) return null;
        return (
          <div
            className="fixed bg-surface-elevated border border-border-default rounded-lg shadow-xl py-1 z-50 w-44 max-w-[calc(100vw-1rem)] max-h-[calc(100dvh-1rem)] overflow-y-auto"
            style={{ left: humanMenu.x, top: humanMenu.y }}
            onClick={e => e.stopPropagation()}
          >
            <button onClick={() => { handleRemoveFromOrg(h.id, h.name, 'human'); setHumanMenu(null); }}
              className="w-full text-left px-3 py-2 text-xs hover:bg-surface-overlay text-red-500 flex items-center gap-2">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></svg>
              {t('contextMenu.removeFromOrg')}
            </button>
          </div>
        );
      })()}

      {/* ── Modals ── */}
      {showNewTeam && (
        <NewTeamModal
          onClose={() => setShowNewTeam(false)}
          onCreate={async (name, description) => {
            try {
              const { team: newTeam } = await api.teams.create(name, description);
              setShowNewTeam(false);
              onRefreshTeams();
              setHighlightTeamId(newTeam.id);
              setTimeout(() => {
                const el = document.querySelector(`[data-team-id="${newTeam.id}"]`);
                el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
              }, 300);
              setTimeout(() => setHighlightTeamId(null), 3000);
            } catch (e) {
              showToast(t('chat.failedToCreateTeam', { message: e instanceof Error ? e.message : String(e) }), 'error');
            }
          }}
        />
      )}

      {showAddHuman && (
        <AddHumanModal
          onClose={() => { setShowAddHuman(false); onRefreshHumans?.(); }}
          onAdd={async (name, role, email) => {
            const { inviteToken } = await api.users.create(name, role, undefined, email);
            onRefreshHumans?.();
            return { inviteToken };
          }}
        />
      )}

      {showAddExisting !== null && (
        <AddExistingModal
          teamId={showAddExisting}
          ungrouped={ungrouped}
          onClose={() => setShowAddExisting(null)}
          onAdd={async (memberId, memberType) => {
            await api.teams.addMember(showAddExisting, memberId, memberType);
            setShowAddExisting(null);
            onRefreshTeams();
            refreshUngrouped();
          }}
        />
      )}

      {showOpenClaw && (
        <OpenClawImportModal
          onClose={() => setShowOpenClaw(false)}
          onConnected={() => {
            setShowOpenClaw(false);
            onRefreshAgents();
            onRefreshTeams();
          }}
        />
      )}

      {/* ── Context Menu: Custom Group Chat ── */}
      {gcMenu && (() => {
        const gc = groupChats.find(g => g.id === gcMenu.gcId);
        if (!gc) return null;
        return (
          <div
            className="fixed bg-surface-elevated border border-border-default rounded-lg shadow-xl py-1 z-50 w-44 max-w-[calc(100vw-1rem)] max-h-[calc(100dvh-1rem)] overflow-y-auto"
            style={{ left: gcMenu.x, top: gcMenu.y }}
            onClick={e => e.stopPropagation()}
          >
            {gc.type === 'custom' && (
              <button onClick={() => {
                setGcMenu(null);
                if (onManageGroupMembers) onManageGroupMembers(gc.channelKey);
                else onSelectChannel(gc.channelKey);
              }} className="w-full text-left px-3 py-2 text-xs hover:bg-surface-overlay text-fg-secondary flex items-center gap-2">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></svg>
                {t('contextMenu.manageMembers')}
              </button>
            )}
            <button onClick={async () => {
              setGcMenu(null);
              askConfirm(t('modals.deleteGroupChat.title'), t('modals.deleteGroupChat.message', { name: gc.name }), async () => {
                await api.groupChats.delete(gc.id);
                onRefreshGroupChats();
              }, t('modals.deleteGroupChat.confirm'));
            }} className="w-full text-left px-3 py-2 text-xs hover:bg-surface-overlay text-red-500 flex items-center gap-2">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></svg>
              {t('modals.deleteGroupChat.menuLabel')}
            </button>
          </div>
        );
      })()}

      {/* ── Create Group Chat Modal ── */}
      {showCreateGroupChat && (
        <CreateGroupChatModal
          agents={agents}
          humans={humans}
          authUser={authUser}
          onClose={() => setShowCreateGroupChat(false)}
          onCreate={async (name, memberIds, memberTypes, memberNames) => {
            await api.groupChats.create({
              name,
              memberIds,
              memberTypes,
              memberNames,
              creatorId: authUser?.id,
              creatorName: authUser?.name,
            });
            setShowCreateGroupChat(false);
            onRefreshGroupChats();
          }}
        />
      )}

      {showMethodChoice && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setShowMethodChoice(null)}>
          <div className="bg-surface-elevated rounded-xl border border-border-default shadow-2xl w-[340px] max-w-[90vw] overflow-hidden" onClick={e => e.stopPropagation()}>
            <div className="px-5 py-4 border-b border-border-default">
              <h3 className="text-sm font-semibold">
                {showMethodChoice === 'agent' ? t('chat.addAgent') : t('chat.newTeam')}
              </h3>
              <p className="text-[11px] text-fg-tertiary mt-0.5">
                {t('chat.methodChoiceSubtitle')}
              </p>
            </div>
            <div className="p-3 space-y-2">
              <button
                onClick={() => {
                  const kind = showMethodChoice;
                  setShowMethodChoice(null);
                  const secretary = agents.find(a => a.role === 'secretary') ?? agents.find(a => a.name?.toLowerCase().includes('secretary'));
                  if (secretary) {
                    onSelectAgent(secretary.id);
                    navBus.navigate(PAGE.TEAM, {
                      agentId: secretary.id,
                      prefillMessage: kind === 'agent' ? t('chat.addAgentPrefill') : t('chat.newTeamPrefill'),
                    });
                  } else {
                    if (kind === 'agent') navBus.navigate(PAGE.STORE);
                    else setShowNewTeam(true);
                  }
                }}
                className="w-full flex items-center gap-3 px-4 py-3 rounded-lg border border-brand-500/30 bg-brand-500/5 hover:bg-brand-500/10 transition-colors text-left"
              >
                <div className="w-8 h-8 rounded-full bg-brand-500/15 flex items-center justify-center shrink-0">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" className="text-brand-500" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" /><path d="M20 3v4" /><path d="M22 5h-4" /></svg>
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-xs font-medium text-brand-500">{t('chat.methodSecretary')}</div>
                  <div className="text-[10px] text-fg-tertiary mt-0.5">{t('chat.methodSecretaryDesc')}</div>
                </div>
                <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-brand-500/10 text-brand-500 font-medium shrink-0">{t('chat.recommended')}</span>
              </button>
              <button
                onClick={() => {
                  const kind = showMethodChoice;
                  setShowMethodChoice(null);
                  if (kind === 'agent') navBus.navigate(PAGE.STORE);
                  else setShowNewTeam(true);
                }}
                className="w-full flex items-center gap-3 px-4 py-3 rounded-lg border border-border-default hover:bg-surface-overlay transition-colors text-left"
              >
                <div className="w-8 h-8 rounded-full bg-surface-overlay flex items-center justify-center shrink-0">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" className="text-fg-secondary" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7z" /><circle cx="12" cy="12" r="3" /></svg>
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-xs font-medium text-fg-secondary">{t('chat.methodManual')}</div>
                  <div className="text-[10px] text-fg-tertiary mt-0.5">
                    {showMethodChoice === 'agent' ? t('chat.methodManualAgentDesc') : t('chat.methodManualTeamDesc')}
                  </div>
                </div>
              </button>
            </div>
            <div className="px-5 py-3 border-t border-border-default flex justify-end">
              <button onClick={() => setShowMethodChoice(null)} className="px-3 py-1.5 text-xs text-fg-secondary hover:text-fg-primary rounded-lg hover:bg-surface-overlay transition-colors">{t('common:cancel')}</button>
            </div>
          </div>
        </div>
      )}

      {pendingConfirm && (
        <ConfirmModal
          title={pendingConfirm.title}
          message={pendingConfirm.message}
          confirmLabel={pendingConfirm.confirmLabel}
          checkboxes={pendingConfirm.checkboxes}
          onConfirm={(checked) => { pendingConfirm.onConfirm(checked); setPendingConfirm(null); }}
          onCancel={() => setPendingConfirm(null)}
        />
      )}

      {toast && (
        <div className={`fixed bottom-6 left-1/2 -translate-x-1/2 z-50 px-4 py-2.5 rounded-lg shadow-xl text-sm font-medium ${
          toast.type === 'error'
            ? 'bg-red-500/10 text-red-500 border border-red-500/30'
            : 'bg-surface-elevated/95 text-fg-primary border border-border-default/50'
        }`}>
          {toast.message}
        </div>
      )}
    </>
  );
});

