import { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo, useSyncExternalStore, type MouseEvent as ReactMouseEvent, type FocusEvent as ReactFocusEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { namesMemoKey, parseNamesMemoKey } from '../lib/stableNames.ts';
import { setDocScrollBlocked } from '../lib/mobileDocScroll.ts';
import { L1_PANEL } from '../lib/l1Panel.ts';
import { applyComposerAutosize } from '../lib/composerAutosize.ts';
import { usePeriodicRefresh } from '../hooks/usePeriodicRefresh.ts';
import { setMobileNavDepth } from '../lib/mobileNavDepth.ts';
import { startVisibilityInterval } from '../lib/visibilityPoll.ts';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  api, wsClient, invalidateApiCache,
  type AgentInfo, type AgentActivityInfo, type HumanUserInfo, type ExternalAgentInfo,
  type ChatMessageInfo, type ChatSessionInfo, type ChannelMessageInfo, type ChannelMsgMetadata,
  type TaskInfo, type TeamInfo, type AuthUser, type ApprovalInfo, type UserInputAnswer,
  type NotificationInfo, type SearchResult,
} from '../api.ts';
import { MarkdownMessage, ImagePreviewModal } from '../components/MarkdownMessage.tsx';
import { LinkifiedText } from '../components/LinkifiedText.tsx';
import { AgentWaitBadge } from '../components/AgentWaitBadge.tsx';
import { SessionCacheBadgeHost } from '../components/SessionCacheBadgeHost.tsx';
import { SessionUsageFooter } from '../components/SessionUsageFooter.tsx';
import { ErrorBoundary } from '../components/ErrorBoundary.tsx';
import { UserInputModal } from '../components/UserInputModal.tsx';
import { ToolApprovalModal } from '../components/ToolApprovalModal.tsx';
import { NotifyUserModal } from '../components/NotifyUserModal.tsx';
import { notifTitle, notifBody } from '../lib/notifyText.ts';
import { ActivityIndicator, type ActivityStep } from '../components/ActivityIndicator.tsx';
import { planSendToLanding, shouldConsumeSendToNow } from '../lib/sendToLanding.ts';
import { switchAgent, setSession, type ConversationTarget } from '../lib/teamConversation.ts';
import { initialConversationAgent, readLastTeamAgent, writeLastTeamAgent } from '../lib/teamLastAgent.ts';

/**
 * 稳定的空数组常量。
 *
 * memo 默认浅比较，`[] !== []` —— 在 JSX 里写字面量会让「空活动列表」的每条
 * 消息行 memo 恒为失效，于是任何父组件重渲染（包括每敲一个字）都要全量重解析
 * markdown。用同一个冻结常量，memo 才真的生效。
 */
const EMPTY_ACTIVITIES: ActivityStep[] = [];
import { ListLoading, PageLoading, Spinner, EmptyState } from '../components/AsyncState.tsx';
import {
  ToolCallRow, ExecEntryRow, ThinkingDots,
  filterCompletedStarts, attachSubagentLogsToEntries,
  type ExecEntry, type ExecutionStreamEntryUI,
} from '../components/ExecutionTimeline.tsx';
import { isVirtualScrollAdjustSuppressed } from '../components/execution-utils.ts';
import { isEditableTarget } from '../lib/keyboard-shortcuts.ts';
import { ChatChipPill } from '../components/ChatChipPill.tsx';
import { ChatChipText } from '../components/ChatChipText.tsx';
import { ScrollToBottomAffordance } from '../components/ScrollToBottomAffordance.tsx';
import { TurnRail, TURN_RAIL_MAX_HEIGHT } from '../components/TurnRail.tsx';
import { parseNavChips, normalizeChip, isChipKind, type ChatChip } from '../lib/chatChips.ts';
import { removeMentionTrigger } from '../lib/chatMention.ts';
import {
  appendChips, insertChip, reconcileEdit, removeChip,
  type DraftChip,
} from '../lib/chatChipDraft.ts';
import {
  AT_BOTTOM_EPSILON,
  GESTURE_WINDOW_MS,
  SETTLE_MAX_FRAMES,
  SMOOTH_JUMP_MS,
  canFollow,
  decideScrollFollow,
  distanceFromBottom,
  gestureTakesOver,
  isAtBottom,
  isScrollbarPointer,
  isScrollable,
  keyDirection,
  shouldShowScrollAffordance,
  touchDirection,
  wheelDirection,
  type GestureDirection,
} from '../lib/chatScrollFollow.ts';
import {
  anchorStability,
  captureChatScrollAnchor,
  chatScrollMemory,
  bottomIntentYields,
  INTENT_RETRY_MS,
  gotoAnchor,
  intentYieldsToUser,
  mayChangeViewportOwner,
  planIntentPass,
  readRenderedRowOffsets,
  resolveRowAnchor,
  scrollMemoryKey,
  isRestoreIntentStale,
  shouldAcceptRestoreIntent,
  type ScrollAnchor,
  type ScrollIntentPriority,
} from '../lib/chatScrollRestore.ts';
import { chatDraftMemory } from '../lib/chatDraftMemory.ts';
import { onAgentModelChanged } from '../lib/agentModelSignals.ts';
import { shouldPaintStreamingBubble } from '../lib/streamLiveness.ts';
import { buildChatTurns, turnIndexForMessage, type ChatTurn } from '../lib/chatTurns.ts';
import {
  sessionStreamState,
  useAgentSessionStreaming,
  useSessionStreamRevision,
  useSessionStreaming,
} from '../lib/sessionStreamState.ts';
import {
  ensureSessionStreamStateFeed,
  reconcileOpenSessions,
} from '../lib/sessionStreamStateFeed.ts';
import { navigationOwnsSessionChoice, type NavigationFocus } from '../lib/navigationFocus.ts';
// W10(MB-2)：虚拟键盘几何兜底（visualViewport 存在时才生效，桌面 no-op）。
import { attachKeyboardInsetGuard } from '../lib/keyboardInset.ts';
import type { WindowBounds } from '../lib/ConversationBufferManager.ts';
import { navBus } from '../navBus.ts';
import { PAGE, resolvePageId, hashPath, parseTeamHash, buildTeamChatHash } from '../routes.ts';
import { renderMentionText } from '../components/CommentInput.tsx';
import { ChatTeamSidebar } from '../components/ChatTeamSidebar.tsx';
import { RightPanel } from '../components/RightPanel.tsx';
import { AgentBrowserLane } from '../components/AgentBrowserLane.tsx';
import { AgentBrowserInvites } from '../components/AgentBrowserInvites.tsx';
import { GroupMemberPanel, type PanelCandidate } from './teamPanels.tsx';
import { SessionHistoryPanel } from '../components/SessionHistoryPanel.tsx';
import { sessionTabTitle, sessionTabTooltip } from '../lib/sessionTitles.ts';
import { planSessionDeletion } from '../lib/sessionDelete.ts';
import { foldChannelThreads, type ThreadMeta } from '../lib/channelThreads.ts';
import { dispatchSearchOpen, type SearchCategory } from '../components/SearchModal.tsx';
import type { ChatSearchableMessage } from '../lib/chatSearch.ts';
import { collectJumpWindow, trimJumpWindow } from '../lib/jumpWindow.ts';
import { scrollDebug } from '../lib/scrollDebug.ts';
import { selectToolApprovals } from '../lib/toolApproval.ts';
import { parseApprovalRequested, approvalRequestedUpdaters, shouldPollForApprovalRequests, isUserInputApproval } from '../lib/approvalRequested.ts';
import {
  selectAgentReviewNotifications, resolveReviewLanding, notifySessionId,
} from '../lib/notifyReview.ts';
import { useLayout, useKeyboardPane } from '../contexts/LayoutContext.tsx';
import {
  CHAT_MIN_W,
  panelMinWidthFor,
  rightPanelMaxWidth,
} from '../lib/rightPanelLayout.ts';
import { AgentProfile, LEGACY_TAB_SECTION, type ProfileTab, type OverviewSectionId } from './AgentProfile.tsx';
import { teamChannelKey } from '../lib/mobileTeamNav.ts';
import { resolveConvUrlSync } from '../lib/teamUrlSync.ts';
import { agentStatusPresentation, resolveAgentStatus } from '../lib/agentOverview.ts';
import { TeamProfile, type TeamTab } from './TeamProfile.tsx';
import {
  type MainTab, AGENT_TABS, TEAM_TAB_SET, tabLabel, tabIcon, isProfileTab,
} from './tabDefs.ts';
import { useResizablePanel } from '../hooks/useResizablePanel.ts';
import { CHAT_COLUMN } from '../lib/chatColumn.ts';
import { useIsMobile } from '../hooks/useIsMobile.ts';
import { useUnreadCounts, useAgentUnread } from '../hooks/useUnreadCounts.ts';
import { usePageActive } from '../hooks/usePageActive.ts';
import { useConversationBuffers, makeConvKey, parseConvKey, isSessionScopedConvKey, NEW_CHAT_PLACEHOLDER_ID } from '../hooks/useConversationBuffers.ts';
import { useChatStream, type ChatStreamVolatileState } from '../hooks/useChatStream.ts';
import { useStableCallback } from '../hooks/useStableCallback.ts';
// (chatStore 的客户端 agent-busy 近似已整体删除 —— 见 lib/sessionStreamState.ts)
import { Avatar, AvatarUpload } from '../components/Avatar.tsx';
import { Icon, type IconName } from '../components/Icon.tsx';
import { ChatModelMenu, applyChatModelSelection, applyChatReasoningEffortSelection, type ChatModelSelection } from '../components/ChatModelMenu.tsx';
// 实体图标唯一权威：EntityCard 导出的 ENTITY_TYPE_ICON。
// 本文件曾自己又写一份（requirement: '📋' / task: '✅'），与统一后的 🎯/☑️ 墨守不一致 ——
// 同一个概念两地不同图，就是「一个事实多个写者」的图形版。
import { ENTITY_TYPE_ICON } from '../components/EntityCard.tsx';
import {
  type MsgSegment, type ChatMsg, type ChatMode,
  dbMsgToChat, channelMsgToChat, stripNotifyContext, insertChatMsgByCreatedAt,
  stopRunningTools,
  shouldRenderChatMsg,
  formatSmartTime, getDateKey, formatDateLabel, throttle,
  resolveTeamChatShortcut, cycleSessionTabId,
  composerMaxHeightPx, composerLayout,
  resumeRecoveryTarget,
} from './ChatHelpers.ts';
import { timeAgo, formatExactTime } from '../lib/timeAgo.ts';
import { isXtermTarget, formatShortcutKeys } from '../lib/keyboard-shortcuts.ts';
import {
  NotificationBadge, ChatAgentLink, AvatarPopover, MessageActions, RememberModal,
  AgentMessageBody, segmentsToStreamEntries, friendlyAgentError, isMarkusCreditError, dispatchCreditNotification,
} from './ChatComponents.tsx';
export type { MsgSegment };

// sessionTabTitle / sessionTabTooltip 移到 lib/sessionTitles.ts（#597）：
// 历史面板抽成 SessionHistoryPanel 组件后与 tab 栏共用同一份实现。

// ─── Main Component ───────────────────────────────────────────────────────────

// ── Hash-based store: the URL is the single source of truth for mobile nav ────
const _hashSubs = new Set<() => void>();
function _getHash() { return window.location.hash; }
function _subHash(cb: () => void) { _hashSubs.add(cb); return () => { _hashSubs.delete(cb); }; }
if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', () => _hashSubs.forEach(fn => fn()));
}

export interface TeamPreviewData {
  agents?: AgentInfo[];
  humans?: HumanUserInfo[];
  teams?: TeamInfo[];
  groupChats?: Array<{ id: string; name: string; type: string; channelKey: string; memberCount?: number; teamId?: string; creatorId?: string; creatorName?: string; members?: Array<{ id: string; name: string; type: 'human' | 'agent' }> }>;
  channelMessages?: ChannelMessageInfo[];
  chatMode?: 'channel' | 'direct' | 'dm';
  activeChannel?: string;
  streamLastMessage?: boolean;
}

// Persist the active session per agent so a page refresh restores the same
// session the user was on (instead of always snapping back to the main session).
// Module level (not inside the component): `selectAgent` needs it, and a stable
// identity keeps it out of every dependency array.
const getStoredActiveSession = (agentId: string): string | null => {
  try { return localStorage.getItem(`markus_active_session_${agentId}`); } catch { return null; }
};
const setStoredActiveSession = (agentId: string, sessionId: string | null) => {
  if (!agentId) return;
  try {
    if (sessionId && sessionId !== NEW_CHAT_PLACEHOLDER_ID) {
      localStorage.setItem(`markus_active_session_${agentId}`, sessionId);
    } else {
      localStorage.removeItem(`markus_active_session_${agentId}`);
    }
  } catch { /* ignore */ }
};

export function TeamPage({ initialAgentId, authUser, previewMode, previewData }: { initialAgentId?: string; authUser?: AuthUser; previewMode?: boolean; previewData?: TeamPreviewData } = {}) {
  const { t, i18n } = useTranslation(['team', 'common']);
  const dateLabels = useMemo(() => ({ today: t('page.dateToday'), yesterday: t('page.dateYesterday') }), [t]);
  const isActive = usePageActive(PAGE.TEAM);
  const [agents, setAgents] = useState<AgentInfo[]>(previewData?.agents ?? []);
  const [humans, setHumans] = useState<HumanUserInfo[]>(previewData?.humans ?? []);
  const [initialLoading, setInitialLoading] = useState(previewData ? false : true);
  const isMobile = useIsMobile();
  const isMac = typeof navigator !== 'undefined' && navigator.platform.toUpperCase().includes('MAC');

  // Mobile: URL hash is the single source of truth for 3-layer navigation
  // L1 (roster): #team — sidebar list
  // L2 (team detail): #team/t/<teamId> — team agent list + channel
  // L3 (chat): #team/d/<convKey> — agent/channel chat. W6 (LN-27): the
  // conversation id is IN the URL, and routes.ts parseTeamHash is the ONE
  // parser (it replaces the inline startsWith/regex matches that lived here).
  const hash = useSyncExternalStore(_subHash, _getHash);
  const teamRoute = parseTeamHash(hash);
  const mobileLayer: 'roster' | 'team' | 'chat' = !isMobile ? 'roster'
    : teamRoute.layer === 'team' ? 'team'
    : teamRoute.layer === 'chat' ? 'chat'
    : 'roster';
  const mobileTeamId = isMobile && teamRoute.layer === 'team' ? teamRoute.teamId ?? null : null;

  // Only the chat layer needs a fixed-height inner scroller (its list is
  // virtualized). L1 roster / L2 team flow into the document, so the mobile
  // browser toolbar can auto-hide there too. App scopes this flag to Team.
  useEffect(() => {
    setDocScrollBlocked(isMobile && mobileLayer === 'chat');
    return () => setDocScrollBlocked(false);
  }, [isMobile, mobileLayer]);

  // Team L2 (team detail) / L3 (chat) are sub-pages: the bottom nav belongs to
  // the L1 roster only, so a detail view gets the whole screen.
  useEffect(() => {
    setMobileNavDepth(PAGE.TEAM, isMobile && mobileLayer !== 'roster' ? 1 : 0);
    return () => setMobileNavDepth(PAGE.TEAM, 0);
  }, [isMobile, mobileLayer]);

  // W6: entering the chat layer is an INTENT, not a direct hash write — the
  // single URL-sync seam below turns it into `#team/d/<convKey>` (ONE history
  // entry) once the target conversation is committed. A counter (not a boolean)
  // so re-entering the SAME conversation still triggers the seam.
  const [mobileChatIntent, setMobileChatIntent] = useState(0);

  const enterMobileDetail = useCallback(() => {
    // Back from L3 is no longer derived from the conversation's team (that rule
    // died with the L2 page, W32/W34) — it is always L1. See mobileChatBackHash.
    setMobileChatIntent(c => c + 1);
  }, []);

  // W32：进 L2 团队页的入口函数已随该页面一并删除（Owner 2026-12-07）。

  // Profile tab: still uses pushState for back navigation
  useEffect(() => {
    if (!isMobile) return;
    const onPop = () => {
      if (isProfileTab(mainTabRef.current)) setMainTab('chat');
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [isMobile]);

  // Tab system: Chat vs Agent Profile
  const [mainTab, setMainTab] = useState<MainTab>('chat');
  const mainTabRef = useRef<MainTab>('chat');
  mainTabRef.current = mainTab;

  // Resizable chat left sidebar
  const chatSidebar = useResizablePanel(L1_PANEL);

  // W1: L1+L2 collapse has ONE owner — LayoutContext (rails two-layer:
  // userIntent × spacePressure), consumed as `layoutLeftCollapsed` below.
  // The old local `sidebarsCollapsed` mirror let the panel-transition effect
  // and Cmd+B fight over two copies of the same boolean (LN-4/LN-12).

  // Unified layout coordination (Cmd+B collapse, Cmd+L right panel, host registration)
  const layout = useLayout();
  const keyboardPaneCtx = useKeyboardPane();
  const layoutLeftCollapsed = layout?.leftCollapsed ?? false;
  const rightPanelPayload = layout?.rightPanel ?? null;
  const rightPanelTabs = layout?.rightPanelTabs ?? [];
  const activeRightPanelTabId = layout?.activeRightPanelTabId ?? null;
  const rightPanelFullscreen = layout?.rightPanelFullscreen ?? false;
  // Wide right reserve keeps chat comfortably narrow on ultrawide screens, but
  // shrinks once the right panel is open (the panel already fills that space).
  // Owner 2026-12-21：右栏收起时消息气泡贴右边框——reserve 从所有断点生效，
  // 不再只在 2xl 出现（1440p 以下的屏幕上此前等于没有）。
  const chatRightReserve = rightPanelPayload ? '2xl:pr-8' : 'pr-10 lg:pr-24 2xl:pr-[280px]';
  const setHostAvailable = layout?.setHostAvailable;
  // Header × collapses the panel (keeps tabs); tab × closes one tab.
  const collapseRightPanel = layout?.collapseRightPanelOnly ?? layout?.toggleRightPanel;
  const openRightPanel = layout?.openRightPanel;

  /**
   * 跳转到聊天页时把 L1 展开，并把「当前会话」那一行露出来。
   *
   * 补的是两个缺口：
   *   1) 侧栏被 Cmd+B 收起后，任何导航落地都不会展开它 —— 用户被送到一个会话，
   *      却看不到它在名单里的位置。
   *   2) L1 只恢复「上次停在哪」（滚动记忆），而导航落地要的是「目标在哪」；
   *      两者常常不是同一个位置，于是目标行落在视口外，等于没跳。
   *
   * 用显式 seq 信号而不是监听 selection 变化：只有**导航落地**才抢滚动与展开，
   * 用户自己点行 / 滚列表时一律不干预（否则会和手势打架）。
   */
  const [l1RevealSeq, setL1RevealSeq] = useState(0);
  const revealL1Active = useCallback(() => {
    if (isMobile) return; // 移动端 L1 是独立层（roster layer），语义不同
    if (layoutLeftCollapsed) layout?.setLeftCollapsed(false);
    setL1RevealSeq(n => n + 1);
  }, [isMobile, layoutLeftCollapsed, layout]);
  // handleNav / 冷挂载 effect 的闭包可能来自旧 render，读 ref 保证用当前版本。
  const revealL1ActiveRef = useRef(revealL1Active);
  revealL1ActiveRef.current = revealL1Active;

  // Right-side resource panel (preview / selection-to-agent).
  // The rendered width is derived reactively from the space actually available in
  // the team container (see effectiveRightPanelWidth further below), so the panel
  // never gets pushed off-screen / truncated — even when the user manually
  // re-expands the L1/L2 sidebars while the panel is open. `panelWidthPref` is
  // 'auto' for the 40/60 split (chat/panel), or a user-chosen pixel width after
  // dragging.
  const RESIZE_HANDLE_W = 6;
  // Live width of the team container (already excludes the global L0 rail).
  const [containerWidth, setContainerWidth] = useState<number>(
    typeof window !== 'undefined' ? window.innerWidth : 1440,
  );
  const [panelWidthPref, setPanelWidthPref] = useState<number | 'auto'>('auto');

  const keyboardPane = keyboardPaneCtx?.keyboardPane ?? 'content';
  const prevKeyboardPaneRef = useRef(keyboardPane);

  // Only auto-expand sidebars when *entering* L1/L2 (e.g. L from L0) — never fight Cmd+B.
  useEffect(() => {
    if (previewMode || isMobile || !isActive) return;
    const prev = prevKeyboardPaneRef.current;
    prevKeyboardPaneRef.current = keyboardPane;
    const entered = keyboardPane === 'l1' && prev !== keyboardPane;
    if (!entered) return;
    if (layoutLeftCollapsed) layout?.setLeftCollapsed(false);
  }, [keyboardPane, previewMode, isMobile, isActive, layoutLeftCollapsed, layout]);

  // Content → L1 via H. Further left moves are handled inside the L1 roster.
  useEffect(() => {
    if (previewMode || isMobile || !isActive) return;
    const onKey = (e: KeyboardEvent) => {
      const pane = keyboardPaneCtx?.keyboardPane ?? 'content';
      if (pane === 'l0' || pane === 'l1') return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.target instanceof HTMLElement) {
        const tag = e.target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable) return;
        if (e.target.closest('.xterm')) return;
      }
      const bare = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      if (bare !== 'h' && bare !== 'ArrowLeft') return;
      e.preventDefault();
      if (layoutLeftCollapsed) layout?.setLeftCollapsed(false);
      keyboardPaneCtx?.setKeyboardPane('l1');
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [previewMode, isMobile, isActive, layout, layoutLeftCollapsed]);

  // Register this page as a right-panel host while it is the active desktop page.
  useEffect(() => {
    if (!setHostAvailable) return;
    setHostAvailable(isActive && !isMobile);
    return () => setHostAvailable(false);
  }, [isActive, isMobile, setHostAvailable]);

  // Agent tools open_right_panel / collapse_right_panel (Team Chat only).
  useEffect(() => {
    if (previewMode || isMobile || !isActive) return;
    const unsub = wsClient.on('ui:right_panel', (event) => {
      const p = event.payload as {
        agentId?: string;
        action?: 'open' | 'collapse';
        panel?: {
          kind?: 'url' | 'file' | 'deliverable' | 'terminal';
          url?: string;
          path?: string;
          title?: string;
          deliverableId?: string;
          terminalId?: string;
          cwd?: string;
        };
      };
      if (p.action === 'collapse') {
        collapseRightPanel?.();
        return;
      }
      if (p.action !== 'open' || !p.panel || !openRightPanel) return;
      const panel = p.panel;
      if (panel.kind === 'url' && panel.url) {
        const browserId = `eb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
        openRightPanel({
          kind: 'url',
          url: panel.url,
          title: panel.title || panel.url,
          browserId,
        });
        return;
      }
      if (panel.kind === 'file' && panel.path) {
        openRightPanel({ kind: 'file', path: panel.path, title: panel.title });
        return;
      }
      if (panel.kind === 'terminal') {
        const terminalId = panel.terminalId
          || `term_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
        openRightPanel({
          kind: 'terminal',
          terminalId,
          title: panel.title || 'Terminal',
          cwd: panel.cwd,
        });
        return;
      }
      if (panel.kind === 'deliverable' && panel.deliverableId) {
        void api.deliverables.get(panel.deliverableId).then(res => {
          if (res.deliverable) {
            openRightPanel({ kind: 'deliverable', deliverable: res.deliverable });
          }
        }).catch(() => { /* ignore missing deliverable */ });
      }
    });
    return unsub;
  }, [previewMode, isMobile, isActive, collapseRightPanel, openRightPanel]);

  // Add a right-panel selection into the chat as pending context, then focus input.
  //
  // Insertion happens at the caret: the chip is a RANGE inside the composer text,
  // so "add to conversation" while the cursor sits mid-sentence puts it where the
  // user is actually writing instead of dumping it at the end.
  const addChatContext = useCallback((chip: ChatChip, at?: number) => {
    const current = draftRef.current;
    const caret = at ?? textareaRef.current?.selectionStart ?? current.text.length;
    const res = insertChip({ text: current.text, chips: current.chips }, chip, caret);
    setInput(res.draft.text);
    setChatContext(res.draft.chips);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(res.caret, res.caret);
    });
  }, []);

  // Parse the JSON array of context chips carried over navigation (e.g. from the
  // Deliverables page), turning each into a chip inside the composer text — same
  // behaviour as right-panel "Add to conversation".
  const applyNavChatChips = useCallback((raw: string | null | undefined) => {
    if (!raw) return;
    let seq = 0;
    const chips = parseNavChips(raw, () => `ctx_${Date.now()}_${++seq}`, t('chatChip.defaultLabel'));
    if (chips.length === 0) return;
    const current = draftRef.current;
    const res = appendChips({ text: current.text, chips: current.chips }, chips);
    setInput(res.draft.text);
    setChatContext(res.draft.chips);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) { el.focus(); el.setSelectionRange(res.caret, res.caret); }
    });
  }, [t]);

  /**
   * 「发送到对话」的落地握手。
   *
   * 为什么不用 setTimeout：agent 切换与 session 加载都是异步的，固定 300ms 只是在赌
   * 它们谁先完成 —— 赌赢了能跳，赌输了就「点了确认没反应」，且没有任何断言会红。
   * 这里改成两个显式意图位：等到 `selectedAgent` 真的切到目标 agent（effect 依赖）后，
   * 才按 id 取会话、切过去，**最后**再落 chip。
   *
   * chip 必须在切换之后落：切换会话会重载草稿，先落的 chip 会被覆盖（验收里
   * 「点确认后输入框没有 chip」就是这个顺序问题）。
   */
  const pendingSendToRef = useRef<{ agentId: string; sessionId: string; chips: string | null } | null>(null);
  /**
   * 消费 pending 发送意图的执行器。存成 ref 是因为它依赖后面才定义的
   * switchSession / applyNavChatChips，而 handleNav 在它们之前就要能调用。
   */
  const consumePendingSendToRef = useRef<null | (() => Promise<void>)>(null);
  /** 落地序号：后来的意图顶掉前面的，避免旧回调把 chip / 会话写错地方。 */
  const sendToSeqRef = useRef(0);

  // L2 team panel 已移除（Owner 2026-12-07）：团队成员在 L1 内联展开，点击 L1
  // 团队行会同时展开/收起成员并切到该团队的群聊，不再需要第二列侧栏。
  const teamContainerRef = useRef<HTMLDivElement>(null);

  // Live width of the team container drives the chat / right-panel split.
  useEffect(() => {
    if (isMobile) return;
    const el = teamContainerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      if (!entry) return;
      // Whole pixels only: the flex row reports fractional widths, so a drag or
      // a scrollbar flip would otherwise re-render the whole page per frame for
      // a sub-pixel change (React bails on an identical value — the rounding is
      // what makes it identical).
      const w = Math.round(entry.contentRect.width);
      setContainerWidth(prev => (prev === w ? prev : w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [isMobile]);

  // Space consumed by the L1 sidebar that shares the flex row with the chat
  // column + right panel. A collapsed L1 is fully hidden (0px); the buffer
  // covers the sidebar's own resize-handle child (~6px).
  const leftRailWidth = layoutLeftCollapsed ? 0 : chatSidebar.width + RESIZE_HANDLE_W;
  // Width shared by the chat column and the right panel (everything except the
  // left rails). A small buffer keeps us on the safe side of rounding so the
  // flex row never overflows.
  const spaceForChatPanel = Math.max(0, containerWidth - leftRailWidth - RESIZE_HANDLE_W - 8);
  // Split rule (Owner spec): of the space the L1/L2 rails leave, the chat gets
  // 40% and the right panel 60%. `maxPanelWidth` is the hard cap that keeps the
  // chat's floor intact — the invariant that prevents any overflow — and it is
  // also what the drag handle clamps to. See lib/rightPanelLayout.ts.
  const maxRightPanelWidth = rightPanelMaxWidth(spaceForChatPanel);
  // Auto mode: the flex row itself owns the 40/60 ratio (chat `flex-[4_1_0%]`
  // vs. panel `grow-[6]`), so the rendered width cannot disagree with the
  // intent. It used to be arithmetic on measured widths (containerWidth from a
  // ResizeObserver, rail widths from state) — those inputs were provably wrong
  // in the real app (Owner 2026-11-27: 558px rendered while the formula believed
  // 670), and a wrong input silently becomes a wrong split. A pixel width pinned
  // by dragging is still clamped by the cap above.
  const autoSplit = panelWidthPref === 'auto';
  const effectiveRightPanelWidth = autoSplit
    ? maxRightPanelWidth
    : Math.max(0, Math.min(panelWidthPref, maxRightPanelWidth));

  // W1: the rails' collapse/restore on panel open/close is owned by LayoutContext
  // now (two-layer state + transition-edge emission). What stays HERE is the
  // page-local concern: opening the panel re-centers a user-pinned pixel width
  // back to the auto 40/60 split (Owner 2026-11-27).
  const rightPanelWasOpen = useRef(false);
  useEffect(() => {
    const open = (layout?.rightPanel ?? null) !== null;
    const wasOpen = rightPanelWasOpen.current;
    rightPanelWasOpen.current = open;
    if (open && !wasOpen) setPanelWidthPref('auto');
  }, [layout?.rightPanel]);

  // Custom resize handle for the right panel: seeds the drag from the currently
  // rendered width (so there's no jump), then pins a user-chosen pixel width.
  const effectiveRightPanelWidthRef = useRef(effectiveRightPanelWidth);
  effectiveRightPanelWidthRef.current = effectiveRightPanelWidth;
  const maxRightPanelWidthRef = useRef(maxRightPanelWidth);
  maxRightPanelWidthRef.current = maxRightPanelWidth;
  // W23：恢复「按住分割线拖动、松开定稿」的交互（Owner 2026-12-07）。
  // 用 Pointer Events + setPointerCapture：拖到窗外、拖过快都不丢事件；
  // 拖动期间用 rAF 限流写入宽度（每帧最多一次），不在每个 pointermove 都整页重渲染。
  const onRightPanelResizeStart = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    const handle = e.currentTarget as HTMLElement;
    const panelEl = handle.nextElementSibling as HTMLElement | null;
    const startX = e.clientX;
    // Seed from the width actually on screen: in auto mode the panel width is
    // owned by CSS, so the stored pref is not a pixel width at all.
    const startW = panelEl?.getBoundingClientRect().width ?? effectiveRightPanelWidthRef.current;
    const max = maxRightPanelWidthRef.current;
    const min = panelMinWidthFor(max); // LN-19: the SAME formula as the panel's CSS min-width
    let latest = startW;
    let frame = 0;
    try { handle.setPointerCapture(e.pointerId); } catch { /* 旧内核不支持：document 监听仍生效 */ }
    const flush = () => {
      frame = 0;
      setPanelWidthPref(latest);
    };
    const onMove = (ev: PointerEvent) => {
      latest = Math.max(min, Math.min(max, startW + (startX - ev.clientX))); // drag left → wider
      if (!frame) frame = requestAnimationFrame(flush);
    };
    const onUp = () => {
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      setPanelWidthPref(latest); // 松开即定稿
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }, []);

  // Avatar popover in chat messages
  const [avatarPopover, setAvatarPopover] = useState<{ agentId: string; top: number; left: number } | null>(null);
  // 顶部 Agent 头像可点：展开头像设置浮层（复用 AvatarUpload，type='agent'）。
  const [agentAvatarEditing, setAgentAvatarEditing] = useState(false);
  const agentAvatarRef = useRef<HTMLDivElement>(null);

  // 浮层点击外部 / Esc 关闭。锚点容器同时包住触发按钮与浮层，
  // 故点击按钮本身不算「外部」，不会出现「关了又立刻开」的抖动。
  useEffect(() => {
    if (!agentAvatarEditing) return;
    const onDown = (e: MouseEvent) => {
      if (agentAvatarRef.current && !agentAvatarRef.current.contains(e.target as Node)) {
        setAgentAvatarEditing(false);
      }
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setAgentAvatarEditing(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [agentAvatarEditing]);

  const [profileDefaultTab, setProfileDefaultTab] = useState<ProfileTab | undefined>();
  // 深链指向的分组（见 LEGACY_TAB_SECTION）：概览页会预先展开它。
  const [profileSection, setProfileSection] = useState<OverviewSectionId | undefined>();
  const [profileHighlightMailboxId, setProfileHighlightMailboxId] = useState<string | undefined>();

  // Inline editing for header name/description
  const [editingHeaderName, setEditingHeaderName] = useState(false);
  const [headerNameDraft, setHeaderNameDraft] = useState('');
  const [editingHeaderDesc, setEditingHeaderDesc] = useState(false);
  const [headerDescDraft, setHeaderDescDraft] = useState('');
  const headerNameRef = useRef<HTMLInputElement>(null);
  const headerDescRef = useRef<HTMLInputElement>(null);

  const switchToProfile = useCallback((defaultTab?: ProfileTab, highlightMailboxId?: string) => {
    // 旧的深链（如 Work 页的 profileTab:'mind'）归一化：tab 只剩聊天/概览/产出，
    // 所以落到「概览」并预先展开对应分组——否则 tab 栅会没有任何高亮。
    const section = defaultTab ? LEGACY_TAB_SECTION[defaultTab] : undefined;
    const normalizedTab = section ? 'overview' : defaultTab;
    setProfileSection(section);
    setProfileDefaultTab(normalizedTab);
    setProfileHighlightMailboxId(highlightMailboxId);
    if (isMobile) {
      setMainTab('profile');
      history.pushState({ mobileProfile: true }, '', window.location.hash);
    } else {
      setMainTab(normalizedTab ?? 'overview');
    }
  }, [isMobile]);

  // Mobile: the detail ("profile") view is opt-in from the overflow menu, never
  // a swipe destination — a horizontal swipe on a phone already means
  // swipe-back, and having both made one gesture do two things.
  const mainTabsList = isMobile
    ? [{ id: 'chat' as const }]
    : [{ id: 'chat' as const }, { id: 'profile' as const }];
  const handleMainTabSwipe = useCallback((tab: MainTab) => {
    if (tab === 'profile') switchToProfile();
    else { if (isProfileTab(mainTabRef.current)) history.back(); else setMainTab('chat'); }
  }, [switchToProfile]);

  const handleViewProfile = useCallback((agentId: string, opts?: { tab?: ProfileTab; highlightMailboxId?: string }) => {
    setChatMode('direct');
    selectAgent(agentId);
    if (isMobile) enterMobileDetail();
    switchToProfile(opts?.tab, opts?.highlightMailboxId);
    setAvatarPopover(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMobile, enterMobileDetail, switchToProfile]);

  // Identity MUST be stable: this callback is handed to memoised
  // MarkdownMessage / AgentMessageBody subtrees, and `agents` is a fresh array
  // after every refreshAgents() (30 s visibility poll + WS 3 s throttle).
  // Depending on `agents` broke that memo comparison on every refresh and
  // re-parsed every visible message's markdown — Windows rc.7 profile
  // (2026-01-02): 4 visible blocks ≈ 2.4 s (react-markdown inclusive 2415 ms,
  // runSync 1932 ms). Same disease as the agentNames array right below
  // (lib/stableNames.ts): a prop's identity must not follow the data's.
  const handleMentionClick = useStableCallback((name: string, event: ReactMouseEvent) => {
    const agent = agents.find(a => a.name.toLowerCase() === name.toLowerCase());
    if (agent) {
      const rect = (event.target as HTMLElement).getBoundingClientRect();
      setAvatarPopover({ agentId: agent.id, top: rect.bottom, left: rect.left });
    }
  });

  // Memoise on the NAMES, not on the `agents` array identity: every refresh
  // (mount + the WS-driven 3 s throttle) replaces that array, so the old memo
  // handed a NEW array to every MarkdownMessage (React.memo, shallow props) —
  // re-parsing and re-highlighting every visible message (~370 ms per switch;
  // Windows rc.5 CPU profile 2026-12-31: vendor-markdown 1.1 s / 3 switches).
  // See lib/stableNames.ts.
  const agentNamesKey = namesMemoKey(agents.map(a => a.name));
  const agentNames = useMemo(() => parseNamesMemoKey(agentNamesKey), [agentNamesKey]);

  // Mode & target
  // W6: the URL is the single source of truth for WHICH conversation is
  // selected — cold-mount initializers read it FIRST (deep link / refresh /
  // browser Back land on the right conversation). The old
  // `markus_chat_mode/agent/channel` localStorage mirrors are gone: after W6
  // the address bar always carries the conversation (lib/teamUrlSync.ts).
  const urlConvInit = useMemo(() => {
    if (previewMode) return null;
    const conv = parseTeamHash(window.location.hash).convKey;
    return conv ? parseConvKey(conv) : null;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Owner 2026-12-19：「上次关闭前最后显示的 agent」。URL 里没有会话（启动落地
  // `#team` / 桌面端重新打开）时把聊天区放回那个 agent，而不是直接掉进 Secretary
  // 的兜底选择。这里只记 agent；它上次的 session tab 仍由 `markus_active_session_<agent>` 恢复。
  const lastAgentInit = useMemo(
    () => (previewMode ? null : readLastTeamAgent(authUser?.id)),
    [], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const [chatMode, setChatMode] = useState<ChatMode>(
    () => previewData?.chatMode ?? urlConvInit?.mode ?? 'direct'
  );
  // ── 单一事实源：当前看的是哪个 agent 的哪个会话 ───────────────────────
  // 曾经是两个独立 useState（selectedAgent / activeSessionId）。两块内存各自
  // 可写 ⇒「新 agent + 旧会话」是一个**可被构造出来**的状态：界面看起来完全
  // 正常，下一条消息却带着别人的 sessionId 发出去。现在它是一个对象，唯一的
  // agent 变更入口 selectAgent 必须同时决定会话（判据见 lib/teamConversation），
  // 坏状态在类型层面就写不出来。
  const [conversation, setConversation] = useState<ConversationTarget>(() => ({
    agentId: initialConversationAgent({ urlConv: urlConvInit, initialAgentId, storedAgent: lastAgentInit }),
    sessionId: null,
  }));
  const selectedAgent = conversation.agentId;
  const activeSessionId = conversation.sessionId;

  /** 原子切 agent：会话与 agent 在同一次更新里落定，绝不继承上一个 agent 的。 */
  const selectAgent = useCallback((agentId: string, explicitSessionId?: string | null) => {
    setConversation(prev => switchAgent({
      prev, agentId, explicitSessionId, storedSession: getStoredActiveSession(agentId),
    }));
  }, []);

  /**
   * 原子改会话：**动不了 agentId**，所以不可能把会话挂到别的 agent 名下。
   * 保留函数式更新形式——useChatStream 用它做「仅在视图仍属于本次流时才落定」。
   */
  const setActiveSessionId = useCallback(
    (next: string | null | ((prev: string | null) => string | null)) => {
      setConversation(prev => setSession(
        prev,
        typeof next === 'function' ? next(prev.sessionId) : next,
      ));
    }, []);
  const [activeChannel, setActiveChannel] = useState(
    () => previewData?.activeChannel ?? (urlConvInit?.channel || '#general')
  );
  const [activeDmUserId, setActiveDmUserId] = useState<string>(() => urlConvInit?.dmUserId ?? '');

  // ── Deduplication: track server message IDs we already inserted via HTTP ─────
  const MAX_RECENT_MSG_IDS = 500;
  const recentMsgIds = useRef<Set<string>>(new Set());
  const addRecentMsgId = (id: string) => {
    recentMsgIds.current.add(id);
    if (recentMsgIds.current.size > MAX_RECENT_MSG_IDS) {
      // Evict oldest 20% to avoid thrashing one-at-a-time
      const evictCount = Math.floor(MAX_RECENT_MSG_IDS * 0.2);
      const iter = recentMsgIds.current.values();
      for (let i = 0; i < evictCount; i++) {
        const v = iter.next().value;
        if (v) recentMsgIds.current.delete(v);
      }
    }
  };

  // ── Per-conversation buffers (managed by ConversationBufferManager) ──────────
  const bufferInitialMsgs = useMemo(() => {
    if (previewData?.channelMessages) {
      const ch = previewData.activeChannel ?? 'custom:general';
      return previewData.channelMessages.filter(m => m.channel === ch).map(m => channelMsgToChat(m));
    }
    return undefined;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const {
    manager: bufMgr,
    messages,
    sending, setSending,
    activities, setActivities,
    activeSessionBuffer, actBuffers, sessionTabsBuffer, readConvMsgs, readSessionMsgs, writeConvMsgs,
    resetDisplay, setDisplayFromBuffer,
    setActiveSession,
    currentConvKeyRef,
    updateConvMsgs, updateConvMsgsRaf, appendConvActivity,
    beginLoad, beginStream, endStream, resetConv, abortStream,
    loadAndDisplay,
    incrementSending, decrementSending, resetSending, isSendingFor,
    setStreamSession, clearStreamSession, getStreamSession,
    saveSessionToCache, restoreSessionFromCache,
  } = useConversationBuffers(bufferInitialMsgs);

  const [input, setInput] = useState('');
  const [chatReplyTo, setChatReplyTo] = useState<{ id: string; sender: string; text: string } | null>(null);
  // Selections sent from the right-side resource panel, prepended to the next message.
  // Chips live INSIDE the composer text as explicit ranges (lib/chatChipDraft.ts):
  // position is a fact about the draft, not something derived from a separate
  // array or re-parsed out of the text on send.
  const [chatContext, setChatContext] = useState<DraftChip[]>([]);

  // 右侧栏当前 tab 的「自动上下文」（Owner 2026-12-14 口径）：从 layout 派生，不往 chatContext
  // 里存一份——切 tab / 关面板后消息自然跟着变，不残留旧路径。用户可对当前这份点「不附带」。
  // P3：右栏不再是消息上下文的来源（原来「右栏当前 tab 自动进下一条消息」已删除）。
  // 上下文只来自用户显式动作（右栏/查看窗里的「加入对话」、选中文本），
  // 以普通 chip 进入当前视图的草稿，因此天然按对话隔离、可删除。
  // Mirror of the composer draft for callbacks declared BEFORE the input state
  // (right-panel / navigation writers). Assigned during render, same pattern as
  // `activeScrollKeyRef` — a ref, not a second source of truth.
  const draftRef = useRef<{ text: string; chips: DraftChip[] }>({ text: '', chips: [] });
  // Keep the mirror in sync (the writers above are declared before `input`).
  // Assigning a ref during render is the established pattern in this file
  // (`activeScrollKeyRef.current = activeScrollKey`).
  draftRef.current = { text: input, chips: chatContext };
  const [streamingVisual, setStreamingVisual] = useState(!!previewData?.streamLastMessage);
  const streamingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const STREAMING_MIN_DISPLAY_MS = 400;
  useEffect(() => {
    if (sending) {
      if (streamingTimerRef.current) { clearTimeout(streamingTimerRef.current); streamingTimerRef.current = null; }
      setStreamingVisual(true);
    } else if (streamingVisual) {
      streamingTimerRef.current = setTimeout(() => { setStreamingVisual(false); streamingTimerRef.current = null; }, STREAMING_MIN_DISPLAY_MS);
    }
    return () => { if (streamingTimerRef.current) clearTimeout(streamingTimerRef.current); };
  }, [sending]); // eslint-disable-line react-hooks/exhaustive-deps

  // 「这个 agent / 这个会话此刻在不在输出」的唯一权威 = lib/sessionStreamState.ts
  // （服务端 WS 推送 + 分钟级批量轮询喂入）。组件顶部 `useSessionStreamRevision()` 负责
  // 重渲染。
  //
  // 这里曾有的 chatStore agent-busy 近似（客户端自维护的“谁在流”集合）已整体删除：
  // 它是个**副本**，寿命与权威不同步，正是「顶部假亮工作中」「侧栏与顶部不一致」的来源。

  // Preview mode: typewriter streaming effect for the last agent message
  const previewStreamRef = useRef<{ fullText: string; timers: ReturnType<typeof setTimeout>[] }>({ fullText: '', timers: [] });
  useEffect(() => {
    if (!previewMode || !previewData?.streamLastMessage) return;
    if (messages.length === 0) return;
    const lastMsg = messages[messages.length - 1];
    if (!lastMsg || lastMsg.sender !== 'agent') return;

    const fullText = lastMsg.text;
    previewStreamRef.current.fullText = fullText;
    const timers = previewStreamRef.current.timers;

    function startTypewriter() {
      let charIdx = 0;
      // 打字机进度写进 buffer（唯一事实源），不再只改 React state ——
      // 否则 buffer 里是全文、屏幕上是半截，一次重渲染/切会话就跳回。
      const twKey = () => currentConvKeyRef.current;
      updateConvMsgs(twKey(), prev => prev.map((m, i) => i === prev.length - 1 ? { ...m, text: '' } : m), { view: true });
      setStreamingVisual(true);
      const interval = setInterval(() => {
        charIdx += 1 + Math.floor(Math.random() * 2);
        if (charIdx >= fullText.length) {
          clearInterval(interval);
          updateConvMsgs(twKey(), prev => prev.map((m, i) => i === prev.length - 1 ? { ...m, text: fullText } : m), { view: true });
          const t = setTimeout(() => setStreamingVisual(false), 800);
          timers.push(t);
          const restart = setTimeout(startTypewriter, 6000);
          timers.push(restart);
        } else {
          updateConvMsgs(twKey(), prev => prev.map((m, i) => i === prev.length - 1 ? { ...m, text: fullText.slice(0, charIdx) } : m), { view: true });
        }
      }, 30);
      timers.push(interval as any);
    }

    const delay = setTimeout(startTypewriter, 1500);
    timers.push(delay);

    return () => { timers.forEach(t => clearTimeout(t)); previewStreamRef.current.timers = []; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps


  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // A page that arrives quickly must not flash an indicator. The old overlay was
  // a full-width gradient band painted at the top of the transcript, so every
  // near-top scroll that triggered a (usually instant) fetch made the page blink.
  const [loadingMoreVisible, setLoadingMoreVisible] = useState(false);
  useEffect(() => {
    if (!loadingMore) { setLoadingMoreVisible(false); return; }
    const id = setTimeout(() => setLoadingMoreVisible(true), 250);
    return () => clearTimeout(id);
  }, [loadingMore]);
  // Initialise to `true`: the first paint must not claim "this conversation is empty"
  // before the first load settles. Every resolution path clears it (buffer hit,
  // DB load, no-sessions, error) — see the conv-switch effect below.
  const [loadingChat, setLoadingChat] = useState(true);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  // Monotonic switch counter: only the LATEST switchSession may clear loadingChat.
  // Rapid tab switching otherwise lets an older request's finally{} kill the
  // spinner of the session that is actually being viewed now.
  const sessionSwitchSeqRef = useRef(0);
  // Image attachments
  const [pendingImages, setPendingImages] = useState<Array<{ id: string; dataUrl: string; name: string }>>([]);
  /** In-app lightbox for chat image attachments (avoid window.open on data: URLs). */
  const [imagePreviewSrc, setImagePreviewSrc] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // W10(MB-2)：虚拟键盘几何兜底——聚焦期间监听 visualViewport resize，把 composer
  // 滚回可视区（旧 iOS Safari dvh 不随键盘收缩时不被盖住）；blur/unmount detach。
  const kbInsetCleanupRef = useRef<(() => void) | null>(null);
  const handleComposerFocus = (e: ReactFocusEvent<HTMLTextAreaElement>) => {
    kbInsetCleanupRef.current?.();
    kbInsetCleanupRef.current = attachKeyboardInsetGuard(e.currentTarget);
  };
  const handleComposerBlur = () => {
    kbInsetCleanupRef.current?.();
    kbInsetCleanupRef.current = null;
  };
  useEffect(() => () => { kbInsetCleanupRef.current?.(); }, []);
  /**
   * The composer's model label.
   *   - non-null → the agent's OWN bound model (per-agent default)
   *   - null     → the agent follows global routing, and ChatModelMenu falls
   *                back to the global default itself.
   * Deliberately NOT session-scoped: every session of the same agent therefore
   * shows the same model, so switching tabs can never surface a foreign or
   * stale model name.
   */
  const [agentBoundModel, setAgentBoundModel] = useState<ChatModelSelection | null>(null);
  /** The agent's own reasoning-effort override (llmConfig.reasoningEffort), if any. */
  const [agentReasoningEffort, setAgentReasoningEffort] = useState<string | null>(null);
  /**
   * Bumped whenever the binding may have changed under us, so the hydration
   * effect below re-reads it. Switching agents is not the only way the value
   * changes: Settings > 模型配置 writes the same field while this page stays
   * mounted, and an agent can rebind its own model with a tool.
   */
  const [modelRevision, setModelRevision] = useState(0);

  // Another surface (settings section, composer menu) announced a write.
  useEffect(() => onAgentModelChanged(id => {
    if (id === selectedAgent) setModelRevision(n => n + 1);
  }), [selectedAgent]);

  // Writes made outside the renderer cannot announce themselves, so re-read the
  // authority when the user comes back to the window.
  useEffect(() => {
    const onFocus = () => setModelRevision(n => n + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  // Hydrate the composer's model label from the backend's authoritative
  // `effectiveModel`. No per-session/per-turn state is involved, so the label
  // cannot lag behind the agent it belongs to (the old code re-read a
  // per-session override *after* an awaited history fetch, which is why the name
  // only refreshed on a second visit / full reload).
  useEffect(() => {
    if (!selectedAgent) { setAgentBoundModel(null); setAgentReasoningEffort(null); return; }
    let cancelled = false;
    api.agents.get(selectedAgent)
      .then(d => {
        if (cancelled) return;
        const em = d.effectiveModel;
        setAgentBoundModel(
          em?.provider && em?.model ? { provider: em.provider, model: em.model } : null,
        );
        setAgentReasoningEffort(d.config?.llmConfig?.reasoningEffort ?? null);
      })
      .catch(() => {
        if (!cancelled) {
          setAgentBoundModel(null);
          setAgentReasoningEffort(null);
        }
      });
    return () => { cancelled = true; };
  }, [selectedAgent, modelRevision]);

  /** Compact (1-line) composer vs taller empty-chat starter. Synced before render. */
  const compactComposerRef = useRef(false);

  const adjustTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    const compact = compactComposerRef.current;
    // 测量 + 写回只有一处实现：lib/composerAutosize —— **任何出口都以显式 px 收尾**。
    // 旧版在这里把 `height='auto'` 留在 DOM 上就提前 return（「高度没变就不写回」），
    // textarea 于是缩回 rows 初始高度 —— 正是「闪一下正确高度又缩回去」。
    applyComposerAutosize(el, { compact, maxHeight: composerMaxHeightPx(compact) });
  }, []);

  // Session management (direct mode)
  // Toast — same look as the sidebar's (#597 delete feedback: success + error).
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  const showToast = (message: string, type: 'success' | 'error' = 'success') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 3000);
  };

  // Persist closed session tabs in localStorage so they don't reappear on refresh
  const getClosedTabs = (agentId: string): Set<string> => {
    try {
      const raw = localStorage.getItem(`markus_closed_tabs_${agentId}`);
      return raw ? new Set(JSON.parse(raw) as string[]) : new Set();
    } catch { return new Set(); }
  };
  const addClosedTab = (agentId: string, sessionId: string) => {
    const closed = getClosedTabs(agentId);
    closed.add(sessionId);
    try { localStorage.setItem(`markus_closed_tabs_${agentId}`, JSON.stringify([...closed])); } catch { /* ignore */ }
  };
  const removeClosedTab = (agentId: string, sessionId: string) => {
    const closed = getClosedTabs(agentId);
    if (closed.delete(sessionId)) {
      try { localStorage.setItem(`markus_closed_tabs_${agentId}`, JSON.stringify([...closed])); } catch { /* ignore */ }
    }
  };
  const [sessions, setSessions] = useState<ChatSessionInfo[]>([]);
  const [sessionsTotal, setSessionsTotal] = useState(0);
  const [sessionsPage, setSessionsPage] = useState(1);
  const [sessionsHasMore, setSessionsHasMore] = useState(false);
  const [sessionsLoadingMore, setSessionsLoadingMore] = useState(false);

  /**
   * 只读镜像：handleNav 的闭包可能是旧 render 的，判断「是否已停在该 agent 上」
   * 必须读实时值，否则会把「已经在这个 agent」误判成「要切过去」。
   * 声明在这里（而非 hook 区顶部）是因为 selectedAgent 本身是后面才声明的 state。
   */
  const selectedAgentRef = useRef(selectedAgent);
  selectedAgentRef.current = selectedAgent;

  /**
   * 导航落地那一拍的 hash —— direction 1 必须跳过它一次。
   *
   * 真机复现的根因：从任务页点「发送到对话」时，App.navigate 会**恢复上次的
   * Team 子路由**（URL 里带旧会话），然后 handleNav 才把新会话写进 state。
   * 紧接着 direction 1（URL → state）看到 URL 里那个**旧** conv，与当前 state
   * 不等，就把旧会话应用回去 —— 于是 chip 进了输入框，聊天区却停在旧会话。
   *
   * 记下这一拍的 hash，direction 1 碰到完全相同的 hash 就跳过并清掉。
   * 只吞这一拍：真正的 Back/Forward（不同 hash）不受影响。
   */
  const ignoreUrlConvRef = useRef<string | null>(null);

  // （原来的 prevAgentForSessionRef + nextActiveSessionOnAgentChange effect 已删除：
  //  那是「两个 state 需要同步」的补偿。现在 agent 变更通过 selectAgent 原子
  //  完成，会话在同一次更新里落定，不再需要事后收敛。）
  const [showSessions, setShowSessions] = useState(false);
  // Mobile-only overflow menu in the chat header (detail / search / new / history).
  const [showMoreMenu, setShowMoreMenu] = useState(false);
  // NOTE: horizontal swipe deliberately does NOT switch session tabs. The
  // transcript is full of horizontally-pannable content (code blocks, tables,
  // images) and sits directly above the swipe-back edge, so a legitimate
  // sideways gesture kept landing on "next session". Session tabs are switched
  // only by tapping a tab or with the cycle-session shortcut.
  // Inline rename state: which session is being renamed + the draft value
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renamingDraft, setRenamingDraft] = useState('');
  // Pending request_user_input requests raised by the agent during a direct chat.
  const [userInputApprovals, setUserInputApprovals] = useState<ApprovalInfo[]>([]);
  const [activeInputModal, setActiveInputModal] = useState<ApprovalInfo | null>(null);
  const [respondingInputId, setRespondingInputId] = useState<string | null>(null);
  // Pending TOOL-execution approvals (git writes etc.). These BLOCK the agent turn,
  // so they get the same near-field banner as user-input requests — plus an auto-open
  // of the modal, because a blocking prompt the user never notices stalls the agent.
  const [toolApprovals, setToolApprovals] = useState<ApprovalInfo[]>([]);
  const [activeToolApproval, setActiveToolApproval] = useState<ApprovalInfo | null>(null);
  const [respondingApprovalId, setRespondingApprovalId] = useState<string | null>(null);
  // Approval ids we have already auto-opened once — never auto-open the same one twice.
  const autoOpenedApprovalIds = useRef<Set<string>>(new Set());
  // Unread notify_user (agent_report) cards for the active direct-chat session.
  const [sessionNotifyCards, setSessionNotifyCards] = useState<NotificationInfo[]>([]);
  // 通知审阅队列（点 L1 / 点横幅都走这一个状态）。
  //   - items 有序（优先级 → 时间），index 指向当前展示的那条
  //   - agentId：发起审阅的 Agent —— 用户中途切走就作废这个队列（见下方 reconcile effect）
  const [notifyReview, setNotifyReview] = useState<
    { items: NotificationInfo[]; index: number; agentId?: string } | null
  >(null);
  /** 当前展示的通知 —— 从队列派生，队列是唯一事实源。 */
  const activeNotifyModal = notifyReview ? (notifyReview.items[notifyReview.index] ?? null) : null;
  const [acknowledgingNotifyId, setAcknowledgingNotifyId] = useState<string | null>(null);
  // Message ids currently represented by a bottom notify card — hide the duplicate bubble.
  const [hiddenNotifyMsgIds, setHiddenNotifyMsgIds] = useState<string[]>([]);
  const [openSessionTabs, _setOpenSessionTabs] = useState<ChatSessionInfo[]>([]);
  // Wrapper that deduplicates tabs by ID (to prevent duplicate "main session"
  // entries) AND pins the main session to the first position — the main tab is
  // the stable anchor, so it must always stay visible at the head of the strip.
  const setOpenSessionTabs: typeof _setOpenSessionTabs = (action) => {
    _setOpenSessionTabs(prev => {
      const next = typeof action === 'function' ? action(prev) : action;
      const seen = new Set<string>();
      const deduped = next.filter(t => {
        if (seen.has(t.id)) return false;
        seen.add(t.id);
        return true;
      });
      // Stable partition: main first, then the rest in their original order.
      return deduped.some(t => t.isMain)
        ? [...deduped.filter(t => t.isMain), ...deduped.filter(t => !t.isMain)]
        : deduped;
    });
  };
  // Session tab strip: keep the active tab scrolled into view.
  const sessionTabBarRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!activeSessionId) return;
    const bar = sessionTabBarRef.current;
    if (!bar) return;
    const el = bar.querySelector<HTMLElement>(
      `[data-session-tab-id="${CSS.escape(activeSessionId)}"]`,
    );
    if (!el) return;
    const id = requestAnimationFrame(() => {
      el.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
    });
    return () => cancelAnimationFrame(id);
  }, [activeSessionId, openSessionTabs.length]);
  const historyBtnRef = useRef<HTMLButtonElement>(null);
  const historyPanelRef = useRef<HTMLDivElement>(null);

  // Group chats
  const [groupChats, setGroupChats] = useState<Array<{ id: string; name: string; type: string; channelKey: string; memberCount?: number; teamId?: string; creatorId?: string; creatorName?: string; ownerId?: string | null; members?: Array<{ id: string; name: string; type: 'human' | 'agent'; role?: 'owner' | 'member' }> }>>(previewData?.groupChats ?? []);
  const groupChatsRef = useRef(groupChats);
  groupChatsRef.current = groupChats;
  const pendingSelectTeamRef = useRef<string | null>(null);
  const [showMemberPanel, setShowMemberPanel] = useState(false);

  // 「跳到某条消息」进行中（Owner 2026-12-22）：跨会话搜索命中的跳转要经过
  // 切 agent → 切会话并加载 → 逐页回溯历史（collectJumpWindow）几个异步阶段，
  // 期间页面停在旧内容上、什么也不动 → 看起来像没反应。加一层遮罩 + 转圈。
  // 用一个自增序号防「上一次跳转的 finally 把这一次的遮罩关掉」。
  const jumpBusySeqRef = useRef(0);
  const [jumpBusy, setJumpBusy] = useState(false);

  // Find + full-history search 已收编进全局 SearchModal（cmd+P 弹窗）的
  // 「聊天记录」分类（Owner 2026-12-21）。Team 只负责：① 把当前会话的已加载
  // 消息与跳转回调经 'markus:search-bridge' 事件注册给 App；② 搜索按钮 / ⌘F
  // 派发 'markus:open-search' 打开弹窗。Team 是 lazy 页，App 不 prop-drill。

  // Teams
  const [teams, setTeams] = useState<TeamInfo[]>(previewData?.teams ?? []);
  /**
   * True once `/api/teams` has answered successfully at least once.
   *
   * Deliberately NOT derived from `initialLoading`: that flips to false in a
   * `.finally()`, i.e. also when the request FAILED. Treating a failed fetch as
   * "loaded" would let the mobile L2 layer conclude a perfectly valid team is
   * gone and rewrite the URL on a transient network error. Only a successful
   * (even if empty) response proves a team id is really unresolvable.
   */
  const [teamsLoaded, setTeamsLoaded] = useState(Boolean(previewData));

  // External agents (OpenClaw etc.)
  const [externalAgents, setExternalAgents] = useState<ExternalAgentInfo[]>([]);

  // Task context
  const [tasks, setTasks] = useState<TaskInfo[]>([]);
  const [linkedTaskId, setLinkedTaskId] = useState<string | null>(null);
  const [showTaskPicker, setShowTaskPicker] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState('');

  // Channel @mention
  const [mentionDropdown, setMentionDropdown] = useState(false);
  /** 下拉打开时的触发位置（`@` + 已键入前缀）。选中时按它删除，不靠失焦后的光标。 */
  const mentionTriggerRef = useRef<{ at: number; fragment: string } | null>(null);
  const [mentionFilter, setMentionFilter] = useState('');
  const [mentionSelectedIndex, setMentionSelectedIndex] = useState(0);
  // Slash commands
  const [slashDropdown, setSlashDropdown] = useState(false);
  const [slashFilter, setSlashFilter] = useState('');
  const [slashSelectedIndex, setSlashSelectedIndex] = useState(0);
  const [slashCommands, setSlashCommands] = useState<Array<{ name: string; description: string }>>([]);
  const slashCommandsLoadedRef = useRef(false);
  const loadSlashCommands = useCallback(() => {
    if (slashCommandsLoadedRef.current) return;
    slashCommandsLoadedRef.current = true;
    (async () => {
      try {
        const { skills } = await api.skills.list();
        setSlashCommands(skills.map(s => ({ name: s.name, description: s.description ?? s.name })));
      } catch { /* ignore */ }
    })();
  }, []);
  // Eager-load skills so slash commands are available immediately
  useEffect(() => { loadSlashCommands(); }, [loadSlashCommands]);
  const filteredSlashCmds = !slashFilter
    ? slashCommands
    : slashCommands.filter(c => c.name.toLowerCase().includes(slashFilter.toLowerCase()));

  type EntityMentionItem = { id: string; name: string; entityType: 'workflow' | 'project' | 'requirement' | 'task' | 'deliverable'; role?: string };
  const [entityMentionItems, setEntityMentionItems] = useState<EntityMentionItem[]>([]);
  const entityMentionLoadedRef = useRef(false);
  const loadEntityMentions = useCallback(() => {
    if (entityMentionLoadedRef.current) return;
    entityMentionLoadedRef.current = true;
    (async () => {
      const items: EntityMentionItem[] = [];
      try {
        const [projRes, reqRes, taskRes, delRes, teamsRes] = await Promise.all([
          api.projects.list().catch(() => ({ projects: [] as Array<{ id: string; name: string; status: string }> })),
          api.requirements.list({ lean: true }).catch(() => ({ requirements: [] as Array<{ id: string; title: string; priority: string }> })),
          api.tasks.list({ pageSize: 20, lean: true }).catch(() => ({ tasks: [] as Array<{ id: string; title: string; status: string }> })),
          api.deliverables.search({ limit: 100 }).catch(() => ({ results: [] as Array<{ id: string; title: string; type: string }> })),
          api.teams.list().catch(() => ({ teams: [] as TeamInfo[], ungrouped: [] })),
        ]);
        for (const p of projRes.projects) items.push({ id: p.id, name: p.name, entityType: 'project', role: p.status });
        for (const r of reqRes.requirements) items.push({ id: r.id, name: r.title, entityType: 'requirement', role: r.priority });
        for (const tk of taskRes.tasks) items.push({ id: tk.id, name: tk.title, entityType: 'task', role: tk.status });
        for (const d of delRes.results) items.push({ id: d.id, name: d.title, entityType: 'deliverable', role: d.type });
        for (const team of teamsRes.teams) {
          try {
            const wfRes = await api.workflows.list(team.id);
            for (const wf of wfRes.workflows) items.push({ id: wf.name, name: wf.displayName || wf.name, entityType: 'workflow', role: `v${wf.version}` });
          } catch { /* skip */ }
        }
      } catch { /* ignore */ }
      setEntityMentionItems(items);
    })();
  }, []);

  const activeTeamId = chatMode === 'channel'
    ? groupChats.find(gc => gc.channelKey === activeChannel)?.teamId
    : undefined;

  const messagesEnd = useRef<HTMLDivElement>(null);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const sendRef = useRef<(text?: string) => Promise<void>>(undefined);
  /**
   * SINGLE entry point for changing the active session view state. It always
   * keeps the manager's routing gate (ConversationBufferManager.activeSession)
   * in sync: a missing pin is exactly what lets a background session's stream
   * write into the shared display buffer (misordered / blank bubbles, the
   * multi-tab direct-mode bug family). Use this everywhere instead of calling
   * setActiveSessionId directly; paths that need resetConv (new chat / new
   * conversation) keep using the atomic resetConv(key, id) pair instead.
   */
  const changeActiveSession = useCallback((key: string, id: string | null) => {
    setActiveSessionId(id);
    if (!key) return;
    if (id === null) {
      bufMgr.clearActiveSession(key);
    } else {
      bufMgr.setActiveSession(key, id);
    }
  }, [setActiveSessionId, bufMgr]);
  // ── Per-view scroll memory wiring ──────────────────────────────────────────
  // See lib/chatScrollRestore.ts for the contract. `activeScrollKeyRef` is the
  // key of the view currently on screen — computed during render (not in an
  // effect) so the restore chain can never compare against a key that is one
  // commit stale during a switch.
  const activeConvKey = useMemo(
    () => makeConvKey(chatMode, selectedAgent, activeChannel, activeDmUserId),
    [chatMode, selectedAgent, activeChannel, activeDmUserId],
  );

  // ── W6: URL ↔ conversation-state single seam (LN-10/LN-27) ────────────────
  // The URL is the single source of truth for WHICH conversation is selected;
  // chatMode/selectedAgent/activeChannel/activeDmUserId remain the render-time
  // mirror the whole page consumes. Exactly two effects bridge the directions
  // and the decision table lives in lib/teamUrlSync.ts (pure, unit-tested).
  // Session tabs WITHIN a conversation stay out of the URL — conversation-level
  // Back is the W6 contract.
  const activeConvKeyRef = useRef(activeConvKey);
  activeConvKeyRef.current = activeConvKey;
  /** Set by direction 1 when it applies a URL conv to state — direction 2 then
   *  writes with replaceState so Back / catch-up never adds a duplicate entry.
   *  Consumed by EVERY direction-2 run. */
  const appliedFromUrlRef = useRef(false);

  // Direction 1 — URL → state: Back/Forward, deep links, App sub-hash restore.
  // Deps are [hash] ONLY: activeConvKey is read through the render-time mirror,
  // so a user-driven state change never re-applies the stale URL conv.
  useEffect(() => {
    if (previewMode) return;
    const route = parseTeamHash(hash);
    if (!route.pageIsTeam || route.layer !== 'chat' || !route.convKey) return;
    // 这一拍 URL 是导航落地顺带改的（里面还是旧会话）—— 跳过，交给 direction 2 重写。
    if (ignoreUrlConvRef.current !== null && ignoreUrlConvRef.current === hash) {
      ignoreUrlConvRef.current = null;
      return;
    }
    if (route.convKey === activeConvKeyRef.current) return;
    const parts = parseConvKey(route.convKey);
    appliedFromUrlRef.current = true;
    setChatMode(parts.mode);
    // Channel/dm keys carry NO agent — keep the previously selected agent (the
    // regular click paths do the same); blanking it would let the secretary
    // auto-select fallback stomp the applied conversation (real-machine probe).
    if (parts.agent) selectAgent(parts.agent);
    setActiveChannel(parts.channel || '#general');
    setActiveDmUserId(parts.dmUserId);
    setMainTab('chat');
  }, [hash, previewMode, selectAgent]);

  // Direction 2 — state → URL: the single writer. pushState is silent (no
  // native hashchange) — dispatch it manually so the hash stores (_subHash
  // above, usePageActive, App.onHash) update in the same batch. Same pattern
  // as App.navigate.
  useEffect(() => {
    if (previewMode) return;
    const route = parseTeamHash(window.location.hash);
    const urlConvKey = route.pageIsTeam && route.layer === 'chat' ? route.convKey ?? null : null;
    const intent = mobileChatIntent > 0;
    const action = resolveConvUrlSync({
      pageIsTeam: route.pageIsTeam,
      // Desktop always renders the chat area — the three-layer machine is a
      // mobile-only concept, so desktop routes as 'chat'.
      mobileLayer: isMobile ? mobileLayer : 'chat',
      urlConvKey,
      stateConvKey: activeConvKey,
      appliedFromUrl: appliedFromUrlRef.current,
      userIntent: intent,
    });
    appliedFromUrlRef.current = false;
    if (action === 'skip') return;
    if (action === 'push') history.pushState(null, '', buildTeamChatHash(activeConvKey));
    else history.replaceState(null, '', buildTeamChatHash(activeConvKey));
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    if (intent) setMobileChatIntent(0); // consume
  }, [activeConvKey, hash, mobileChatIntent, isMobile, mobileLayer, previewMode]);

  // Owner 2026-12-19：记下「最后显示的 agent」——只记 direct 视图里的 selectedAgent
  // （Owner 的要求是 agent 对应的聊天页，channel/dm 不写）。下一次启动（URL 无会话）
  // 由 initialConversationAgent 读回；写点唯一，就是在这里。
  useEffect(() => {
    if (previewMode) return;
    if (chatMode === 'direct' && selectedAgent) writeLastTeamAgent(authUser?.id, selectedAgent);
  }, [previewMode, chatMode, selectedAgent, authUser?.id]);

  // ── 本视图是否有权威在途流（“还在输出吗”的唯一判据）────────────────────────
  // 只认**确切 session id**：placeholder 是一个 id，不是通配符（否则一条「新会话」
  // 的流会把该 agent 的每个 tab 都点亮）。消息载荷上持久化的 `isStreaming` 是
  // 中途快照的副本，不能单独点亮边框（见 lib/streamLiveness.ts）。
  // 本视图「是否在输出」的**唯一权威**：服务端推送（WS `session:stream_state`）+ 分钟级
  // 批量轮询兜底喂入的 sessionStreamState。此前这里是**传输附着登记簿**
  // （`getStreamSession`）——对后台/未附着的会话天然为空，见 lib/sessionStreamState.ts。
  useSessionStreamRevision(); // 订阅：任何会话存活性变化都重渲染本组件
  const liveStreamForView = sessionStreamState.isStreaming(activeSessionId);
  // 「此刻哪一个 assistant 气泡是活的」——同样出自服务端事件（阶段 3）。
  // 一条消息自带的 `isStreaming` 只是快照（可能来自断连时持久化的中途状态），
  // 它能不能点亮只能由这个 id 裁决。
  const liveBubbleIdForView = sessionStreamState.liveBubbleId(activeSessionId);

  // ── 「幽灵清扫」已删除（2026-10-08）────────────────────────────────────────
  // 这里曾有一个 effect，挂在 `[messages]` 上（即每次 delta 都跑）：当**客户端本地**
  // 的派生副本（sending / streamingVisual / chatStore 所有权集合 / buffer phase）全都
  // 说"没流"、而气泡还挂着 isStreaming 时，认定它是"幽灵"，调 `clearGhostStreaming`
  // 就地抹掉标记、动态边框与 running 工具段（**不可逆**）。
  //
  // 它的口径是**倒置的**：判断"这轮结束了没有"用的是本地派生副本，而这些副本恰恰在
  // **传输断开**时全部变成"没流"——而服务端此时仍在生成（SSE 断开后最长 45min 才强制
  // 停，日志 "detaching (agent continues)"）。于是它把**活着的**回合当幽灵就地正法：
  // 边框消失、内容却还在涨；又因为 effect 挂在 `[messages]` 上，边框永远亮不回来。
  //
  // 根因是「传输结束被当成回合结束」，清扫只是在替那个错误推断擦屁股，还擦错了方向。
  // 该推断已收敛为单一权威判据 `lib/streamLiveness.ts#decideOnStreamEnd`（只有服务端
  // 终态或用户显式 stop 才能改写 isStreaming），清扫因此整体删除。
  // 详见 docs/records/team-chat-stream-transport-vs-turn-2026-10-08.md。
  const activeScrollKey = useMemo(
    () => scrollMemoryKey(activeConvKey, activeSessionId),
    [activeConvKey, activeSessionId],
  );
  const activeScrollKeyRef = useRef(activeScrollKey);
  activeScrollKeyRef.current = activeScrollKey;

  // ── 输入框草稿：按视图（agent / session tab）各存一份 ──────────────────────
  // 键与滚动记忆同源（`convKey::sessionId`），见 lib/chatDraftMemory.ts。
  // `inputKey` = 当前 `input` 里那段文字**属于哪个视图**；它和 `activeScrollKey`
  // 一旦分叉，就说明用户切了视图，需要「把旧视图的草稿留下、把新视图的取回来」。
  const [inputKey, setInputKey] = useState(activeScrollKey);
  // 单写者：store 始终镜像「当前视图 + 当前**完整**草稿」这一对事实。
  // 草稿 = 文字 + 待发图片 + 引用片段 + 回复目标 —— 只存文字会让后三者跟着视图乱串
  // （在 A tab 贴的图跑到 B tab），见 lib/chatDraftMemory.ts 的头部说明。
  useEffect(() => {
    chatDraftMemory.save(inputKey, { text: input, images: pendingImages, context: chatContext, replyTo: chatReplyTo });
  }, [input, inputKey, pendingImages, chatContext, chatReplyTo]);
  // 在 **render 期间**调整 state（React 官方认可的 derive-from-props 模式）：
  // 放到 effect 里就会先画出一帧「上一个 tab 的文本出现在新 tab 里」。
  if (inputKey !== activeScrollKey) {
    const outgoing = { text: input, images: pendingImages, context: chatContext, replyTo: chatReplyTo };
    if (input !== chatDraftMemory.peek(inputKey).text) {
      // 这一拍里 `input` 是被**外部写者**改的（导航预填 markus_nav_prefillMessage /
      // markus_nav_chatChips 等，它们和视图切换在同一个 commit 里生效）。那是给
      // **目标视图**准备的内容 —— 不能当作出走视图的草稿丢掉。
      // 图片/引用/回复目标不参与这个判据：它们只会由用户在本视图里产生，
      // 所以这里照常落在目标视图上，不会把 A 的图搬到 B。
      chatDraftMemory.save(activeScrollKey, outgoing);
    } else {
      // 常规切换：留下旧视图的**完整**草稿，取回目标视图的。
      chatDraftMemory.save(inputKey, outgoing);
      const restored = chatDraftMemory.get(activeScrollKey);
      setInput(restored.text);
      setPendingImages(restored.images);
      setChatContext(restored.context);
      setChatReplyTo(restored.replyTo);
    }
    setInputKey(activeScrollKey);
  }

  /**
   * Set while a view switch is waiting to be re-positioned. Held until the
   * restore is honoured (or a user gesture / another switch supersedes it), so a
   * slow DB load that outlives the retry window still lands correctly.
   *
   * `priority` 区分两个写者（见 lib/chatScrollRestore.ts#shouldAcceptRestoreIntent）：
   * 未满足的 `jump`（用户明确要看某条消息）不会被后续的 `restore`（切视图的记忆/底部）
   * 覆盖 —— 否则切会话路径排的 restore 会把跳转冲回底部。
   */
  const pendingRestoreRef = useRef<{
    key: string;
    /**
     * 这个意图所属的 **buffer id**（= 它指向的那个 session 的缓冲，`readConvMsgs` 直接可读）。
     *
     * 为什么存在意图上、而不是在判定时读环境值：`readConvMsgs(convKey)` 会经**视图指针**
     * （`view.get(convKey)`）解析到「当前激活的 session」，而那个指针是**另一个写者**
     * （`setActiveSession`）写的。第九轮在真实浏览器里复现到的失败就是它：
     * 跳转定位成功、+142ms 后却因为「行不在缓冲里」而被终局释放，视口停在错误位置。
     * 意图自己记住它拥有哪个缓冲，判定就只问**那个缓冲**，且从**权威边界**读「还能翻吗」。
     */
    bufferId: string;
    anchor: ScrollAnchor;
    at: number;
    priority: ScrollIntentPriority;
    /**
     * 上一趟是否已量到「锚点就位」（|修正| ≤ 1px）。`null` = 还没量过。
     *
     * 存它的唯一目的：区分「恰好这一刻看起来对」与「**稳定**对」——
     * 跨会话跳转时行高是估算值，第一帧的正确位置马上会被 ResizeObserver 推翻
     * （目标行上方的行变高 → `translateY` 把它推走而 `scrollTop` 不变）。
     * 见 lib/chatScrollRestore.ts#anchorStability。
     */
    prevSettled: boolean | null;
  } | null>(null);

  /**
   * 刚插入一页更早的历史（`loadMore`）时挂起的一次**布局补偿**。
   *
   * 为什么它不是「滚动意图」：向上翻页把历史插到当前内容**上方**，视口要做的只是
   * 「跟着平移**恰好**新增的那段高度」—— 这是有闭式解的布局补偿，不是导航。
   * 表达成意图（「跳到某一行」）就必须先猜那一行在哪（目标行在视口外、量不到 →
   * 用虚拟表的**估算**偏移一次性硬跳），于是出现单帧几万像素的突变 + 重试链收敛。
   *
   * 现在记的只有「翻页前的滚动内容高度」，插入后在**绘制前**补上差值即可（见
   * 下方 message 布局 effect 的 prepend 分支）。`key` 保证它只服务所属的那个视图。
   */
  const pendingPrependRef = useRef<{ key: string; scrollHeight: number } | null>(null);

  /**
   * 「跳到某条消息」的导航意图（搜索命中 / 通知深链）。目标可能在不同 Agent / session
   * tab，需要分阶段满足前提后才跳。**在滚动意图旁边声明** —— 它就是「这个视图接下来
   * 该停在哪」的意图，和 pendingRestoreRef 属于同一族。
   */
  const pendingFocusRef = useRef<NavigationFocus | null>(null);
  /**
   * 预填文本 + 「落地要等会话切完」的排队区。
   *
   * 【为什么需要它】会话切换会**重载该会话自己的草稿**（渲染期 derive 那段），
   * 所以「跳转 + 预填」如果同时要求切会话（`preferMain` / `sessionId`），
   * 立刻 `setInput` 会在切完之后被旧草稿盖掉 —— 用户看到的是一个空输入框。
   * 这里把文本挂起，等 `pendingFocusRef` 的握手真的切完会话再落（单一写者）。
   */
  const pendingPrefillRef = useRef<string | null>(null);

  /** 正在执行的 focus 导航（防止 effect 重入、重复切会话）。 */
  const focusNavRef = useRef<typeof pendingFocusRef.current>(null);

  /** Bumped to cancel an in-flight restore chain. */
  const restoreGenRef = useRef(0);
  const restoreTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const scrollCaptureTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const visibleMessagesRef = useRef<ChatMsg[]>([]);
  /** Stable ref to loadMore for use in IntersectionObserver callback */
  const loadMoreRef = useRef<() => Promise<number>>(undefined);
  /** In-flight earlier-page request, so the scroll-up pagination never fires a duplicate. */
  const loadMoreInflightRef = useRef<Promise<number> | null>(null);
  /**
   * 「这个视图还能往前翻吗 / 从哪儿翻」—— 权威值住在 `ConversationBufferManager`
   * （`windowBounds: bufferId → {hasMore, oldestCursor}`，与消息内容**同一个 key**）。
   * 这里只保留两件事：唯一写入口 `writeWindowBounds`、以及它的渲染投影 `hasMore` state。
   *
   * 为什么权威值必须搬到 per-buffer 的存储里（第六轮报障的根因）：旧实现把它放在两个
   * **全局** ref（`hasMoreRef` / `oldestMsgId`）里，于是**任何**会话的加载都会覆盖当前视图的
   * 边界 —— 换 Agent 的 effect 会为「上次那个会话」发一次背景 soft-refresh，它与导航自己的
   * 加载并发，谁最后完成谁写边界；导航要跳的那条消息还没加载进来，而 `locateMessage` 的
   * 翻页闸门读到的是**别人的** `hasMore=false` / `oldestCursor=null` → 一次都不翻 →
   * 判定「目标加载失败」→ 回到底部。这就是「跨会话搜索第一次正常、多试几次之后跳错 /
   * 直接显示该会话最新消息」：第一次进入该 Agent 时它的缓冲是空的，走的分支不并发加载。
   *
   * 铁律：读窗口边界的地方全是**异步控制流**（`locateMessage` 的翻页推进、`loadMore` 的
   * 前置判断），它们只能读权威存储（`bufMgr.getWindowBounds`），**不得**读 React 派生值
   * （第五轮的教训：`hasMoreRef.current = hasMore` 在 render 里赋值，异步续体必然读到过期值）。
   */
  const activeBufferId = useCallback(
    () => bufMgr.getActiveSession(currentConvKeyRef.current) ?? currentConvKeyRef.current,
    [bufMgr],
  );

  /**
   * 写「某个 buffer 的窗口边界」。**唯一写入口** —— 谁加载了这个 buffer，谁写它的边界
   * （`loadMore` / `loadSessionMessages` / `loadChannelMessages` 三处全部走这里）。
   */
  const writeWindowBounds = useCallback((bufferId: string, bounds: WindowBounds) => {
    if (!bufferId) return;
    bufMgr.setWindowBounds(bufferId, bounds);
    // `hasMore` state 只是**渲染投影**（给「加载更早」的 UI 入口用），不是判定依据；
    // 只有"被显示的那个 buffer"的边界才需要投影出来。
    if (bufferId === activeBufferId()) setHasMore(bounds.hasMore);
  }, [bufMgr, activeBufferId]);

  /**
   * 切视图后把新视图的边界投影到 state。每个 buffer 自带边界，所以**切视图不需要"重置"**
   * 任何东西 —— 旧实现里那几处 `setWindowHasMore(false); oldestMsgId.current = null;`
   * 正是"把别人的事实重置掉"的补丁，全部删除。
   */
  useEffect(() => {
    setHasMore(bufMgr.getWindowBounds(activeBufferId()).hasMore);
  }, [bufMgr, activeBufferId, chatMode, selectedAgent, activeChannel, activeDmUserId, activeSessionId]);
  // Close history panel on click outside
  useEffect(() => {
    if (!showSessions) return;
    const handler = (e: MouseEvent) => {
      if (
        historyPanelRef.current && !historyPanelRef.current.contains(e.target as Node) &&
        historyBtnRef.current && !historyBtnRef.current.contains(e.target as Node)
      ) {
        setShowSessions(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showSessions]);

  // ── Conv-buffer helpers ───────────────────────────────────────────────────────
  const makeDmChannel = (myId: string, otherId: string) => {
    // Self-notes use a single-user channel; two-user DMs use sorted IDs for symmetry
    if (!otherId || myId === otherId) return `notes:${myId}`;
    const [a, b] = [myId, otherId].sort();
    return `dm:${a}:${b}`;
  };

  // ── Persistence ─────────────────────────────────────────────────────────────
  // W6: the conversation-selection persistence trio (markus_chat_mode/agent/
  // channel) is GONE — the URL is the single source of truth and the address
  // bar survives reload; a second localStorage mirror could only drift.

  // Keep the composer model reflecting the selected agent. When we switch agents,
  // fetch that agent's per-agent default model so the input shows it right away
  // (falls back to global when the agent has no bound model).
  useEffect(() => {
    let cancelled = false;
    if (previewMode || !selectedAgent || chatMode !== 'direct') {
      setAgentBoundModel(null);
      return;
    }
    api.agents.get(selectedAgent)
      .then(d => {
        if (cancelled) return;
        const lc = d.config?.llmConfig;
        setAgentBoundModel(
          lc?.modelMode === 'custom' && lc.primary && lc.defaultModel
            ? { provider: lc.primary, model: lc.defaultModel }
            : null,
        );
      })
      .catch(() => { if (!cancelled) setAgentBoundModel(null); });
    return () => { cancelled = true; };
  }, [selectedAgent, chatMode, previewMode]);

  // ── Chat unread counts (unified single-source read cursor system) ────────────
  const { counts: chatUnreadCounts, sessionAgentMap, markRead: markChatRead, markReadMany: markChatReadMany, setActiveKey, clearActiveKeys } = useUnreadCounts({ enabled: !previewMode });
  const unreadByChannel = useMemo(() => {
    const result: Record<string, number> = {};
    for (const [key, count] of Object.entries(chatUnreadCounts)) {
      if (key.startsWith('channel:')) {
        result[key.slice('channel:'.length)] = count;
      }
    }
    return result;
  }, [chatUnreadCounts]);

  // Derive per-agent unread from session-level read cursors (unified source).
  const unreadByAgentFromCursors = useAgentUnread(sessionAgentMap, chatUnreadCounts);

  // ── Per-agent unread counts (derived from unified read cursor system) ────────
  // Broadcast total unread for BottomNav badge
  useEffect(() => {
    let total = 0;
    for (const v of unreadByAgentFromCursors.values()) total += v;
    for (const v of Object.values(unreadByChannel)) total += v;
    window.dispatchEvent(new CustomEvent('markus:team-unread-changed', { detail: { count: total } }));
  }, [unreadByAgentFromCursors, unreadByChannel]);

  const unreadByAgent = unreadByAgentFromCursors;
  const markAgentNotificationsRead = useCallback(async (agentId: string) => {
    // One batched write, not a loop of single POSTs. This loop is over every
    // session the agent owns (247 on a real account) and it runs again whenever
    // `sessionAgentMap` refreshes, which is what produced the 495-POST burst:
    // 247 keys x 2 runs. Measured on the wire, not inferred.
    const keys: string[] = [];
    for (const [sid, aid] of Object.entries(sessionAgentMap)) {
      if (aid === agentId) keys.push(`session:${sid}`);
    }
    await markChatReadMany(keys);
  }, [sessionAgentMap, markChatReadMany]);

  // Mark-read + suppress unread increments for the active conversation (merged to avoid race)
  useEffect(() => {
    if (previewMode) return;
    const isVisible = (!isMobile || mobileLayer === 'chat') && mainTab === 'chat';
    if (!isVisible) return;

    // Mark read
    if (chatMode === 'direct' && selectedAgent) {
      markAgentNotificationsRead(selectedAgent);
    }
    if (chatMode === 'channel' && activeChannel) {
      markChatRead(`channel:${activeChannel}`);
    } else if (chatMode === 'direct' && activeSessionId) {
      markChatRead(`session:${activeSessionId}`);
    } else if (chatMode === 'dm' && activeDmUserId) {
      const dmChannel = `dm:${[authUser?.id, activeDmUserId].sort().join(':')}`;
      markChatRead(`channel:${dmChannel}`);
    }

    // Suppress WS increments for all keys belonging to this conversation
    const keys: string[] = [];
    if (chatMode === 'direct' && activeSessionId) {
      keys.push(`session:${activeSessionId}`);
      for (const [sid, aid] of Object.entries(sessionAgentMap)) {
        if (aid === selectedAgent) keys.push(`session:${sid}`);
      }
    } else if (chatMode === 'channel' && activeChannel) {
      keys.push(`channel:${activeChannel}`);
    } else if (chatMode === 'dm' && activeDmUserId && authUser?.id) {
      keys.push(`channel:dm:${[authUser.id, activeDmUserId].sort().join(':')}`);
    }
    for (const k of keys) setActiveKey(k);
    // One batched leave, not one request per key: `keys` holds every session of
    // the selected agent (~250), and a per-key clear forced a cursor advance for
    // each — that was the 495-POST burst on entering Team.
    return () => { clearActiveKeys(keys); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewMode, chatMode, activeChannel, activeSessionId, activeDmUserId, selectedAgent, mobileLayer, mainTab, sessionAgentMap]);

  // ── Data loading ─────────────────────────────────────────────────────────────
  const refreshAgents = useCallback(() => api.agents.list().then(d => setAgents(d.agents)).catch(() => {}), []);

  /**
   * 头像上传成功后立即把新 URL 写进本地 agents，不等全量 GET /api/agents。
   *
   * 那个接口要为每个 Agent 派生运行时信息（buildAgentRuntimeInfo + task / gateway
   * 查询），80+ 个 Agent 就是好几秒；头像若等它回来才换，用户得盯着旧头像发呆。
   * 乐观写入后，顶部头像与 L1 / L2 名册同帧更新（三者都从这份 agents 派生，
   * 且 L1 / L2 不自行拉列表）；全量刷新照旧在后台跑，用于对齐其它字段。
   */
  const patchAgentAvatar = useCallback((agentId: string | undefined, avatarUrl: string) => {
    if (!agentId) return;
    setAgents(prev => prev.map(a => (a.id === agentId ? { ...a, avatarUrl } : a)));
  }, []);
  const refreshTeams = useCallback(() => api.teams.list().then(d => {
    setTeams(d.teams);
    // Success only — see the teamsLoaded declaration for why a failure must not
    // count as "loaded".
    setTeamsLoaded(true);
  }).catch(() => {}), []);
  const refreshGroupChats = useCallback(() => api.groupChats.list().then(d => setGroupChats(d.chats)).catch(() => {}), []);

  // Throttled versions for WS-driven refreshes to prevent API spam
  const throttledRefreshAgents = useMemo(() => throttle(refreshAgents, 3000), [refreshAgents]);
  const throttledRefreshTeams = useMemo(() => throttle(refreshTeams, 5000), [refreshTeams]);
  const throttledRefreshGroupChats = useMemo(() => throttle(refreshGroupChats, 3000), [refreshGroupChats]);
  const refreshHumans = useCallback(() => {
    api.users.list(authUser?.orgId).then(d => setHumans(d.users)).catch(() => {});
  }, [authUser?.orgId]);

  /**
   * Self-heal the mobile L2 layer when its team id cannot be resolved.
   *
   * This is the state that produced a permanently blank Team page: `#team/t/<id>`
   * hides the roster, skips the chat area, and the L2 block used to `return null`
   * when the team was not in `teams` — taking its own back button down with it.
   * A stale id is easy to hit: `navigate()` in App remembers a page's sub-hash and
   * restores it when you tap that nav tab, `teams` starts empty on a cold mount,
   * and the id survives a reload in the URL. Any of those, plus a deleted team,
   * left the user with nothing to see and nothing to tap.
   *
   * Rewriting the hash back to the roster makes the blank state unreachable
   * rather than merely survivable; the L2 block still renders a fallback frame
   * for the single frame before this effect runs.
   */
  // W32：`#team/t/<id>`（旧 L2 链接 / 历史回退）不再渲染团队页，直接重定向到该团队
  // 的群聊；teams 尚未加载完时先等一帧，不要把有效 id 当成 missing 抹掉。
  useEffect(() => {
    if (!isMobile) return;
    if (mobileLayer !== 'team' || !mobileTeamId) return;
    if (!teamsLoaded) return;
    if (!teams.some(x => x.id === mobileTeamId)) {
      window.location.hash = PAGE.TEAM;
      return;
    }
    const teamGc = groupChats.find(gc => gc.type === 'team' && gc.teamId === mobileTeamId);
    setChatMode('channel');
    setActiveChannel(teamGc?.channelKey ?? `group:${mobileTeamId}`);
    setMainTab('chat');
    setShowMemberPanel(false);
    enterMobileDetail();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMobile, mobileLayer, mobileTeamId, teams, teamsLoaded, groupChats]);

  useEffect(() => {
    if (previewMode) return;
    Promise.all([
      refreshAgents(),
      refreshTeams(),
    ]).finally(() => setInitialLoading(false));
    refreshHumans();
    api.tasks.list().then(d => setTasks(d.tasks)).catch(() => {});
    api.externalAgents.list().then(d => setExternalAgents(d.agents)).catch(() => {});
    refreshGroupChats();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewMode, refreshHumans]);

  useEffect(() => {
    if (!previewMode || !previewData) return;
    setAgents(previewData.agents ?? []);
    setHumans(previewData.humans ?? []);
    setTeams(previewData.teams ?? []);
    setGroupChats(previewData.groupChats ?? []);
    if (previewData.channelMessages) {
      const ch = previewData.activeChannel ?? 'custom:general';
      const previewKey = makeConvKey('channel', '', ch, '');
      writeConvMsgs(previewKey, previewData.channelMessages.filter(m => m.channel === ch).map(m => channelMsgToChat(m)), { conv: true });
    }
  }, [previewMode, previewData]);

  // 存活性权威的供给：① WS 推送（主口径，延迟 ~0）② 分钟级批量轮询（兜底对账）。
  useEffect(() => {
    ensureSessionStreamStateFeed();
  }, []);

  useEffect(() => {
    if (previewMode || !isActive) return;
    // 兜底对账：WS 断连 / 服务重启 / 事件丢失时靠它收敛。只对**打开的 session tab**
    // 跑，一次批量请求覆盖全部（抬绝 per-tab 轮询 —— 本仓库被「轮询打满 CPU」坑过）；
    // 页面隐藏即暂停，恢复可见时先立刻对账一次再继续。
    const reconcile = () => {
      // agentId 必须是**真实 agent id**，不能是 `currentConvKeyRef.current` ——
      // 后者存的是视图键（direct 下碰巧形如 agent id，channel / dm 下则是组合键），
      // 拿它去问「该 agent 名下这些会话在不在跑」只会查空。
      const agentId = selectedAgent;
      const ids = openSessionTabs.map((t) => t.id).filter((id) => id !== NEW_CHAT_PLACEHOLDER_ID);
      // 兜底对账不能因为「tab 集合为空」就整条失效：新窗口 / 新标签页的 tabs 尚未
      // 恢复，而当前正在看的那个会话恰恰是最需要确认存活性的。
      if (activeSessionId && activeSessionId !== NEW_CHAT_PLACEHOLDER_ID && !ids.includes(activeSessionId)) {
        ids.push(activeSessionId);
      }
      if (agentId && ids.length > 0) void reconcileOpenSessions(agentId, ids);
    };
    // W14/SM-5：hidden→停 / visible→先对账再续 的调度收口到 lib/visibilityPoll（单一实现），
    // 花名册轮询消费同一函数，不再各自为政。
    const stopPolling = startVisibilityInterval(reconcile, 60_000);
    reconcile();
    return stopPolling;
    // selectedAgent / activeSessionId 是 reconcile 的**输入**：不列入依赖，
    // 恢复会话身份的那一帧兜底对账仍会拿旧闭包（空 agent / placeholder id）去问，
    // 等于修了输入却没修调用。
  }, [previewMode, isActive, openSessionTabs, selectedAgent, activeSessionId]);

  useEffect(() => {
    if (previewMode) return;
    if (!isActive) return;
    refreshAgents();
    refreshTeams();
    // W14/SM-5：花名册 30s / 团队 60s 与对账共用「可见才跑」调度——后台标签页
    // 不再请求；恢复可见先刷新一次再续（旧实现两个裸 setInterval 只受 isActive 门控）。
    const stopAgentsPoll = startVisibilityInterval(() => { void refreshAgents(); }, 30_000);
    const stopTeamsPoll = startVisibilityInterval(() => { void refreshTeams(); }, 60_000);
    const unsub = wsClient.on('agent:update', (event) => {
      // Apply the broadcast status/activity immediately — the throttled full
      // refresh below would otherwise coalesce a quick working→idle transition
      // into a single idle snapshot, so an agent that is actively streaming
      // (status cycling working while responses stream) would look idle.
      const p = event?.payload as Record<string, unknown> | undefined;
      if (p?.agentId) {
        const status = p.status as string | undefined;
        const currentActivity = p.currentActivity as AgentActivityInfo | undefined;
        // Authoritative stop: an offline agent can never be streaming. Force-clear
        // any stale frontend streaming refcount so the sidebar cannot stay pinned
        // to "working" after a missed endStream (abort / stop / disconnect path).
        // agent 离线不再需要本地清 busy 标记：回合真正结束时服务端注册表会广播 false。
        setAgents(prev => prev.map(a => {
          if (a.id !== p.agentId) return a;
          const next = { ...a };
          if (status) next.status = status;
          if (currentActivity !== undefined) next.currentActivity = currentActivity;
          return next;
        }));
      }
      throttledRefreshAgents(); throttledRefreshTeams();
    });
    const unsubTeamUpdate = wsClient.on('team:update', () => { throttledRefreshTeams(); throttledRefreshGroupChats(); });
    const unsubTeamOnAgentRemoved = wsClient.on('agent:removed', throttledRefreshTeams);
    // Team create must refresh immediately — throttled refresh left sidebar stale so
    // clicks no-oped until a full page reload (groupChats missing the new team channel).
    const unsubGroup = wsClient.on('chat:group_created', () => {
      void refreshGroupChats();
      void refreshTeams();
      void refreshAgents();
    });
    const unsubGroupUpdate = wsClient.on('chat:group_updated', throttledRefreshGroupChats);
    const unsubGroupDelete = wsClient.on('chat:group_deleted', () => { throttledRefreshGroupChats(); throttledRefreshTeams(); });
    const unsubTaskUpdate = wsClient.on('task:update', (event) => {
      const p = event?.payload as Record<string, unknown> | undefined;
      if (!p?.taskId) return;
      setTasks(prev => prev.map(t => t.id === p.taskId ? { ...t, status: p.status as string ?? t.status } : t));
    });
    // 审批从别的面（飞书卡片 / 通知铃铛）终结时，关掉这里正开着的那张单子。
    // 审批记录是唯一事实，弹窗只是它的视图；不关就等于让人再答一遍已决的事
    // （2026-10-28：在飞书点完选项，Markus 里还杵着一个等回答的弹窗）。
    const unsubApprovalResolved = wsClient.on('approval:resolved', (event) => {
      const approvalId = (event?.payload as { approvalId?: string } | undefined)?.approvalId;
      if (!approvalId) return;
      setActiveInputModal(prev => (prev && prev.id === approvalId ? null : prev));
      setActiveToolApproval(prev => (prev && prev.id === approvalId ? null : prev));
    });
    const onDataChanged = () => { refreshAgents(); refreshTeams(); refreshHumans(); };
    window.addEventListener('markus:data-changed', onDataChanged);
    return () => { stopAgentsPoll(); stopTeamsPoll(); unsub(); unsubTeamUpdate(); unsubTeamOnAgentRemoved(); unsubGroup(); unsubGroupUpdate(); unsubGroupDelete(); unsubTaskUpdate(); unsubApprovalResolved(); window.removeEventListener('markus:data-changed', onDataChanged); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewMode, isActive, refreshHumans]);

  // Check for nav params (e.g., navigated here from AgentProfile or Team redirect)
  useEffect(() => {
    if (previewMode) return;
    const handleNav = (e: Event) => {
      const detail = (e as CustomEvent<{ page: string; params?: Record<string, string> }>).detail;
      if (resolvePageId(detail.page) === PAGE.TEAM) {
        // 导航落地：展开 L1（若被收起）+ 把目标行滚进视口。
        revealL1ActiveRef.current();
        // 这一拍的 URL 是 App 恢复的**旧**子路由 —— 标记它，别让 direction 1
        // 把刚落地的会话又覆盖回去（真机复现：chip 进了、聊天区没切）。
        ignoreUrlConvRef.current = window.location.hash;
        if (detail.params?.agentId) {
          if (detail.params.profileTab) {
            handleViewProfile(detail.params.agentId, { tab: detail.params.profileTab as ProfileTab });
          } else {
            setChatMode('direct');
            selectAgent(detail.params.agentId);
            setMainTab('chat');
            if (isMobile) enterMobileDetail();
            if (detail.params.sessionId) {
              // 意图是**一对** (agentId, sessionId)，必须一起落地。原来只记 pending，
              // 等「selectedAgent 状态相等」的 effect 去消费 —— 同值 setState 不重渲染，
              // effect 不重跑，activeSessionId 就留在**上一个 agent 的会话**上。
              pendingSendToRef.current = {
                agentId: detail.params.agentId,
                sessionId: detail.params.sessionId,
                chips: detail.params.chatChips ?? null,
              };
              // 已经停在该 agent 上时 effect 不会重跑 —— 直接消费，别把选择丢掉。
              if (shouldConsumeSendToNow(pendingSendToRef.current, selectedAgentRef.current)) {
                void consumePendingSendToRef.current?.();
              }
            } else if (detail.params.preferMain === '1') {
              // Message/report navigation carries no session id: land on that agent's
              // MAIN session instead of「whatever session I looked at last」. Without
              // this the focus pipeline restored the stored active session, so a report
              // about session B opened on session A and the user saw nothing new.
              // Explicit param (not the mere absence of sessionId) so that other
              // agentId navigations — roster clicks, profile「去聊天」— keep restoring
              // the session the user left off on.
              pendingFocusRef.current = {
                mode: 'direct',
                agentId: detail.params.agentId,
                sessionId: null,
                preferMain: true,
              };
            }
          }
        }
        if (detail.params?.selectAgent) {
          setChatMode('direct');
          selectAgent(detail.params.selectAgent);
          setMainTab('chat');
          if (isMobile) enterMobileDetail();
        }
        // 从交付物页跳转：右侧栏打开指定交付物预览。
        if (detail.params?.openDeliverable) {
          const did = detail.params.openDeliverable;
          localStorage.removeItem('markus_nav_openDeliverable');
          if (isMobile) {
            navBus.navigate(PAGE.DELIVERABLES, { openDeliverable: did });
          } else if (openRightPanel) {
            void api.deliverables.get(did).then(res => {
              if (res.deliverable) openRightPanel({ kind: 'deliverable', deliverable: res.deliverable });
            }).catch(() => { /* ignore missing deliverable */ });
          }
        }
        if (detail.params?.prefillMessage) {
          const msg = detail.params.prefillMessage;
          localStorage.removeItem('markus_nav_prefillMessage');
          localStorage.removeItem('markus_nav_autoSend');
          setMainTab('chat');
          if (detail.params?.autoSend === 'true') {
            setTimeout(() => sendRef.current?.(msg), 300);
          } else {
            // 同时要求切会话（主会话 / 指定会话）时，文本要等切完再落，否则会被
            // 目标会话的旧草稿覆盖。仍然先 setInput 一次：即便握手没发生（例如
            // session 列表还没回来），也已经退化成「预填但没切会话」，不会丢内容。
            if (detail.params?.preferMain === '1' || detail.params?.sessionId) {
              pendingPrefillRef.current = msg;
            }
            setInput(msg);
            setTimeout(() => {
              const el = textareaRef.current;
              if (el) {
                el.focus();
                el.setSelectionRange(el.value.length, el.value.length);
              }
            }, 100);
          }
        }
        if (detail.params?.chatChips) {
          const chipsRaw = detail.params.chatChips;
          localStorage.removeItem('markus_nav_chatChips');
          setMainTab('chat');
          // 有 sessionId 时 chip 由握手 effect 在切换会话之后落；这里先落会被切换覆盖。
          if (!detail.params.sessionId) applyNavChatChips(chipsRaw);
        }
        if (detail.params?.dm) {
          setChatMode('dm');
          setActiveDmUserId(detail.params.dm);
          setMainTab('chat');
          if (isMobile) enterMobileDetail();
        }
        if (detail.params?.channel) {
          setChatMode('channel');
          setActiveChannel(detail.params.channel);
          setMainTab('chat');
          if (isMobile) enterMobileDetail();
        }
        if (detail.params?.selectTeam) {
          const teamId = detail.params.selectTeam;
          const teamGc = groupChatsRef.current.find(gc => gc.type === 'team' && gc.teamId === teamId);
          setChatMode('channel');
          setActiveChannel(teamGc?.channelKey ?? `group:${teamId}`);
          setMainTab('chat');
          setShowMemberPanel(false);
          if (isMobile) enterMobileDetail();
        }
        if (detail.params?.openHire === 'true') {
          // handled by ChatTeamSidebar via nav events
        }
      }
    };
    // 冷挂载（刷新 / 新标签页 / 重新登录）同样要展开 L1 并露出目标行 ——
    // 与运行时导航同一条规则，否则「点完链接再刷新」就退回旧行为。
    // 必须放在下面消费 nav key **之前**，否则键已被移除，判定不到。
    if (['markus_nav_agentId', 'markus_nav_selectAgent', 'markus_nav_channel', 'markus_nav_dm', 'markus_nav_selectTeam']
      .some(k => localStorage.getItem(k) !== null)) {
      revealL1ActiveRef.current();
    }
    // 「发送到对话」冷挂载（刷新 / 重登后首次进页面）：意图是**一对**
    // (agentId, sessionId)，必须整体消费。这里以前只读 agentId 与 chips，从
    // 不读 sessionId —— 于是点完「发送到对话」再刷新，目标会话被静默丢掉，
    // 落到该 agent 的「上次会话」，chip 也先落进了那个错误的会话。
    const navSessionId = localStorage.getItem('markus_nav_sessionId');
    if (navSessionId) localStorage.removeItem('markus_nav_sessionId');
    const navAgent = localStorage.getItem('markus_nav_agentId');
    if (navAgent) {
      localStorage.removeItem('markus_nav_agentId');
      const pTab = localStorage.getItem('markus_nav_profileTab');
      localStorage.removeItem('markus_nav_profileTab');
      setChatMode('direct');
      selectAgent(navAgent);
      if (pTab) {
        handleViewProfile(navAgent, { tab: pTab as 'overview' });
      } else {
        setMainTab('chat');
        if (isMobile) enterMobileDetail();
      }
      if (navSessionId) {
        // 收起来，交给同一条落地握手（切完会话再落 chip）；否则下面那段
        // 会先把 chip 落进「冷挂载时的当前会话」，也就是错误的目的地。
        const chipsForLanding = localStorage.getItem('markus_nav_chatChips');
        if (chipsForLanding) localStorage.removeItem('markus_nav_chatChips');
        pendingSendToRef.current = {
          agentId: navAgent,
          sessionId: navSessionId,
          chips: chipsForLanding,
        };
      }
    }
    const navDm = localStorage.getItem('markus_nav_dm');
    if (navDm) {
      localStorage.removeItem('markus_nav_dm');
      setChatMode('dm'); setActiveDmUserId(navDm); setMainTab('chat');
      if (isMobile) enterMobileDetail();
    }
    const navChannel = localStorage.getItem('markus_nav_channel');
    if (navChannel) {
      localStorage.removeItem('markus_nav_channel');
      setChatMode('channel'); setActiveChannel(navChannel); setMainTab('chat');
      if (isMobile) enterMobileDetail();
    }
    const navPrefillMsg = localStorage.getItem('markus_nav_prefillMessage');
    if (navPrefillMsg) {
      localStorage.removeItem('markus_nav_prefillMessage');
      localStorage.removeItem('markus_nav_autoSend');
      setMainTab('chat');
      setInput(navPrefillMsg);
      setTimeout(() => {
        const el = textareaRef.current;
        if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
      }, 150);
    }
    const navChatChips = localStorage.getItem('markus_nav_chatChips');
    if (navChatChips) {
      localStorage.removeItem('markus_nav_chatChips');
      setMainTab('chat');
      applyNavChatChips(navChatChips);
    }
    // 交付物页跳转：右侧栏打开指定交付物预览（挂载前 navBus 已写入 localStorage）。
    const navOpenDeliverable = localStorage.getItem('markus_nav_openDeliverable');
    if (navOpenDeliverable) {
      localStorage.removeItem('markus_nav_openDeliverable');
      if (isMobile) {
        navBus.navigate(PAGE.DELIVERABLES, { openDeliverable: navOpenDeliverable });
      } else if (openRightPanel) {
        void api.deliverables.get(navOpenDeliverable).then(res => {
          if (res.deliverable) openRightPanel({ kind: 'deliverable', deliverable: res.deliverable });
        }).catch(() => { /* ignore missing deliverable */ });
      }
    }
    const navSelectAgent = localStorage.getItem('markus_nav_selectAgent');
    if (navSelectAgent) {
      localStorage.removeItem('markus_nav_selectAgent');
      setChatMode('direct');
      selectAgent(navSelectAgent);
      setMainTab('chat');
      if (isMobile) enterMobileDetail();
    }
    const selectTeam = localStorage.getItem('markus_nav_selectTeam');
    if (selectTeam) {
      localStorage.removeItem('markus_nav_selectTeam');
      const teamGc = groupChatsRef.current.find(gc => gc.type === 'team' && gc.teamId === selectTeam);
      setChatMode('channel');
      setActiveChannel(teamGc?.channelKey ?? `group:${selectTeam}`);
      setMainTab('chat');
      setShowMemberPanel(false);
      if (isMobile) enterMobileDetail();
    }
    window.addEventListener('markus:navigate', handleNav);
    return () => window.removeEventListener('markus:navigate', handleNav);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewMode]);

  useEffect(() => {
    const teamId = pendingSelectTeamRef.current;
    if (!teamId) return;
    const teamGc = groupChats.find(gc => gc.type === 'team' && gc.teamId === teamId);
    // Enter as soon as we know the team id — synthetic channel works even before groupChats refresh.
    pendingSelectTeamRef.current = null;
    setChatMode('channel');
    setActiveChannel(teamGc?.channelKey ?? `group:${teamId}`);
    setMainTab('chat');
    setShowMemberPanel(false);
  }, [groupChats, teams]);

  // Auto-select secretary agent when no valid agent is selected.
  // Also handles stale IDs from localStorage (e.g. deleted agents).
  useEffect(() => {
    if (previewMode && previewData?.chatMode === 'channel') return;
    if (agents.length === 0) return;
    // W6: channel/dm conv keys carry no agent — "no agent selected" IS the
    // valid selection for them. The secretary fallback belongs to direct mode
    // only; otherwise a channel deep link (selectedAgent '') gets stomped.
    if (chatMode === 'channel' || chatMode === 'dm') return;
    if (selectedAgent && agents.some(a => a.id === selectedAgent)) return;

    // Post-removal navigation: go to team group chat instead of Secretary
    const navAfterRemove = localStorage.getItem('markus_nav_after_remove');
    if (navAfterRemove) {
      localStorage.removeItem('markus_nav_after_remove');
      if (navAfterRemove.startsWith('channel:')) {
        setChatMode('channel');
        setActiveChannel(navAfterRemove.slice(8));
        setMainTab('chat');
        return;
      }
    }

    const secretary = agents.find(a => !a.teamId && a.role?.toLowerCase() === 'secretary')
      ?? agents.find(a => a.role?.toLowerCase() === 'secretary')
      ?? agents.find(a => a.name?.toLowerCase().includes('secretary'));
    if (secretary) {
      setChatMode('direct');
      selectAgent(secretary.id);
      setMainTab('chat');
    } else if (agents.length > 0) {
      setChatMode('direct');
      selectAgent(agents[0]!.id);
      setMainTab('chat');
    }
  }, [agents, selectedAgent, chatMode, selectAgent]);

  // ── Sticky-bottom follow (intent-driven) ─────────────────────────────────
  // Contract: the system keeps the viewport glued to the newest output ONLY
  // while the user has not taken control. The instant the user gestures upward we
  // hand the viewport over completely — no more programmatic snaps until they come
  // back to the bottom (or press the jump button).
  //
  // Position alone cannot express that: during a streaming reply the content grows
  // every frame, so a slow scroll-up keeps `distance` small for many frames and a
  // "distance < threshold" test keeps re-claiming the viewport — the jitter users
  // reported. Decisions therefore come from intent (gesture direction) plus a
  // sticky takeover flag; position only answers "did the user really arrive back at
  // the bottom?". All of it lives in lib/chatScrollFollow.ts (pure, unit-tested).
  //
  // Second, hard-won lesson: never drive per-frame stick-to-bottom through
  // virtualizer `scrollToIndex()`. In @tanstack/virtual-core it arms a *persistent*
  // `scrollState` and starts an internal rAF `reconcileScroll()` loop that re-pushes
  // the viewport at the target for up to 5s; a streaming bubble moves the target
  // every frame, so the loop never goes stable and the library force-scrolls to the
  // bottom on its own. That loop is not a rAF id we hold, so no flag of ours can
  // cancel it — which is precisely "can't scroll up". The follow loop below scrolls
  // the DOM element directly and leaves no library state behind.
  const isProgrammaticScrollRef = useRef(false);
  /** True from the moment the user takes control until they return to the bottom. */
  const userTakeoverRef = useRef(false);
  /** Until this timestamp (performance.now()) programmatic follow stays frozen. */
  const gestureUntilRef = useRef(0);
  /** Direction of the most recent gesture; a downward drag re-arms follow. */
  const gestureDirectionRef = useRef<GestureDirection>('none');
  /**
   * 接管是谁置起的：'user' = 用户手势（sticky，意图链必须让位）；
   * 'intent' = 跳转 / 位置意图自己 pin 住（允许意图链继续驱动视口）。
   * 没有这个来源，`applyScrollRestore` 就无法区分「用户把视口拿走了」和
   * 「它自己刚刚 pin 住视口」——两者以前都只是 `userTakeoverRef = true`。
   */
  const takeoverSourceRef = useRef<'none' | 'user' | 'intent'>('none');
  /**
   * 按住期间不算「手势结束」：拖滚动条 thumb 按住不动、触屏手指停住时没有任何
   * 输入事件，只靠「最后事件 + 400ms」的窗口会到期 → 跟随趁机 snap 到底 → 再拖 →
   * 再停 → 抖动。按住本身 = 手势仍在进行。
   */
  const pointerHeldRef = useRef(false);
  const touchHeldRef = useRef(false);
  /**
   * 本次手势开始那一刻的 scrollTop。慢拖滚动条 / 斜向触控板滑动每帧只走 1~3px，
   * 单事件 delta 永远够不到 -4 的兜底阈值；用「相对起点的累计位移」判定才拦得住。
   */
  const gestureStartScrollTopRef = useRef(0);
  const lastChatScrollTopRef = useRef(0);
  /** Bumped to cancel the in-flight follow rAF chain. */
  const scrollFollowGenRef = useRef(0);
  /** Coalesces follow requests so at most one settle chain runs at a time. */
  const followRafRef = useRef<number | null>(null);
  /** Re-assert chain armed by the submit-time snap (see snapChatToBottomForNewTurn). */
  const sendSnapRafRef = useRef<number | null>(null);
  const sendSnapTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  /** Suppresses instant follow while an explicit smooth jump is animating. */
  const smoothUntilRef = useRef(0);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const newMsgCountRef = useRef(0);
  const [newMsgCount, setNewMsgCount] = useState(0);

  /**
   * 「回到底部」的可见性判定：**唯一入口**。
   *
   * 以前凡「用户接管了视口」就亮按钮，于是稍微离开底部一下就被嘘。现在统一按距离判：
   * 离底超过半屏才给（阈值与纯函数见 lib/chatScrollFollow.ts）。
   * 只有一个写者，否则新消息到达、粘底接管、滚动同步三条路径会各自维护一套阈值。
   */
  const syncScrollAffordance = useCallback(() => {
    const el = chatScrollRef.current;
    // 只看离底距离（≥ 半个视口才给）——接管（不跟随）状态也不无条件亮（Owner 2026-12-22：
    // 「离开一点点就马上出现」太吵）。死锁由「滚回底部恢复跟随」与「新消息拉大距离」兜住。
    setShowScrollBtn(el ? shouldShowScrollAffordance(el) : false);
  }, []);

  const gestureActive = useCallback(
    () => performance.now() < gestureUntilRef.current || pointerHeldRef.current || touchHeldRef.current,
    [],
  );
  const mayFollow = useCallback(
    () => canFollow({ takeover: userTakeoverRef.current, gestureActive: gestureActive() }),
    [gestureActive],
  );

  /** Take the viewport back: send / session switch / the jump button. */
  const resumeChatScrollFollow = useCallback(() => {
    userTakeoverRef.current = false;
    takeoverSourceRef.current = 'none';
    gestureUntilRef.current = 0;
    gestureDirectionRef.current = 'none';
    smoothUntilRef.current = 0;
    // Cancel any in-flight chain so a stale snap can't land on top of the user.
    scrollFollowGenRef.current += 1;
    isProgrammaticScrollRef.current = false;
    setShowScrollBtn(false);
    newMsgCountRef.current = 0;
    setNewMsgCount(0);
  }, []);

  /** Hand the viewport over — a user gesture ('user') or a scroll intent ('intent'). */
  const pinChatScrollAway = useCallback((source: 'user' | 'intent' = 'user') => {
    // 来源要**总是**更新：用户手势发生在意图 pin 之后时，意图链下一趟要能看到
    // 是用户把视口拿走了（否则 refine 继续把视口拽回锚点）。
    takeoverSourceRef.current = source;
    if (userTakeoverRef.current) return;
    userTakeoverRef.current = true;
    scrollFollowGenRef.current += 1;
    isProgrammaticScrollRef.current = false;
    if (followRafRef.current !== null) {
      cancelAnimationFrame(followRafRef.current);
      followRafRef.current = null;
    }
    syncScrollAffordance();
  }, [syncScrollAffordance]);

  /** Record a user gesture; an upward one is an immediate, unconditional takeover. */
  const noteScrollGesture = useCallback((direction: GestureDirection) => {
    const el = chatScrollRef.current;
    // 手势起点：只有「上一段手势已结束」时才重新锚定，持续手势内保持第一次的位置。
    // 方向也随新手势清零：残留的 'up' 会让一次**向下**的新手势被误判成 hold
    // （例如上滑翻历史后用滚动条拖回底部，旧方向还会压住 resume）。
    const wasActive = gestureActive();
    if (!wasActive) {
      gestureStartScrollTopRef.current = el?.scrollTop ?? 0;
      gestureDirectionRef.current = 'none';
    }
    gestureUntilRef.current = performance.now() + GESTURE_WINDOW_MS;
    if (direction !== 'none') gestureDirectionRef.current = direction;
    if (gestureTakesOver(direction, !!el && isScrollable(el))) pinChatScrollAway('user');
  }, [gestureActive, pinChatScrollAway]);

  /** The single place follow state changes — one scroll event on the container. */
  const syncChatBottomState = useCallback((opts?: { programmatic?: boolean; source?: 'scroll' | 'resize' }) => {
    const el = chatScrollRef.current;
    if (!el) return;
    const deltaScrollTop = el.scrollTop - lastChatScrollTopRef.current;
    lastChatScrollTopRef.current = el.scrollTop;
    const gestureDelta = el.scrollTop - gestureStartScrollTopRef.current;
    const source = opts?.source ?? 'scroll';
    const decision = decideScrollFollow({
      takeover: userTakeoverRef.current,
      gestureActive: gestureActive(),
      gestureDirection: gestureDirectionRef.current,
      scrollable: isScrollable(el),
      distance: distanceFromBottom(el),
      deltaScrollTop,
      gestureDelta,
      source,
      programmatic: opts?.programmatic ?? isProgrammaticScrollRef.current,
      // 在途滚动意图（跳转落位 / 翻页补偿 / 位置记忆）正驱动视口：它产生的滚动事件
      // 不是用户行为，不得据此把视口交还给贴底 —— 否则跳转落位过程中任何一次瞬时贴底
      // 都会把 follow 重新武装，下一帧把用户刚看到的那条消息拽走。
      intentPending: pendingRestoreRef.current !== null,
    });
    scrollDebug('follow:decision', {
      decision,
      takeover: userTakeoverRef.current,
      takeoverSource: takeoverSourceRef.current,
      gestureActive: gestureActive(),
      gestureDirection: gestureDirectionRef.current,
      distance: Math.round(distanceFromBottom(el)),
      deltaScrollTop: Math.round(deltaScrollTop),
      gestureDelta: Math.round(gestureDelta),
      source,
      programmatic: opts?.programmatic ?? isProgrammaticScrollRef.current,
      intentPending: pendingRestoreRef.current !== null,
    });
    if (decision === 'handover') {
      pinChatScrollAway('user');
    } else if (decision === 'resume') {
      resumeChatScrollFollow();
    } else if (decision === 'follow') {
      // Content growth alone must never re-show the affordance.
      setShowScrollBtn(false);
      newMsgCountRef.current = 0;
      setNewMsgCount(0);
    } else if (userTakeoverRef.current) {
      syncScrollAffordance();
    }
  }, [gestureActive, pinChatScrollAway, resumeChatScrollFollow, syncScrollAffordance]);
  // Gesture sources. Direction matters, not just "something happened": an
  // upward gesture is an immediate, unconditional takeover, while a downward one
  // is what re-arms follow once the user reaches the bottom again. Scrollbar
  // drags are the one gesture whose direction we cannot read, so they only arm
  // the window — the scrollTop-delta fallback detects the real upward move.
  useEffect(() => {
    const el = chatScrollRef.current;
    if (!el) return;
    let touchLastY: number | null = null;
    /** 一段新手势开始：只有上一段已结束才把起点锚定到当前 scrollTop、方向清零。 */
    const armGestureWindow = () => {
      if (!gestureActive()) {
        gestureStartScrollTopRef.current = el.scrollTop;
        gestureDirectionRef.current = 'none';
      }
      gestureUntilRef.current = performance.now() + GESTURE_WINDOW_MS;
    };
    const onWheel = (e: WheelEvent) => { noteScrollGesture(wheelDirection(e.deltaX, e.deltaY)); };
    const onTouchStart = (e: TouchEvent) => {
      touchLastY = e.touches[0]?.clientY ?? null;
      armGestureWindow();
      touchHeldRef.current = true;
    };
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY;
      if (y == null) return;
      const dir = touchDirection(touchLastY, y);
      touchLastY = y;
      noteScrollGesture(dir);
    };
    // 手指抬起/被取消才算手势结束；按住不动期间 touchHeldRef 让 follow 保持冻结。
    const onTouchEnd = () => {
      touchLastY = null;
      touchHeldRef.current = false;
      gestureUntilRef.current = performance.now() + GESTURE_WINDOW_MS;
    };
    // Bound on document: the scroll container itself is not focusable, so a
    // container-level keydown would never fire — PageUp/Home are exactly the
    // keys a keyboard user scrolls the transcript with.
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      noteScrollGesture(keyDirection(e.key));
    };
    const onPointerDown = (e: PointerEvent) => {
      const rect = el.getBoundingClientRect();
      // 滚动条（含 macOS 浮层滚动条，画在内容区右缘内侧）→ 按住期间 follow 冻结；
      // 判据见 lib/chatScrollFollow#isScrollbarPointer（旧 clientWidth 判法漏掉浮层滚动条）。
      if (!isScrollbarPointer({
        clientX: e.clientX,
        rectLeft: rect.left,
        rectWidth: rect.width,
        clientWidth: el.clientWidth,
        offsetWidth: el.offsetWidth,
      })) return;
      armGestureWindow();
      pointerHeldRef.current = true;
    };
    // 指针在容器外抬起（或丢失捕获）也要释放「按住」状态。
    const onPointerRelease = () => {
      if (!pointerHeldRef.current) return;
      pointerHeldRef.current = false;
      gestureUntilRef.current = performance.now() + GESTURE_WINDOW_MS;
    };
    const onScroll = () => { syncChatBottomState({ source: 'scroll' }); };
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchEnd, { passive: true });
    el.addEventListener('pointerdown', onPointerDown, { passive: true });
    el.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pointerup', onPointerRelease, { passive: true });
    window.addEventListener('pointercancel', onPointerRelease, { passive: true });
    document.addEventListener('keydown', onKeyDown);
    // The container's own box changes when the jump-button row appears/disappears,
    // the composer grows/shrinks or the right panel resizes the column — re-evaluate
    // state rather than assume. `source: 'resize'` marks this as a layout change, so
    // an instant "distance <= 12" here can never be mistaken for the user returning
    // to the bottom (see decideScrollFollow).
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => syncChatBottomState({ source: 'resize' })) : null;
    ro?.observe(el);
    lastChatScrollTopRef.current = el.scrollTop;
    gestureStartScrollTopRef.current = el.scrollTop;
    syncChatBottomState({ source: 'resize' });
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
      el.removeEventListener('pointerdown', onPointerDown);
      el.removeEventListener('scroll', onScroll);
      window.removeEventListener('pointerup', onPointerRelease);
      window.removeEventListener('pointercancel', onPointerRelease);
      document.removeEventListener('keydown', onKeyDown);
      ro?.disconnect();
      pointerHeldRef.current = false;
      touchHeldRef.current = false;
    };
  }, [mobileLayer, syncChatBottomState, noteScrollGesture, gestureActive]);

  // visibleMessages + virtualizer must be declared before scrollChatToBottom.
  // Unread notify_user items are shown as bottom cards — suppress the duplicate bubble
  // until the user acknowledges (then the history message reappears).
  const hiddenNotifyMsgIdSet = useMemo(() => new Set(hiddenNotifyMsgIds), [hiddenNotifyMsgIds]);
  // 频道「话题折叠」：默认折叠「根在本页」的回复，根上显示条数；expandedThreads 记录已展开的根 id。
  // 只作用于 chatMode==='channel'；无回复时 foldChannelThreads 与输入逐条相等（零行为变化）。
  const [expandedThreads, setExpandedThreads] = useState<ReadonlySet<string>>(() => new Set<string>());
  const channelFold = useMemo(() => {
    const base = chatMode === 'channel' ? messages : messages.filter(m => !m.isActivityLog);
    const shown = hiddenNotifyMsgIdSet.size === 0
      ? base
      : base.filter(m => !(m.isNotification && hiddenNotifyMsgIdSet.has(m.id)));
    // ONE choke point for "does this row get a bubble?" — see
    // ChatHelpers#shouldRenderChatMsg. A content-less agent row used to paint an
    // empty bubble WITH action buttons until some reconcile path dropped it a
    // few seconds later; the rule now makes that transient unpaintable.
    //
    // In-flight means: the payload says streaming AND the server authority
    // confirms this view is still generating (payload `isStreaming` survives in
    // persisted soft-disconnect snapshots, so it can't be trusted alone), or the
    // preview typewriter — which deliberately clears the last message's text to
    // retype it.
    const previewTyping = previewMode && streamingVisual ? shown.length - 1 : -1;
    const renderable = shown.filter((m, i) =>
      shouldRenderChatMsg(m, i === previewTyping || (!!m.isStreaming && liveStreamForView)),
    );
    if (chatMode !== 'channel') {
      return { rows: renderable, threadMeta: new Map<string, ThreadMeta>() };
    }
    return foldChannelThreads(renderable, expandedThreads);
  }, [messages, chatMode, hiddenNotifyMsgIdSet, liveStreamForView, previewMode, streamingVisual, expandedThreads]);
  const visibleMessages = channelFold.rows;
  const channelThreadMeta = channelFold.threadMeta;

  // Keep composer height in sync when switching empty ↔ non-empty sessions.
  useEffect(() => {
    compactComposerRef.current = mainTab === 'chat' && visibleMessages.length > 0;
    adjustTextareaHeight();
  }, [mainTab, visibleMessages.length, adjustTextareaHeight]);

  // ── 视口只允许一个驱动者 ────────────────────────────────────────────────────
  // `chatScrollRef` 上的滚动**只允许**两条写入路径：
  //   • `scrollChatToBottom`  —— 跟随 / 贴底（用户未接管时）
  //   • `applyScrollRestore`  —— 唯一的滚动意图（jump / prepend / restore）
  // **禁止**调用这个 virtualizer 的 `scrollToIndex` / `scrollToOffset` / `scrollBy`：
  // 它们会把库内部点着一个 ≤5s、**不可取消**的 rAF reconcile 循环（见上方长注释），
  // 之后任何行高变化都会重新推视口 —— 这正是「闪一下正确的消息，然后被拽到别处」
  // 的机制（跨会话搜索跳转需要翻页，才暴露出来）。
  const chatVirtualizer = useVirtualizer({
    count: visibleMessages.length,
    getScrollElement: () => chatScrollRef.current,
    // Key by message id so mid-list unhide (notify ack) doesn't reuse height
    // cache from a different row — index-only cache caused bubble overlap.
    getItemKey: (index) => visibleMessages[index]?.id ?? index,
    estimateSize: (index) => {
      const msg = visibleMessages[index];
      if (!msg) return 120;
      if (msg.segments && msg.segments.length > 0) return 300;
      if (msg.text.length > 500) return 200;
      return 120;
    },
    overscan: 8,
  });

  // NOTE: `shouldAdjustScrollPositionOnItemSizeChange` is a settable INSTANCE
  // property in virtual-core (not an option passed through setOptions), so it must
  // be assigned directly on the instance. When the user expands/collapses a row
  // inside a message we return false so the virtualizer skips its scroll
  // compensation and the clicked row stays anchored (top-fixed) — otherwise, for
  // a row near the viewport top, the default `item.start < scrollOffset` rule
  // shifts the whole list up and the clicked header scrolls off-screen.
  //
  // ── 为什么「用户接管期间」不能整体关掉补偿（上滑加载历史错位的根因）──────────
  //
  // 旧实现是 `if (userTakeoverRef.current || gestureActive()) return false;`，
  // 本意：别让**流式气泡**（视口最下方那一行）变高时把视口从用户手里拽回去。
  // 但“向上翻页加载历史”恰恰是「用户接管 + 视口**上方**插入了一批尚未测量的行」：
  // 这些行一旦被测量，它们下方所有行的 `start` 都会变大 → 内容在用户脚下整体下移。
  // 虚拟表对这一支的补偿（virtual-core `resizeItem` → `scrollAdjustments += delta`，
  // 见 @tanstack/virtual-core#resizeItem）正是防这件事的**唯一**正确机制 —— 它在
  // 同一帧里同时移动 `scrollTop` 与虚拟表自己的 range，不产生「估算位置」的中间态。
  // 把它整体关掉之后，就只剩“按估算值一次性硬跳几万像素、再靠重试链收敛”那条路，
  // 于是用户看到位置突变、原来在读的那一行被推到视口外。
  //
  // 收敛为：**只对「视口内/下方」的行保留抑制**（那才是当初要防的力：气泡在底部），
  // 视口**上方**的行永远按库的默认规则补偿。把已滚过去的内容钉住，不会把视口拽向
  // 任何目标，因此既不与手势冲突，也不改变「跳到某条消息」的落位 —— 后者由滚动意图
  // 独占驱动（下面这一支显式让位）。
  chatVirtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    if (isVirtualScrollAdjustSuppressed()) return false;
    // 显式跳转（搜索结果 / ⌘F / 通知深链）由滚动意图独占驱动视口：不叠加第二种补偿，
    // 保持它原有的落位行为不变。
    if (pendingRestoreRef.current?.priority === 'jump') return false;
    // 视口**上方**的行变高 → 永远补偿（这是「上滑加载历史」保持视口不动的唯一机制）。
    if (item.start < (instance.scrollOffset ?? 0)) return true;
    // 视口内/下方的行变高（视口里的流式气泡）→ 用户接管或手势期间不补偿，避免抢视口。
    return false;
  };

  // ── 轮次导航轨（Owner 2026-12-22）：左侧显示轮次、当前轮次、点击跳转 ──────────
  // 轮次口径唯一在 lib/chatTurns（一轮 = 一条用户消息 + 其后的 agent 回复）。
  const chatTurns = useMemo(() => buildChatTurns(visibleMessages), [visibleMessages]);
  // 左侧轮次轨只在桌面端、聊天 tab、≥2 轮时出现；它占左边 ~26px → 此时给消息区多留
  // 左侧内边距（pl-11=44px），让头像/名字/气泡整体右移，不再与刻度贴在一起（Owner 2026-12-22）。
  const showTurnRail = !isMobile && mainTab === 'chat' && chatTurns.length >= 2;
  // 轨道的可视化高度与**可用纵向空间**成正比（Owner 2026-12-22）：测量消息视口高度
  // （本来就不含输入框），轨道最多占 60%、封顶 TURN_RAIL_MAX_HEIGHT；轨道在消息视口
  // 内垂直居中而不是整个 chat tab —— 短窗口下不会盖到输入框上。
  const [chatViewportH, setChatViewportH] = useState(0);
  useEffect(() => {
    const el = chatScrollRef.current;
    if (!el) return;
    const measure = () => setChatViewportH(el.clientHeight);
    measure();
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    ro?.observe(el);
    window.addEventListener('resize', measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [mainTab]);
  const turnRailMaxHeight = chatViewportH > 0
    ? Math.min(TURN_RAIL_MAX_HEIGHT, Math.floor(chatViewportH * 0.6))
    : TURN_RAIL_MAX_HEIGHT;
  // 「当前所在轮次」= 渲染窗口里第一行与视口顶沿相交的那条消息所在的轮次。
  // virtualizer 的渲染窗口随滚动更新并触发重渲染，所以这里直接读即可，不另设滚动监听。
  const activeTurnIndex = (() => {
    if (chatTurns.length === 0) return -1;
    const items = chatVirtualizer.getVirtualItems();
    if (items.length === 0) return chatTurns.length - 1;
    const top = chatVirtualizer.scrollOffset ?? 0;
    const anchorItem = items.find(it => it.end > top + 8) ?? items[items.length - 1]!;
    return turnIndexForMessage(chatTurns, anchorItem.index);
  })();

  // NOTE: Do NOT call chatVirtualizer.measure() on message changes.
  // measureElement uses ResizeObserver internally (v3+) which automatically
  // detects height changes in rendered items. Calling measure() resets ALL
  // cached sizes back to estimateSize(72px), causing severe overlap artifacts.

  const scrollChatToBottom = useCallback((behavior: ScrollBehavior = 'instant') => {
    // Never reclaim the viewport while the user owns it, nor while an explicit
    // smooth jump is still animating (the per-frame instant follow would cut it
    // short on the very next streamed token).
    if (!mayFollow()) return;
    if (performance.now() < smoothUntilRef.current) return;
    const el = chatScrollRef.current;
    if (!el) return;
    scrollDebug('follow:snap', { behavior, gen: scrollFollowGenRef.current });

    const gen = ++scrollFollowGenRef.current;
    const stillFollowing = () => gen === scrollFollowGenRef.current && mayFollow();

    if (behavior === 'smooth') {
      smoothUntilRef.current = performance.now() + SMOOTH_JUMP_MS;
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      return;
    }

    if (followRafRef.current !== null) {
      cancelAnimationFrame(followRafRef.current);
      followRafRef.current = null;
    }
    isProgrammaticScrollRef.current = true;
    let frames = 0;
    // Deliberately a direct DOM write, NOT chatVirtualizer.scrollToIndex(): a
    // scrollToIndex arms virtual-core's own persistent reconcile loop, which
    // then force-scrolls to the bottom every frame while a reply streams and
    // cannot be cancelled from here. See the block comment above the follow refs.
    const settle = () => {
      followRafRef.current = null;
      if (!stillFollowing()) {
        isProgrammaticScrollRef.current = false;
        return;
      }
      el.scrollTop = el.scrollHeight;
      frames += 1;
      if (frames < SETTLE_MAX_FRAMES && distanceFromBottom(el) > 1) {
        followRafRef.current = requestAnimationFrame(settle);
        return;
      }
      isProgrammaticScrollRef.current = false;
    };
    el.scrollTop = el.scrollHeight;
    followRafRef.current = requestAnimationFrame(settle);
  }, [mayFollow]);

  // ── Per-view scroll restore ──────────────────────────────────────────────
  // One scroll container serves EVERY conversation and EVERY session tab, so
  // entering a view has to put the viewport where that view was left. Two facts
  // make that more than a single assignment:
  //   • rows are measured lazily, so the target keeps moving for a few hundred ms
  //     after a history loads (a one-shot write lands short of the real spot);
  //   • the transcript can arrive after a DB round-trip — i.e. long after the
  //     switch that asked for the restore.
  // So a switch records an *intent* (`pendingRestoreRef`) which is re-applied
  // across a short chain of passes, and the layout effect below re-kicks that
  // chain whenever fresh content lands. A user gesture always cancels it.
  // The decision logic lives in lib/chatScrollRestore.ts (pure, unit-tested).
  const rememberScrollPosition = useCallback((key: string) => {
    const el = chatScrollRef.current;
    if (!el || !key) return;
    // Nothing to remember for a transcript that already fits (and a detached or
    // hidden container reports 0/0 — never record an anchor from those).
    if (el.scrollHeight <= el.clientHeight) return;
    chatScrollMemory.save(key, captureChatScrollAnchor(readRenderedRowOffsets(el), el));
  }, []);

  const cancelScrollRestore = useCallback(() => {
    restoreGenRef.current += 1;
    for (const timer of restoreTimersRef.current) clearTimeout(timer);
    restoreTimersRef.current = [];
  }, []);

  /**
   * Drop every pending scroll assignment for the view we are entering/leaving.
   *
   * A view may have exactly ONE scheduled scroll. Both explicit "claim the viewport"
   * intents (a new turn, a jump to a message) must wipe the previous one first —
   * otherwise a restore intent scheduled by the session/agent switch keeps writing
   * to the container for ~900ms and silently undoes the intent (the jump snaps back
   * to the bottom; the turn's reply scrolls out of view).
   */
  const clearPendingScrollRestore = useCallback(() => {
    pendingRestoreRef.current = null;
    cancelScrollRestore();
  }, [cancelScrollRestore]);

  /**
   * Guarantee one snap to the bottom when the user submits a turn.
   *
   * Submitting is an explicit "show me what happens next" gesture, but the snap
   * used to be an *emergent* consequence of the message-list layout effect — and
   * that effect bails out for four unrelated reasons (a stale prepend-skip flag,
   * an in-flight view restore, a live gesture window, an expand-anchor
   * suppression). Whichever happened to be true at submit time silently swallowed
   * the scroll: the reply then streamed in below the fold and the user had to
   * scroll by hand to find it. The turn boundary is exactly where those
   * conditions must be *cleared* rather than respected — nothing scheduled for
   * the previous view may own the viewport of the new turn.
   *
   * Re-asserted across a few frames because the snap has to survive asynchronous
   * layout: the list container flips from `hidden` to visible on the first message
   * of an empty conversation, rows are measured lazily, and the agent's
   * placeholder lands a beat after the optimistic user bubble.
   *
   * The user's own gestures still win: every pass goes through
   * `scrollChatToBottom`, which refuses to move the viewport once the user has
   * taken it over.
   */
  const snapChatToBottomForNewTurn = useCallback(() => {
    // The new turn owns the viewport.
    resumeChatScrollFollow();
    // Nothing scheduled for the previous view may divert this snap.
    clearPendingScrollRestore();

    if (sendSnapRafRef.current !== null) cancelAnimationFrame(sendSnapRafRef.current);
    for (const timer of sendSnapTimersRef.current) clearTimeout(timer);

    scrollChatToBottom('instant');
    sendSnapRafRef.current = requestAnimationFrame(() => scrollChatToBottom('instant'));
    sendSnapTimersRef.current = [60, 160, 320].map(delay =>
      setTimeout(() => scrollChatToBottom('instant'), delay),
    );
  }, [resumeChatScrollFollow, clearPendingScrollRestore, scrollChatToBottom]);

  /**
   * 一趟意图应用。返回值 = 意图是否已**终结**（`true` 释放 / `false` 继续等，由
   * `kickScrollRestore` 续跑重试）。
   *
   * 判定全部交给 `planIntentPass`（唯一执行点），所以"释放"由**事实**决定，不由计时器决定
   * —— 旧实现最后一趟无条件清掉意图，目标行稍晚渲染出来就永久停在估算的位置上。
   */
  const applyScrollRestore = useCallback((key: string): boolean => {
    const pending = pendingRestoreRef.current;
    if (!pending || pending.key !== key) return true;
    // We are no longer looking at this view: drop the intent rather than fight
    // whichever view replaced it.
    if (activeScrollKeyRef.current !== key) {
      pendingRestoreRef.current = null;
      return true;
    }
    // 用户手势取消的是**位置**意图（视图记忆 / 跳转）—— 视口已交给他。
    // `prepend` 不同：向上翻页正是由这个手势触发的（滑到顶部→加载更早），
    // 因此必须照做，否则插入的历史会在手指底下把内容抽走。
    //
    // 不能只看 gestureActive（400ms 窗口）：用户滑上去之后窗口就过期了，而意图链
    // 还在每 300ms 重试（TTL 10s）。这期间 refine / keep / release-bottom 继续写
    // scrollTop，就会和已经接管视口的手势互相抢 —— 页面抖动。判定见
    // chatScrollRestore#intentYieldsToUser（sticky 的用户接管也算，但只认 'user' 来源）。
    if (intentYieldsToUser({
      priority: pending.priority,
      gestureActive: gestureActive(),
      takeover: userTakeoverRef.current,
      takeoverSource: takeoverSourceRef.current,
    })) {
      scrollDebug('intent:yield-user', { priority: pending.priority });
      pendingRestoreRef.current = null;
      return true;
    }
    const el = chatScrollRef.current;
    if (!el) return true;
    // A row the user just expanded owns the anchoring window (see
    // execution-utils.suppressVirtualScrollAdjust): never fight it. 意图**留着**
    // （重试到 TTL 为止），抑制窗口一过就照常落位。
    if (isVirtualScrollAdjustSuppressed()) return false;

    const { anchor } = pending;

    // ① `bottom` 锚点（这个视图在本进程没有记录）：交还贴底跟随，同样由**事实**释放
    //    —— 只有真的贴到底才算完成。行高是惰性测量的，一次写入常常落在真实底部之上，
    //    所以要跨几趟补齐（这就是旧链条存在的理由，不能退化成"写一次就完成"）。
    if (anchor.kind === 'bottom') {
      // 用户已接管视口：进入视图时的「贴底」承诺作废 —— 释放意图、保住用户位置。
      // 不让位的话：流式期间底部持续下移、稳定判定拖过整段输出，每一趟都
      // resume + 贴底，用户上滑被逐帧拽回底部（Owner 2026-12-22 报障）。
      if (bottomIntentYields({ takeover: userTakeoverRef.current })) {
        scrollDebug('intent:bottom-yield', { priority: pending.priority });
        pendingRestoreRef.current = null;
        return true;
      }
      if (mayChangeViewportOwner(pending.priority)) resumeChatScrollFollow();
      scrollDebug('intent:bottom-write', { priority: pending.priority });
      el.scrollTop = el.scrollHeight;
      // 同样要**稳定**才算完成：行高是惰性测量的，一写入就“到底”不代表真实底部。
      const settledBottom = distanceFromBottom(el) <= 1;
      const stableBottom = anchorStability(settledBottom, pending.prevSettled);
      pending.prevSettled = settledBottom;
      if (stableBottom) {
        pendingRestoreRef.current = null;
        return true;
      }
      return false;
    }

    // ② 行锚点：能精确校正就落位；否则按 `planIntentPass` 决定微调 / 等 / 兜底 / 释放。
    const stale = isRestoreIntentStale(pending.at, performance.now());
    const correction = resolveRowAnchor(readRenderedRowOffsets(el), el, anchor.id, anchor.delta);
    // 「行还在缓冲里吗」只在真的需要区分时才算（DOM 命中是常见路径，不为它扫缓冲）。
    // 读**意图自己的 bufferId**：`readConvMsgs(convKey)` 会经视图指针解析（另一个写者
    // 在跳转过程中可能还没/不再指向目标），而意图自己记得它拥有哪个缓冲。
    const inBuffer = correction === null && !stale
      && (readConvMsgs(pending.bufferId) ?? []).some(m => m.id === anchor.id);
    // 「就位」= 这一趟量到它已经在本趟应该处的位置上（|修正| ≤ 1px）。
    // 跨会话时这只是**此刻看起来对** —— 目标行上方的行高还是估算值，测量一到就会被推翻，
    // 所以要连续两趟都就位才算**稳定**（见 anchorStability / 第八轮报障）。
    const settledNow = correction !== null && Math.abs(correction) <= 1;
    const stable = anchorStability(settledNow, pending.prevSettled);
    // 目标行这一帧既没渲染、也不在缓冲里。
    const absent = correction === null && !inBuffer;
    // 「还能往前翻吗」从**权威边界**读（意图自己的 buffer），不是渲染期投影、
    // 也不是环境指针：只要还能翻，就**不允许**断定行已消失（第九轮根因）。
    const canLoadMore = bufMgr.getWindowBounds(pending.bufferId).hasMore;
    const action = planIntentPass({
      priority: pending.priority,
      rendered: correction !== null,
      stale,
      stable,
      absent,
      canLoadMore,
    });
    // 没渲染出来 = 这一趟的几何信息不算数，下一趟重新开始积累。
    pending.prevSettled = correction !== null ? settledNow : null;

    // 停在某个具体位置 = 用户没有在跟最新输出：把视口 pin 住，贴底循环与流式气泡的高度
    // 变化都拽不走它（`prepend` 例外：布局补偿不是导航，不该改变视口归属）。
    if (mayChangeViewportOwner(pending.priority) && action !== 'release-bottom' && action !== 'release-hold') {
      pinChatScrollAway('intent');
    }

    switch (action) {
      case 'apply': {
        // `stable` 意味着它已经在本趟应该在的位置上（|修正| ≤ 1px），不需要再写。
        scrollDebug('intent:apply', { id: anchor.id, priority: pending.priority, correction });
        pendingRestoreRef.current = null;
        return true;
      }
      case 'refine': {
        // 渲染出来了、但位置还没稳定：现在校正一次（让用户先看到正确位置），
        // **并且继续重试**直到测量收敛 —— 这正是「闪一下正确的消息然后被推走」的解法。
        if (correction !== null && Math.abs(correction) > 1) el.scrollTop += correction;
        // 只记“真的挪了”的那些趟，避免 TTL 内的高频重试刷屏。
        if (correction !== null && Math.abs(correction) > 8) {
          scrollDebug('intent:refine', { id: anchor.id, priority: pending.priority, correction });
        }
        return false;
      }
      case 'release-bottom': {
        scrollDebug('intent:release-bottom', { id: anchor.id, priority: pending.priority });
        pendingRestoreRef.current = null;
        if (mayChangeViewportOwner(pending.priority)) resumeChatScrollFollow();
        el.scrollTop = el.scrollHeight;
        return true;
      }
      case 'release-hold': {
        // 释放但**视口不动**：`jump` 的目标行确实渲染不出来时，宁可停在原地并告警，
        // 也不谎报「这就是你要的地方」（那不但是另一种"什么都没发生"，还会把视口
        // 交还给贴底追加，把用户从他要看的地方拽走）。
        // 判定已经要求「缺席连续两趟成立且无加载在途」（planIntentPass），所以走到这里
        // 要么是 TTL 兜底、要么是真的翻遍了也找不到；把事实一并打出来，下次失败可归因。
        scrollDebug('intent:release-hold', {
          id: anchor.id,
          priority: pending.priority,
          stale,
          absent,
          canLoadMore,
          bufferId: pending.bufferId,
        });
        pendingRestoreRef.current = null;
        console.warn('[scroll-intent] 目标行始终没能渲染出来，放弃定位（视口保持在原地）', {
          priority: pending.priority, anchor,
        });
        return true;
      }
      default: {
        // 'keep'：这一帧还没渲染到它 —— 先把视口按虚拟表的**估算**挪过去（下一趟拿到
        // 真实几何后再精确校正），并让重试继续逼近。
        const index = visibleMessagesRef.current.findIndex(m => m.id === anchor.id);
        if (index >= 0) {
          const offset = chatVirtualizer.getOffsetForIndex(index, 'start');
          if (offset) el.scrollTop = offset[0] + anchor.delta;
        } else {
          // 行不在**已加载**的窗口里（典型：并发的重载把这一页挤掉了，目标暂时消失）。
          // 用唯一的定位器把它再取回来 —— `loadMore` 自己知道还有没有更早的历史，
          // 没有时同步返回 0；有 `loadMoreInflightRef` 去重，不会重复发请求。
          // 这就是「缓冲被替换后目标消失」的自愈路径，不需要新增机制。
          void loadMoreRef.current?.();
        }
        return false;
      }
    }
  }, [chatVirtualizer, gestureActive, pinChatScrollAway, resumeChatScrollFollow, readConvMsgs]);

  /**
   * Run the restore chain for the pending intent: a frame, then a widening set
   * of delays. Cheap and idempotent — every pass re-derives the target from the
   * anchor, so measurement drift is corrected instead of amplified.
   */
  const kickScrollRestore = useCallback(() => {
    const pending = pendingRestoreRef.current;
    if (!pending) return;
    const key = pending.key;
    cancelScrollRestore();
    const gen = restoreGenRef.current;
    // 一趟没落位就**续跑重试**（一条链路，不是六条）—— "目标行稍后才渲染出来"必然收敛，
    // 而"永远不满足的意图"也会在 TTL 到期时被释放（见 planIntentPass），
    // 不可能永远 pin 住视口。
    const retry = (delay: number) => {
      restoreTimersRef.current.push(setTimeout(() => {
        if (gen !== restoreGenRef.current) return;
        if (pendingRestoreRef.current?.key !== key) return;
        if (!applyScrollRestore(key)) retry(INTENT_RETRY_MS);
      }, delay));
    };
    const passes = [0, 60, 160, 320, 560, 900];
    passes.forEach((delay, i) => {
      const isLast = i === passes.length - 1;
      const run = () => {
        if (gen !== restoreGenRef.current) return;
        const settled = applyScrollRestore(key);
        if (!settled && isLast) retry(INTENT_RETRY_MS);
      };
      if (delay === 0) requestAnimationFrame(run);
      else restoreTimersRef.current.push(setTimeout(run, delay));
    });
  }, [applyScrollRestore, cancelScrollRestore]);

  /**
   * Point the next restore at `key`: the remembered position, or the bottom when
   * this process holds no record for the view (the product rule — and the only
   * thing that can happen after a restart, since the store is in-memory).
   */
  /**
   * Point the next restore at an explicit anchor. The ONE writer of
   * `pendingRestoreRef` — a view can never have two competing scroll intents.
   *
   * `priority` 决定谁赢：未满足的 `jump` 不被后续的 `restore` 覆盖（返回 false，
   * 在途意图保持不动）。见 lib/chatScrollRestore.ts#shouldAcceptRestoreIntent。
   */
  const scheduleScrollRestoreToAnchor = useCallback((
    key: string,
    anchor: ScrollAnchor,
    priority: ScrollIntentPriority = 'restore',
    /**
     * 这个意图指向的缓冲（session）。缺省用当前激活的缓冲 —— 调用方指向的就是「这个视图」。
     * 存下来是为了让后续判定只问**这一个缓冲**，不受环境指针（另一个写者）影响。
     */
    bufferId?: string,
  ): boolean => {
    if (!key) return false;
    const current = pendingRestoreRef.current;
    if (!shouldAcceptRestoreIntent(current, { key, priority })) return false;
    pendingRestoreRef.current = {
      key,
      bufferId: bufferId ?? activeBufferId(),
      anchor,
      at: performance.now(),
      priority,
      prevSettled: null,
    };
    // 排意图 = 这个视图的定位拥有视口：
    //   • 底锚点 → 交还贴底跟随（清掉上一个视图残留的用户接管，否则底意图会被
    //     bottomIntentYields 当场让位、谁也不动）；
    //   • 行锚点 → pin 住视口，来源 'intent'（意图链保有写入权；用户手势仍可把它
    //     改成 'user' 并让意图链下一趟让位）。
    if (priority !== 'prepend' && key === activeScrollKeyRef.current) {
      if (anchor.kind === 'bottom') resumeChatScrollFollow();
      else pinChatScrollAway('intent');
    }
    kickScrollRestore();
    return true;
  }, [activeBufferId, kickScrollRestore, resumeChatScrollFollow, pinChatScrollAway]);

  const scheduleScrollRestore = useCallback((key: string) => {
    if (!key) return;
    scheduleScrollRestoreToAnchor(key, chatScrollMemory.get(key) ?? { kind: 'bottom' });
  }, [scheduleScrollRestoreToAnchor]);

  /**
   * Debounced snapshot while the user scrolls. Switch paths capture exactly, but
   * paths that merely HIDE the transcript (Profile tab, page navigation) have no
   * such moment — and `display:none` clamps the container's scrollTop to 0, so
   * the anchor has to already be stored when that happens.
   */
  const noteScrollPosition = useCallback(() => {
    // Mid-restore positions are transient — recording them would overwrite the
    // anchor we are still driving towards.
    if (pendingRestoreRef.current) return;
    if (scrollCaptureTimerRef.current !== null) clearTimeout(scrollCaptureTimerRef.current);
    scrollCaptureTimerRef.current = setTimeout(() => {
      scrollCaptureTimerRef.current = null;
      rememberScrollPosition(activeScrollKeyRef.current);
    }, 200);
  }, [rememberScrollPosition]);

  // Latest render values, read by the restore chain (which runs out of band).
  visibleMessagesRef.current = visibleMessages;

  // On teardown: flush this view's position (the DOM is still mounted during a
  // layout-effect cleanup) and stop any timer from firing against a dead tree.
  useLayoutEffect(() => () => {
    rememberScrollPosition(activeScrollKeyRef.current);
    cancelScrollRestore();
    if (scrollCaptureTimerRef.current !== null) clearTimeout(scrollCaptureTimerRef.current);
  }, [rememberScrollPosition, cancelScrollRestore]);

  // ── Find in this conversation ────────────────────────────────────────────
  // 本地即时命中源：当前会话已加载的消息。SearchModal 的「聊天记录」分类
  // 用它做即时匹配（lib/chatSearch），服务端 FTS5 命中由 SearchModal 自己查。
  const chatSearchMessages = useMemo<ChatSearchableMessage[]>(
    () => visibleMessages.map(m => ({ id: m.id, text: m.text, segments: m.segments })),
    [visibleMessages],
  );

  /** Flash a message bubble so the user can see where the jump landed. */
  const flashMessageElement = useCallback((messageId: string) => {
    const flash = () => {
      const node = document.getElementById(`msg-${messageId}`);
      if (!node) return false;
      node.classList.remove('chat-find-hit');
      // Force reflow so repeated jumps to the same bubble re-trigger the animation.
      void node.offsetWidth;
      node.classList.add('chat-find-hit');
      window.setTimeout(() => node.classList.remove('chat-find-hit'), 1600);
      return true;
    };
    // The bubble may mount a frame or two after switching sessions / loading a page.
    let tries = 0;
    const tick = () => {
      if (flash()) return;
      if (tries++ >= 8) return;
      window.requestAnimationFrame(tick);
    };
    tick();
  }, []);

  /**
   * Jump to a specific message: make sure it is loaded, scroll the virtualizer to it,
   * and flash it. This is the SINGLE implementation of「跳到某条消息」—— toasts, links
   * and search hits all funnel through here so none of them can silently miss.
   */
  const jumpToMessage = useCallback(async (messageId: string, targetCreatedAt?: string) => {
    const seq = jumpBusySeqRef.current;
    const clearJumpBusy = () => { if (jumpBusySeqRef.current === seq) setJumpBusy(false); };
    // Claim the viewport BEFORE awaiting — this is an explicit user intent, so from
    // this instant nothing else may scroll this view. Without it, the restore intent
    // the session/agent switch scheduled (anchored at the BOTTOM, because this
    // process has never visited the target view) keeps re-scrolling to the bottom
    // while we page history in — it even re-arms the follow loop — and the jump loses.
    clearPendingScrollRestore();
    pinChatScrollAway('intent');

    const key = activeScrollKeyRef.current;
    const convKey = currentConvKeyRef.current;
    // fast path：目标已在**权威缓冲**里（同会话 ⌘F / 通知深链命中）→ 不取数、不安装。
    const inBuffer = () => (readConvMsgs(convKey) ?? []).some((m) => m.id === messageId);
    // 跨会话：跳转**自带取数**（lib/jumpWindow.ts）—— 从最新往更早逐页取到目标为止，
    // 再把这一整窗口一次性安装。刻意**不再**复用滚动用的增量翻页 `loadMore`：那条通道的
    // 翻页闸门默认值 / 全局在途去重 / 「视图已变则丢弃整页」三种状态都会被别人改写，
    // 而且它们**都以「返回 0」表达** —— 调用方无法区分「到底了 / 这页被丢弃 /
    // 我加入了别人的请求」。这正是「同一会话内搜正常、跨会话多试几次就坏」的来源（第九轮报障）。
    let loaded = inBuffer();
    if (!loaded && key) {
      const sid = bufMgr.getActiveSession(convKey) ?? convKey;
      const page = await collectJumpWindow({
        targetId: messageId,
        has: inBuffer,
        targetCreatedAt,
        fetchPage: async (before) => {
          if (!sid || sid === NEW_CHAT_PLACEHOLDER_ID) return { messages: [], hasMore: false };
          const r = await api.sessions.getMessages(sid, 50, before);
          return { messages: r.messages, hasMore: r.hasMore };
        },
      });
      // 安装前先裁到显示上限并**保证目标仍在**（见 trimJumpWindow）：`updateMessages`
      // 的 `slice(-MAX_MESSAGES)` 保留最新、丢掉最旧，而深历史跳转的目标恰在最旧一端。
      const kept = trimJumpWindow(page.messages, messageId);
      if (kept.length > 0) {
        writeConvMsgs(convKey, kept.map(dbMsgToChat), sid);
        writeWindowBounds(sid, {
          hasMore: page.hasMore,
          oldestCursor: kept[0] ? new Date(kept[0].createdAt).toISOString() : null,
        });
      }
      loaded = page.found || inBuffer();
      scrollDebug('jump:collected', {
        messageId, found: page.found, kept: kept.length, exhausted: page.exhausted,
      });
    }
    scrollDebug('jump:located', { messageId, loaded, key, nowKey: activeScrollKeyRef.current });
    // The user clicked another result / switched view while we were paging: that
    // newer intent owns the viewport now.
    if (key && activeScrollKeyRef.current !== key) { clearJumpBusy(); return; }

    if (loaded && key) {
      // A「jump」IS a scroll anchor pointed at one message — hand it to the ONE
      // restore mechanism instead of a second, competing scroll path. It pins away
      // from the follow loop, re-asserts while lazily-measured rows settle, and
      // self-cancels. `priority: 'jump'` also makes it immune to the `restore`
      // intents that switchSession / the agent-switch effect queue for the SAME
      // view — otherwise one of them lands after us and drags the view to bottom.
      //
      // Deliberately NOT chatVirtualizer.measure() + scrollToIndex(): measure()
      // resets every cached row size (see the note above the virtualizer) and
      // scrollToIndex() arms virtual-core's own uncancellable reconcile loop, which
      // would then fight the user's next gesture.
      scheduleScrollRestoreToAnchor(key, gotoAnchor(messageId), 'jump', activeBufferId());
      scrollDebug('jump:scheduled', { messageId, key });
      flashMessageElement(messageId);
      clearJumpBusy();
      return;
    }
    // 目标没能加载进来（历史被裁剪 / 该 id 不在这个会话 / 已到分页上界）：
    // 不要把「被 pin 住、停在半空」的视口留给用户 —— 那正是「点了结果什么都没发生 /
    // 连消息都没加载出来」。交还给贴底跟随，至少让他看到最新输出。
    if (key) {
      scrollDebug('jump:fallback-bottom', { messageId, key });
      console.warn('[jump] target message not loaded — falling back to the bottom', { messageId });
      resumeChatScrollFollow();
      scrollChatToBottom('instant');
    }
    clearJumpBusy();
  }, [clearPendingScrollRestore, pinChatScrollAway, scheduleScrollRestoreToAnchor, flashMessageElement, readConvMsgs, bufMgr, writeConvMsgs, writeWindowBounds, resumeChatScrollFollow, scrollChatToBottom]);

  const jumpToMessageById = useCallback((messageId: string) => {
    void jumpToMessage(messageId);
  }, [jumpToMessage]);

  /**
   * 点击轮次轨：先做一段短促的平滑滚动到该轮起点（looks 像「丝滑切换」），
   * 落位后交给「跳到某条消息」那条滚动意图（jumpToMessage）按真实行高收敛正位。
   * 动画期间：pin 住视口（贴底循环/流式增长不得拽走），并标 programmatic；
   * 用户中途自己滚了（gestureActive）就立刻让位。
   */
  const turnScrollRafRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (turnScrollRafRef.current !== null) cancelAnimationFrame(turnScrollRafRef.current);
  }, []);
  const onSelectTurn = useCallback((turn: ChatTurn) => {
    const el = chatScrollRef.current;
    const key = activeScrollKeyRef.current;
    if (!el || !key) return;
    if (turnScrollRafRef.current !== null) {
      cancelAnimationFrame(turnScrollRafRef.current);
      turnScrollRafRef.current = null;
    }
    const index = visibleMessagesRef.current.findIndex(m => m.id === turn.anchorMessageId);
    const off = index >= 0 ? chatVirtualizer.getOffsetForIndex(index, 'start') : undefined;
    if (!off) { void jumpToMessage(turn.anchorMessageId); return; }
    // 与 gotoAnchor 同口径：行顶落在视口内缩 inset 处。
    const targetTop = Math.max(0, off[0] + gotoAnchor(turn.anchorMessageId).delta);
    clearPendingScrollRestore();
    pinChatScrollAway('intent');
    const startTop = el.scrollTop;
    const dist = targetTop - startTop;
    if (Math.abs(dist) < 4) { void jumpToMessage(turn.anchorMessageId); return; }
    const duration = Math.min(320, Math.max(140, Math.sqrt(Math.abs(dist)) * 8));
    const t0 = performance.now();
    isProgrammaticScrollRef.current = true;
    const step = (now: number) => {
      turnScrollRafRef.current = null;
      if (gestureActive()) { // 用户中途自己滚了 → 让位，不抢
        isProgrammaticScrollRef.current = false;
        return;
      }
      const p = Math.min(1, (now - t0) / duration);
      const eased = 1 - (1 - p) ** 3;
      el.scrollTop = startTop + dist * eased;
      if (p < 1) {
        turnScrollRafRef.current = window.requestAnimationFrame(step);
        return;
      }
      isProgrammaticScrollRef.current = false;
      void jumpToMessage(turn.anchorMessageId);
    };
    turnScrollRafRef.current = window.requestAnimationFrame(step);
  }, [chatVirtualizer, clearPendingScrollRestore, gestureActive, jumpToMessage, pinChatScrollAway]);

  // 遮罩超过 20s 自动收起：pendingFocus 的等待条件（会话列表未到等）可能永远
  // 不满足，不能让转圈永久挂在页面上。
  useEffect(() => {
    if (!jumpBusy) return;
    const timer = window.setTimeout(() => setJumpBusy(false), 20_000);
    return () => window.clearTimeout(timer);
  }, [jumpBusy]);

  // （search-bridge 的注册在 handleFindServerResultClick 之后——服务端命中要走
  // 它的分阶段跳转，跨 agent / 跨会话才落得准；见下方 effect。）

  // Cmd+F (Mac) / Ctrl+F (Win/Linux) opens find-in-conversation while the chat
  // tab is showing — the convention in every chat client, and the only
  // discoverable entry point on mobile. Native browser find is not useful
  // inside the Electron shell here.
  // NOTE: on macOS, Ctrl+F is the native "cursor forward" shortcut, so only
  // ⌘F is hijacked there; Ctrl+F falls through to the platform default.
  useEffect(() => {
    if (mainTab !== 'chat' || previewMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'f') return;
      if (e.altKey || e.shiftKey) return;
      const isFindShortcut = isMac ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);
      if (!isFindShortcut) return;
      e.preventDefault();
      dispatchSearchOpen('messages');
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [mainTab, previewMode, isMac]);

  // ── Preserve scroll position across page-level navigation ──
  // PageSlot now uses visibility:hidden + position:absolute instead of
  // display:none, so the scroll container keeps its dimensions and scrollTop.
  // No save/restore logic needed — the browser preserves scroll position natively.
  const isActiveRef = useRef(isActive);
  useEffect(() => { isActiveRef.current = isActive; }, [isActive]);

  // Snap to bottom after message DOM updates, but only if user hasn't scrolled up.
  // Do NOT depend on `activities` — activity ticks during streaming would force
  // repeated scrollToBottom and fight the user / expand-anchor.
  useLayoutEffect(() => {
    // ⓪ 刚插入了一页更早的历史：把视口按「上方新增的高度」平移，并在**绘制前**让
    //    虚拟表重读偏移量。这是「向上翻页=布局补偿」的**唯一**执行点（不再走滚动意图）。
    //
    //    为什么必须在这里（layout effect）而不是 rAF/定时器里：layout effect 在 DOM
    //    提交后、**浏览器绘制前**同步跑；写 scrollTop + 派发一次原生 scroll 事件
    //    （virtual-core 的 observeElementOffset 会同步更新它自己的 scrollOffset 并
    //    notify → React 在本次 commit 内把渲染范围一起推到新位置），于是渲染范围与
    //    scrollTop 同帧前进 —— 既没有「先跳到估算位置再收敛」的突变，也不会出现
    //    「scrollTop 已远走、渲染范围还在原地」导致视口落空的一帧。
    //    （放在 rAF 里跑就会晚一拍：那一帧的错误位置会被真的画出来。）
    const pp = pendingPrependRef.current;
    if (pp) {
      pendingPrependRef.current = null;
      // 有未满足的 `jump` 意图时，视口由它独占驱动 —— 布局补偿让位（跳转自己的翻页
      // 不能被这次平移拽走）。其余情况（用户上滑加载历史）都由这里补。
      if (!pendingRestoreRef.current && pp.key === activeScrollKeyRef.current) {
        const el = chatScrollRef.current;
        const delta = el ? el.scrollHeight - pp.scrollHeight : 0;
        if (el && delta > 0) {
          el.scrollTop += delta;
          // 这是一次**布局补偿**产生的写入，不是用户行为：标 programmatic 让
          // decideScrollFollow 不把它当成「用户向下滑到底」的证据（否则在「刚
          // 好可滚」的短列表里，一次翻页补偿就可能把接管态误 resume 回贴底）。
          const prevProgrammatic = isProgrammaticScrollRef.current;
          isProgrammaticScrollRef.current = true;
          el.dispatchEvent(new Event('scroll'));
          isProgrammaticScrollRef.current = prevProgrammatic;
        }
      }
    }
    // Fresh content (a prepended page, a streamed chunk, a loaded transcript) means
    // every row was re-measured — re-assert the pending intent against the new
    // layout. The old `scrollToIndex(newCount)` branch was a second scroll writer
    // that ignored intents entirely and armed virtual-core's own reconcile loop.
    if (pendingRestoreRef.current) {
      kickScrollRestore();
      return;
    }
    if (!isActiveRef.current) return;
    if (!mayFollow()) return;
    // Expanding/collapsing a tool row temporarily owns scroll anchoring —
    // don't yank back to bottom while that suppression window is open.
    if (isVirtualScrollAdjustSuppressed()) return;
    scrollChatToBottom();
  }, [messages, scrollChatToBottom, mayFollow, kickScrollRestore]);

  const prevMainTabRef = useRef(mainTab);
  useEffect(() => {
    const wasProfile = prevMainTabRef.current !== 'chat';
    prevMainTabRef.current = mainTab;
    // Returning to the chat tab: the message list is virtualized inside a
    // container that was `display:none` while off-tab, so the virtualizer's
    // scroll element measured 0px and its visible range stayed pinned near the
    // top. A streaming message appended while we were away therefore sits
    // outside the rendered range and looks like it "disappeared". Re-scroll to
    // the bottom across several frames so the virtualizer re-measures the now
    // visible container and brings the in-progress message back into view.
    // Only reclaim the viewport if the user was already following the latest
    // output — don't override a deliberate scroll-away while streaming.
    if (mainTab === 'chat' && wasProfile) {
      // Coming back to the transcript: it was display:none while off-tab, which
      // clamps the container's scrollTop to 0 — so the browser cannot preserve
      // the position for us here. The remembered anchor is what puts the user
      // back where they were (bottom when they left it at the bottom).
      scheduleScrollRestore(activeScrollKeyRef.current);
    }
  }, [mainTab, sending, scrollChatToBottom, mayFollow, scheduleScrollRestore]);

  // 右侧栏（chatRightReserve）开/关导致聊天区宽度变化：若用户本就在底部，
  // 重新贴底，避免因宽度变化导致内容上下跳动。
  const prevChatRightReserveRef = useRef(chatRightReserve);
  useEffect(() => {
    if (prevChatRightReserveRef.current === chatRightReserve) return;
    prevChatRightReserveRef.current = chatRightReserve;
    if (mainTab !== 'chat') return;
    if (visibleMessages.length === 0 || sending || loadingChat) return;
    if (!mayFollow()) return;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const raf = requestAnimationFrame(() => scrollChatToBottom('instant'));
    for (const delay of [60, 160, 320]) {
      timers.push(setTimeout(() => scrollChatToBottom('instant'), delay));
    }
    return () => { cancelAnimationFrame(raf); for (const t of timers) clearTimeout(t); };
  }, [chatRightReserve, mainTab, visibleMessages.length, sending, loadingChat, scrollChatToBottom, mayFollow]);

  // Load channel messages from DB → store in buffer + update display
  // `quiet` skips the loading spinner — used by the WS reconnect catch-up so
  // a background refetch does not flash loading UI over an already-visible chat.
  const loadChannelMessages = useCallback(async (channel: string, bufferKey?: string, opts?: { quiet?: boolean }) => {
    const key = bufferKey ?? `ch:${channel}`;
    if (!opts?.quiet && currentConvKeyRef.current === key) setLoadingChat(true);
    try {
      const result = await api.channels.getMessages(channel, 50);
      const msgs = result.messages.map(m => channelMsgToChat(m, authUser?.id));
      writeConvMsgs(key, msgs, { conv: true });
      // 边界与内容同一个 key、同一个写者（channel/dm 没有会话概念 → buffer id 就是 convKey）。
      writeWindowBounds(key, {
        hasMore: result.hasMore,
        oldestCursor: result.messages[0] ? new Date(result.messages[0].createdAt).toISOString() : null,
      });
    } catch {
      writeConvMsgs(key, [], { conv: true });
    } finally {
      if (!opts?.quiet && currentConvKeyRef.current === key) setLoadingChat(false);
    }
  }, [writeWindowBounds]);

  // Load sessions list for agent (paginated — History panel loads 20 at a time)
  const loadSessions = useCallback(async (agentId: string) => {
    if (!agentId) { setSessions([]); setSessionsTotal(0); setSessionsPage(1); setSessionsHasMore(false); setSessionsLoading(false); return []; }
    setSessionsLoading(true);
    try {
      const res = await api.sessions.listByAgent(agentId, 20, 1);
      setSessions(res.sessions);
      setSessionsTotal(res.total ?? res.sessions.length);
      setSessionsPage(res.page ?? 1);
      setSessionsHasMore(!!res.hasMore);
      return res.sessions;
    } catch { setSessions([]); setSessionsTotal(0); setSessionsPage(1); setSessionsHasMore(false); return []; }
    finally { setSessionsLoading(false); }
  }, []);

  // ── useChatStream: streaming orchestration extracted into a hook ──────────
  // Team.tsx owns ALL app state; the hook ONLY borrows it via ctx + stateRef.
  const streamVolatileRef = useRef<ChatStreamVolatileState>({
    chatContext: [], input: '', pendingImages: [],
    chatMode, selectedAgent, activeSessionId,
    activeDmUserId, authUser, activeChannel,
    groupChats, agents, humans, sending,
    chatReplyTo: null,
  });
  streamVolatileRef.current = {
    chatContext, input, pendingImages,
    chatMode, selectedAgent, activeSessionId,
    activeDmUserId, authUser, activeChannel,
    groupChats, agents, humans, sending,
    chatReplyTo,
  };
  const chatStream = useChatStream({
    stateRef: streamVolatileRef,
    actBuffers, activeSessionBuffer, readConvMsgs, readSessionMsgs, currentConvKeyRef,
    updateConvMsgs, updateConvMsgsRaf, appendConvActivity,
    beginStream, endStream, abortStream, clearStreamSession, setStreamSession, getStreamSession,
    setActiveSession,
    incrementSending, decrementSending, loadAndDisplay,
    sessionSwitchSeqRef,
    setSending, setActivities, setInput, setChatContext, setPendingImages,
    setMentionDropdown, setChatReplyTo, setActiveSessionId, setStoredActiveSession,
    setOpenSessionTabs, setSessions, setLoadingChat, setWindowBounds: writeWindowBounds,
    makeConvKey, makeDmChannel, addRecentMsgId, resumeChatScrollFollow, loadSessions,
    t,
  });
  const { send: hookSend, stopSending, tryReattachActiveStream, loadSessionMessages } = chatStream;
  sendRef.current = hookSend;

  /**
   * The composer's submit path (Enter key + Send button).
   *
   * The snap is armed *before* the send starts, so by the time the optimistic
   * bubble and the agent's reply land the viewport is already following and the
   * state that used to swallow the scroll has been cleared.
   */
  const sendFromComposer = useCallback(() => {
    snapChatToBottomForNewTurn();
    void hookSend();
  }, [snapChatToBottomForNewTurn, hookSend]);

  // Load session messages from DB — phase-aware via ConversationBufferManager.
  // (loadSessionMessages moved into useChatStream hook — see above)

  // (tryReattachActiveStream moved into useChatStream hook)

  // Returning to Team after visiting another page: reattach if a generation is
  // still running (SSE may have been killed while the tab was hidden).
  //
  // The callback is held in a ref on purpose: it used to sit in the deps array
  // while its own identity was unstable, so this effect re-fired on EVERY
  // render. Combined with the unconditional stream-membership bump inside
  // clearStreamSession that produced an infinite render loop (~120/s, no DOM
  // change, 100%+ CPU) exactly while the UI was idle. Depend only on real keys.
  const reattachRef = useRef(tryReattachActiveStream);
  reattachRef.current = tryReattachActiveStream;
  // 存活性权威的 revision：写入本依赖后，任何「这个会话在跑」的权威变化都会
  // 重新触发下面的接管 —— 这是「权威 → 内容恢复」的那条边。
  //
  // 没有它时，reattach 只在 `activeSessionId` 等**视图 key** 变化时尝试一次；
  // 而新接入的客户端恰恰是「视图 key 先恢复、权威后到」，那一次性尝试会在
  // isStreaming 仍为 false 时白跑，之后权威到货也无人在听 → 内容始终不出现。
  const streamRevision = useSessionStreamRevision();
  useEffect(() => {
    if (!isActive || previewMode || chatMode !== 'direct' || !selectedAgent) return;
    const sid = activeSessionId;
    if (!sid || sid === NEW_CHAT_PLACEHOLDER_ID) return;
    // 只在权威明确说「这个会话正在输出」时接管。未在输出就什么都不做
    // （不引入任何本地派生量）；tryReattachActiveStream 自身已带冷却节流，
    // 且本地已在该会话上消费时会直接早退，所以这里是幂等的。
    if (!sessionStreamState.isStreaming(sid)) return;
    void reattachRef.current(selectedAgent, sid, currentConvKeyRef.current);
  }, [isActive, previewMode, chatMode, selectedAgent, activeSessionId, streamRevision]);

  // ── Content recovery on visibility resume (P1: mobile sleep / app switch) ──
  // The reattach effect above only takes over while the session is STILL
  // streaming. When the browser sleeps mid-turn and the agent FINISHES while
  // away, the authority flips to streaming:false on wake — reattach's gate
  // skips, and nothing pulls the now-persisted reply from the DB into the
  // display (during streaming, DB loads write to cache only). The user then
  // sees only their own sent message until they manually leave and re-enter
  // the conversation (switchSession → loadSessionMessages). Close that gap
  // with the same phase-aware recovery a session switch uses: a DB soft-refresh
  // (never clobbers a live bubble — cache-only while streaming) then an
  // authoritative reattach (cooldown-throttled, idempotent). The listener is
  // registered once; the ref carries the freshest closure so resume always
  // reads the current session/agent, not a stale render snapshot.
  const resumeRecoveryRef = useRef<() => void>(() => {});
  resumeRecoveryRef.current = () => {
    const sid = resumeRecoveryTarget({
      isActive, previewMode, chatMode, selectedAgent, activeSessionId,
      placeholderId: NEW_CHAT_PLACEHOLDER_ID,
    });
    if (!sid || !selectedAgent) return;
    const key = currentConvKeyRef.current;
    void loadSessionMessages(sid, key).then(() => {
      void tryReattachActiveStream(selectedAgent, sid, key);
    });
  };
  useEffect(() => {
    const onResume = () => {
      if (document.visibilityState === 'visible') resumeRecoveryRef.current();
    };
    document.addEventListener('visibilitychange', onResume);
    // pageshow also covers bfcache restoration (mobile Safari back/forward
    // cache), where visibilitychange alone may not fire.
    window.addEventListener('pageshow', onResume);
    return () => {
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('pageshow', onResume);
    };
  }, []);

  // Load older sessions (append to the list) — History panel "load more"
  const loadMoreSessions = useCallback(async () => {
    if (sessionsLoadingMore || !selectedAgent || !sessionsHasMore) return;
    setSessionsLoadingMore(true);
    const nextPage = sessionsPage + 1;
    const agentId = selectedAgent;
    try {
      const res = await api.sessions.listByAgent(agentId, 20, nextPage);
      setSessions(prev => {
        const seen = new Set(prev.map(s => s.id));
        const merged = [...prev, ...res.sessions.filter(s => !seen.has(s.id))];
        setSessionsTotal(res.total ?? merged.length);
        return merged;
      });
      setSessionsPage(nextPage);
      setSessionsHasMore(!!res.hasMore);
    } catch { /* keep current state */ }
    setSessionsLoadingMore(false);
  }, [sessionsLoadingMore, sessionsHasMore, sessionsPage, selectedAgent]);

  // Rename a session (inline in the History panel)
  const startRenameSession = useCallback((s: ChatSessionInfo) => {
    setRenamingSessionId(s.id);
    setRenamingDraft((s.isMain ? '' : s.title) || '');
  }, []);
  const cancelRenameSession = useCallback(() => {
    setRenamingSessionId(null);
    setRenamingDraft('');
  }, []);
  const submitRenameSession = useCallback(async (s: ChatSessionInfo) => {
    const title = renamingDraft.trim();
    if (!title) { cancelRenameSession(); return; }
    try {
      const res = await api.sessions.renameTitle(s.id, title);
      const newTitle = res?.session?.title ?? title;
      setSessions(prev => prev.map(x => x.id === s.id ? { ...x, title: newTitle } : x));
      // Keep any open session tab in sync
      setOpenSessionTabs(prev => prev.map(x => x.id === s.id ? { ...x, title: newTitle } : x));
    } catch { /* best effort */ }
    cancelRenameSession();
  }, [renamingDraft, cancelRenameSession]);

  // Load more (pagination) — keeps the viewport still by re-anchoring the row at
  // the viewport top (see the anchor capture inside).
  // Returns the number of newly loaded messages (0 = nothing more / busy / the view
  // moved on). NOTE: 0 is overloaded here (three different facts); that is exactly why
  // 「跳到某条消息」no longer goes through this channel — see lib/jumpWindow.ts.
  const loadMore = useCallback(async (): Promise<number> => {
    // Join an in-flight page rather than launching a second one. Callers page
    // sequentially; without this, a second call would see the
    // stale closure (`loadingMore === false`) and fire a duplicate request.
    if (loadMoreInflightRef.current) return loadMoreInflightRef.current;
    // 权威指针（**不是** React state —— 见第五轮的教训）：请求、缓冲写入、窗口边界三者
    // 必须落在**同一个** buffer 上。`activeSessionId` 在切换后的那一拍还是旧值，用它会让
    // 这一页翻到别的会话、却把游标记在当前视图名下。
    const convKey = currentConvKeyRef.current;
    const bufId = bufMgr.getActiveSession(convKey) ?? convKey;
    // 翻页闸门与游标**只读权威边界存储**（per-buffer，见 ConversationBufferManager#WindowBounds）。
    // 第六轮报障根因：这两个值原是全局 ref，**任何**会话的加载都会覆盖当前视图的边界 ——
    // 换 Agent 的背景 soft-refresh 与导航自己的加载并发，谁最后完成谁写边界；目标还没加载
    // 进来，而闸门读到别人的 `hasMore=false` / `oldestCursor=null` → 一次都不翻 →
    // 判定「目标加载失败」→ 回到底部（"直接显示该会话最新消息"）。
    const bounds = bufMgr.getWindowBounds(bufId);
    const cursor = bounds.oldestCursor;
    if (!bounds.hasMore || !cursor) return 0;
    // 直切到「本进程没见过」的会话时，指针可能还是新建会话的占位 id —— 那不是可查询的会话。
    const sessionIdForRequest = bufId && bufId !== NEW_CHAT_PLACEHOLDER_ID ? bufId : null;

    const run = async (): Promise<number> => {
      setLoadingMore(true);
      try {
        // 这一页是给「哪个视图」翻的 —— 记下身份，写回前要重新校验。
        const viewKeyAtRequest = activeScrollKeyRef.current;
        let newMsgs: ChatMsg[] = [];
        let more = false;
        let oldestOf: string | null = null;
        if (chatMode === 'channel' || chatMode === 'dm') {
          const channelName = chatMode === 'dm' ? makeDmChannel(authUser?.id ?? '', activeDmUserId) : activeChannel;
          const result = await api.channels.getMessages(channelName, 50, cursor);
          newMsgs = result.messages.map(m => channelMsgToChat(m, authUser?.id));
          more = result.hasMore;
          oldestOf = result.messages[0] ? new Date(result.messages[0].createdAt).toISOString() : null;
        } else if (sessionIdForRequest) {
          const result = await api.sessions.getMessages(sessionIdForRequest, 50, cursor);
          newMsgs = result.messages.map(dbMsgToChat);
          more = result.hasMore;
          oldestOf = result.messages[0] ? new Date(result.messages[0].createdAt).toISOString() : null;
        } else {
          return 0;
        }
        if (newMsgs.length === 0) {
          // 服务端说没有更早的了（或返回空页）：把这个 buffer 的边界写成「到头了」。
          // 游标保持原值 —— 没有拿到任何消息，就不能凭空前进。
          writeWindowBounds(bufId, { hasMore: more, oldestCursor: cursor });
          return 0;
        }
        // 请求在途时用户切了会话/Agent：这一页不再属于当前视图。若照写，它会与
        // **另一个**会话的缓冲合并成一份谁都不认识的混合记录（同一个事实两个写者）。
        if (currentConvKeyRef.current !== convKey || activeScrollKeyRef.current !== viewKeyAtRequest) {
          return 0;
        }
        // 「向上翻页必须保持视口不动」是一个**布局补偿**，不是导航：视口只需按
        // 「插入到上方的这段高度」平移。于是这里记的只是**翻页前的滚动内容高度**，
        // 插入后由 message 布局 effect 在**绘制前**补上差值（pendingPrependRef）。
        // 必须在改动前采集（此刻 DOM 还是旧内容）。
        //
        // 刻意【不】走滚动意图（原来是把「视口顶部那一行」当 anchor 交给意图机制）：
        //   ① 目标行在视口**外**，量不到 → 只能退回虚拟表的**估算**偏移，一次性硬跳
        //      几万像素，再靠重试链收敛 → 用户看到位置突变、并出现「视口落空」的一帧；
        //   ② 意图在 rAF/定时器里跑（绘制之后），第一帧的错误位置会被真的画出来。
        // 同理刻意不用 `chatVirtualizer.scrollToIndex/scrollToOffset`：它们会点亮
        // virtual-core 内部一个 ≤5s、**不可取消**的 rAF reconcile 循环
        // （scrollState/reconcileScroll），之后任何行高变化都会重新推视口。
        const scrollEl = chatScrollRef.current;
        const prependScrollHeight = scrollEl ? scrollEl.scrollHeight : null;
        // Write the AUTHORITATIVE buffer FIRST (synchronously), then the display.
        // Order matters: the pagination gate/cursor and any reader of this buffer
        // must see the page the moment this function reports it added, while a
        // 侧效应型的 updater 形式只会在 render 期间执行。
        const prev = readConvMsgs(convKey) ?? [];
        // 按 id 去重再拼接：缓冲可能已经含这一页（上次翻到更深处、这次又用新游标翻回来），
        // 重复行会在虚拟表里出现同 key 的两行、也会让 `has()` 之外的一切都偏移。
        const seen = new Set(newMsgs.map(m => m.id));
        let combined = [...newMsgs, ...prev.filter(m => !seen.has(m.id))];
        if (combined.length > 500) combined = combined.slice(-500);
        writeConvMsgs(convKey, combined, bufId);
        // 边界与内容**同时**前进（同一个 key、同一个写者）：这一页已经进了缓冲，
        // 游标才允许前移。反之（上面被丢弃的那一页）一律不动边界。
        writeWindowBounds(bufId, { hasMore: more, oldestCursor: oldestOf });
        if (prependScrollHeight !== null) {
          // 布局补偿的唯一执行点：message 布局 effect 的 prepend 分支（绘制前）。
          // 若此刻有未满足的 `jump` 意图在驱动视口，那一支会让位给意图（见下）。
          pendingPrependRef.current = { key: activeScrollKeyRef.current, scrollHeight: prependScrollHeight };
        }
        return newMsgs.length;
      } catch {
        return 0;
      } finally {
        setLoadingMore(false);
      }
    };

    const inflight = run();
    loadMoreInflightRef.current = inflight;
    try {
      return await inflight;
    } finally {
      loadMoreInflightRef.current = null;
    }
  }, [chatMode, activeChannel, authUser?.id, activeDmUserId, readConvMsgs, writeConvMsgs, bufMgr, writeWindowBounds]);

  loadMoreRef.current = loadMore;

  // Auto-load earlier messages when user scrolls near the top.
  // Uses a React onScroll handler instead of addEventListener so it works
  // on mobile where the chat container is conditionally mounted.
  const scrollTickingRef = useRef(false);
  const handleChatScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    // Keep the per-view scroll memory warm (coalesced internally).
    noteScrollPosition();
    if (scrollTickingRef.current) return;
    scrollTickingRef.current = true;
    requestAnimationFrame(() => {
      scrollTickingRef.current = false;
      if ((e.target as HTMLDivElement).scrollTop < 100) {
        loadMoreRef.current?.();
      }
    });
  }, []);

  // When mode/target changes: switch to the new conversation's buffer.
  // If the new conv is already streaming or has buffered messages, show them immediately.
  // Otherwise load from DB.
  useEffect(() => {
    if (previewMode) return;
    const newKey = makeConvKey(chatMode, selectedAgent, activeChannel, activeDmUserId);
    const prevKey = currentConvKeyRef.current;
    currentConvKeyRef.current = newKey;

    // Save current session tabs & active session before switching away
    if (prevKey && prevKey !== newKey) {
      sessionTabsBuffer.set(prevKey, openSessionTabs);
      // 记下"离开时看的是哪个会话"。必须走 setActiveSession（而非直写指针）——
      // 指针的写入路径只有一条，见 ConversationBufferManager 的模型说明。
      // 只有「会话态视图」（direct 的某个 session tab）才谈得上「离开时在看哪个会话」。
      // `ch:*` / `dm:*` 没有会话概念：切离群聊时 `activeSessionId` 还是上一个 direct 会话的
      // id，把它钉到频道 key 上会让之后每一条群聊写入落进那个 agent 的私聊 buffer ——
      // 也就是「我发到群里的消息出现在与 agent 的主会话里」（且刷新即消失）。
      if (activeSessionId && isSessionScopedConvKey(prevKey)) setActiveSession(prevKey, activeSessionId);
      // …and where the user actually was in it, per session tab. The transcript
      // of the outgoing view is still on screen at this point, so the anchor is
      // exact (see lib/chatScrollRestore.ts).
      rememberScrollPosition(scrollMemoryKey(prevKey, activeSessionId));
    }
    // Snap to bottom when entering a NEW conversation (or first mount)
    if (prevKey !== newKey) {
      resumeChatScrollFollow();
      setShowScrollBtn(false);
      newMsgCountRef.current = 0;
      setNewMsgCount(0);
      // A different conversation means a different transcript — the search
      // bridge re-registers with the new session's messages on the next paint.
    }

    // Restore displayed state from this conv's buffer
    const bufferedMsgs = readConvMsgs(newKey);
    // Restore or reset session tabs for the new agent
    const savedTabs = sessionTabsBuffer.get(newKey);
    // 会话身份必须能从**持久化**来源恢复，不能只靠内存 buffer。
    //
    // 内存 buffer 在新窗口 / 新标签页里天然是空的，而 `savedActiveSession` 是下面
    // 三条恢复路径共同的守卫（`changeActiveSession` / 软刷新 / reattach）。它一旦为
    // undefined，三条路径会**同时静默跳过**：会话身份不恢复、`openSessionTabs` 被置空、
    // 兜底对账因此也早退 —— 新接入的客户端于是只剩 localStorage 缓存可画，
    // 表现为「看得到历史，看不到正在输出的那一轮」。
    // `markus_active_session_<agent>` 本来就是为此持久化的，这里把它接成兜底。
    const savedActiveSession = activeSessionBuffer.get(newKey)
      ?? (selectedAgent ? getStoredActiveSession(selectedAgent) ?? undefined : undefined);
    // For direct mode, sending state is only relevant if the stream belongs
    // to the session we're switching TO. Otherwise a stream in session A
    // would incorrectly cause session B to appear as "streaming".
    //
    // 判据只认**权威**（服务端镜像）：membership 登记簿回答的是「我这条传输还连着吗」，
    // 不是「这一轮结束了没有」（传输结束 ≠ 回合结束）。拿登记簿回答存活性，切 tab 时
    // 就会把正在输出的会话画成已结束、把已结束的画成在跑 —— 与 send 路径同一个误用。
    const targetSession = savedActiveSession ?? activeSessionId;
    const isSendingNow = chatMode !== 'direct'
      ? isSendingFor(newKey)
      : sessionStreamState.isStreaming(targetSession);

    // Activities are keyed by session, not convKey
    const actBufKey = targetSession ?? newKey;
    const bufferedActs = actBuffers.get(actBufKey) ?? [];
    setActivities(isSendingNow ? bufferedActs : []);
    setSending(isSendingNow);

    // Always reload sessions list for direct mode so History panel stays accurate
    if (chatMode === 'direct' && selectedAgent) {
      loadSessions(selectedAgent);
    }
    if (savedTabs && savedTabs.length > 0) {
      setOpenSessionTabs(savedTabs);
    }
    // If no saved tabs, we'll populate from DB below for direct mode
    setShowSessions(false);

    // 导航在途（搜索结果 / ⌘F / 通知深链）：**它拥有「这个视图看哪个会话 + 加载什么」**。
    // 判据与另一条分支共用 `navigationOwnsSessionChoice`（唯一执行点）——
    // 否则同一视图会有两个加载在途：一个属于导航要去的会话，一个属于"上次离开时的会话"，
    // 而它们的完成顺序是不确定的（"第一次正常、多试几次才坏"就是这么来的）。
    const navOwnsView = navigationOwnsSessionChoice(pendingFocusRef.current, {
      chatMode, agentId: selectedAgent,
    });
    // Empty in-memory buffers must NOT skip the DB load — a prior race can leave
    // `[]` in the map and make history look "missing" until a full page refresh.
    const hasBufferedContent = bufferedMsgs !== undefined && bufferedMsgs.length > 0;

    if (hasBufferedContent) {
      // Already have content (possibly mid-stream) — show immediately, then soft-refresh
      if (!isSendingNow) bufMgr.completeLoad(newKey);
      setLoadingChat(false);
      setDisplayFromBuffer(newKey);
      if (savedActiveSession !== undefined) {
        changeActiveSession(newKey, savedActiveSession);
        scheduleScrollRestore(scrollMemoryKey(newKey, savedActiveSession));
      }
      if (!savedTabs || savedTabs.length === 0) setOpenSessionTabs([]);
      // Refresh from server in background to catch anything we missed while away
      if (chatMode === 'channel' || chatMode === 'dm') {
        const channelName = chatMode === 'dm'
          ? makeDmChannel(authUser?.id ?? '', activeDmUserId)
          : activeChannel;
        loadChannelMessages(channelName, newKey);
      } else if (
        chatMode === 'direct'
        && selectedAgent
        && savedActiveSession
        && savedActiveSession !== NEW_CHAT_PLACEHOLDER_ID
        // 导航在途：不替「上次那个会话」再发一次软刷新 —— 它必然被导航自己的加载覆盖，
        // 却会在被覆盖前写一次显示（用户看到的「闪一下」），而且两个加载在途时完成顺序
        // 不确定。让导航独占这一次加载。
        && !navOwnsView
      ) {
        if (!isSendingNow) {
          void loadSessionMessages(savedActiveSession, newKey).then(() => {
            if (currentConvKeyRef.current === newKey && selectedAgent) {
              void tryReattachActiveStream(selectedAgent, savedActiveSession, newKey);
            }
          });
        } else {
          // Resume server stream if the original SSE dropped while we were away.
          void tryReattachActiveStream(selectedAgent, savedActiveSession, newKey);
        }
      }
    } else {
      // First visit / empty buffer — show loading spinner, then load from DB
      beginLoad(newKey);
      setLoadingChat(true);
      resetDisplay(newKey);
      // Clear a stale empty entry so later visits don't treat it as "already loaded"
      writeConvMsgs(newKey, [], isSessionScopedConvKey(newKey)
        ? (bufMgr.getActiveSession(newKey) ?? NEW_CHAT_PLACEHOLDER_ID)
        : newKey);

      if (chatMode === 'channel' || chatMode === 'dm') {
        const channelName = chatMode === 'dm'
          ? makeDmChannel(authUser?.id ?? '', activeDmUserId)
          : activeChannel;
        loadChannelMessages(channelName, newKey);
        if (!savedTabs || savedTabs.length === 0) setOpenSessionTabs([]);
      } else if (chatMode === 'direct' && selectedAgent) {
        loadSessions(selectedAgent).then(s => {
          if (currentConvKeyRef.current !== newKey) return;
          if (s.length > 0) {
            const mainSession = s.find(ss => ss.isMain);
            // Filter out sessions that the user explicitly closed
            const closedIds = getClosedTabs(selectedAgent!);
            const defaultTabs = mainSession
              ? [mainSession, ...s.filter(ss => !ss.isMain && !closedIds.has(ss.id)).slice(0, 4)]
              : s.filter(ss => !closedIds.has(ss.id)).slice(0, 5);
            let initialTabs = (savedTabs && savedTabs.length > 0) ? savedTabs : defaultTabs;
            // Prefer, in order: the in-memory buffer (survives tab switches within a
            // session), the localStorage value (survives a full page refresh), then
            // the main session. This keeps the user on the session they left off on.
            const storedActive = getStoredActiveSession(selectedAgent!);
            const restoreId = savedActiveSession !== undefined
              ? savedActiveSession
              : (storedActive ?? mainSession?.id ?? initialTabs[0]!.id);
            // If the session we want to restore exists on the server but isn't in the
            // default tab set (e.g. an older session), surface it as a tab so it can
            // be activated instead of silently falling back to the first tab.
            if (restoreId && restoreId !== NEW_CHAT_PLACEHOLDER_ID && !initialTabs.some(t => t.id === restoreId)) {
              const found = s.find(ss => ss.id === restoreId);
              if (found) initialTabs = [...initialTabs, found];
            }
            const validId = restoreId && initialTabs.some(t => t.id === restoreId) ? restoreId : initialTabs[0]!.id;
            // A「跳到某条消息」navigation is in flight for this view: it owns BOTH
            // the session choice and the scroll intent. Choosing a session and
            // queueing a bottom-anchored restore here is what used to yank the jump
            // away (「闪一下正确的消息，然后跳到底部」) — the pending focus effect
            // awaits its own switchSession and then jumps. Set the tabs, stand down.
            const focus = pendingFocusRef.current;
            if (
              focus
              && focus.mode === 'direct'
              && focus.agentId === selectedAgent
              && (focus.sessionId || focus.preferMain)
            ) {
              setOpenSessionTabs(initialTabs);
              return;
            }
            // changeActiveSession keeps view state and the manager routing gate
            // in sync (single entry) — a concurrently-streaming OTHER session
            // of this agent cannot land chunks in this buffer (same bug family
            // as switchSession).
            changeActiveSession(newKey, validId);
            scheduleScrollRestore(scrollMemoryKey(newKey, validId));
            setStoredActiveSession(selectedAgent!, validId);
            setOpenSessionTabs(initialTabs);
            void loadSessionMessages(validId!, newKey).then(() => {
              if (currentConvKeyRef.current === newKey && selectedAgent) {
                void tryReattachActiveStream(selectedAgent, validId!, newKey);
              }
            });
          } else {
            // No sessions exist yet — view has no active session and the gate
            // is unpinned so a stray background stream is conservatively routed
            // to its own cache (isDisplayRoute), never into this empty view.
            changeActiveSession(newKey, null);
            setLoadingChat(false);
            if (!savedTabs || savedTabs.length === 0) setOpenSessionTabs([]);
          }
        }).catch(() => {
          if (currentConvKeyRef.current === newKey) setLoadingChat(false);
        });
      } else {
        setLoadingChat(false);
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewMode, chatMode, selectedAgent, activeChannel, activeDmUserId, i18n.language, t]);

  // WS live updates for channel mode — buffer messages for ALL channels, not just the active one
  useEffect(() => {
    if (previewMode) return;
    const unsub = wsClient.on('chat:message', (event) => {
      const p = event.payload;
      const msgChannel = (p['channel'] as string) ?? '';
      if (!msgChannel) return;
      const senderType = (p['senderType'] as string) ?? 'agent';
      const wsText = (p['text'] as string) ?? (p['message'] as string) ?? '';
      const wsSenderId = (p['senderId'] as string) ?? (p['agentId'] as string) ?? '';
      const wsSenderName = (p['senderName'] as string) ?? (p['agentId'] as string) ?? t('page.fallbackAgent');
      const wsMeta = p['metadata'] as ChannelMsgMetadata | undefined;

      // Dedup: skip if we already inserted this message via HTTP response
      const serverMsgId = (p['messageId'] as string) ?? (p['id'] as string) ?? '';
      if (serverMsgId && recentMsgIds.current.has(serverMsgId)) return;

      const isSelf = senderType === 'human' && wsSenderId === (authUser?.id ?? '');
      const newMsg: ChatMsg = {
        id: serverMsgId || `ws_${Date.now()}_${wsSenderId}`,
        sender: isSelf ? 'user' : 'agent',
        text: wsText,
        time: new Date().toLocaleTimeString(),
        rawCreatedAt: (event.timestamp as string | undefined) ?? new Date().toISOString(),
        agentName: isSelf ? undefined : wsSenderName,
        agentId: isSelf ? undefined : wsSenderId,
        replyToId: (p['replyToId'] as string) ?? undefined,
        replyToSender: (p['replyToSender'] as string) ?? undefined,
        replyToText: (p['replyToText'] as string) ?? undefined,
      };

      if (wsMeta && senderType === 'agent') {
        const segs: MsgSegment[] = [];
        if (wsMeta.thinking?.length) {
          segs.push({ type: 'text', content: '', thinking: wsMeta.thinking.join('\n\n') });
        }
        if (wsMeta.toolCalls?.length) {
          for (let i = 0; i < wsMeta.toolCalls.length; i++) {
            const tc = wsMeta.toolCalls[i]!;
            segs.push({
              type: 'tool', key: `${tc.tool}_${i}`, tool: tc.tool,
              status: tc.status === 'error' ? 'error' : 'done',
              args: tc.arguments, result: tc.result, durationMs: tc.durationMs,
            });
          }
        }
        if (segs.length > 0) {
          segs.push({ type: 'text', content: wsText });
          newMsg.segments = segs;
        }
      }

      let key: string;
      if (msgChannel.startsWith('notes:')) {
        key = `dm:${msgChannel.slice(6)}`;
      } else if (msgChannel.startsWith('dm:')) {
        const parts = msgChannel.slice(3).split(':');
        const otherId = parts.find(id => id !== (authUser?.id ?? '')) ?? parts[0] ?? '';
        key = `dm:${otherId}`;
      } else {
        key = `ch:${msgChannel}`;
      }
      // Insert ordered by createdAt and skip ids already present in the buffer
      // (reconnect catch-up + late WS events must not duplicate history).
      updateConvMsgs(key, prev => insertChatMsgByCreatedAt(prev, newMsg), { conv: true });

      // Track new messages arriving while the user owns the viewport
      if (key === currentConvKeyRef.current && userTakeoverRef.current) {
        newMsgCountRef.current += 1;
        setNewMsgCount(newMsgCountRef.current);
        // 计数照旧累积（离底半屏时才随按钮一起登场），可见性仍走唯一判定。
        syncScrollAffordance();
      }

    });
    return unsub;
  }, [previewMode, updateConvMsgs, authUser?.id, activeChannel]);

  // WS reconnect catch-up. The server does NOT replay events that were sent
  // while the socket was down (it ignores the `since` param), but every
  // successful connection emits `connected`. When several agents reply to a
  // group message concurrently and one finishes inside the reconnect gap, its
  // persisted message would never reach the UI → the bubble looks stuck until
  // a manual refresh. On every reconnect (after the initial connect, which the
  // normal load path already covers) refetch the active channel history.
  const wsFirstConnectedRef = useRef(false);
  useEffect(() => {
    if (previewMode) return;
    const unsub = wsClient.on('connected', () => {
      const first = !wsFirstConnectedRef.current;
      wsFirstConnectedRef.current = true;
      if (first) return;
      if (chatMode === 'channel' && activeChannel) {
        void loadChannelMessages(activeChannel, undefined, { quiet: true });
      }
    });
    return unsub;
  }, [previewMode, chatMode, activeChannel, loadChannelMessages]);

  // Session title renamed (agent session_rename tool or another tab) — keep the
  // History panel list + open session tabs in sync without a full reload.
  useEffect(() => {
    if (previewMode) return;
    const unsub = wsClient.on('session:title_updated', (event) => {
      const p = event.payload as Record<string, unknown> | undefined;
      if (!p) return;
      const sessionId = p['sessionId'] as string | undefined;
      const title = p['title'] as string | undefined;
      if (!sessionId || typeof title !== 'string') return;
      setSessions(prev => prev.map(s => s.id === sessionId ? { ...s, title } : s));
      setOpenSessionTabs(prev => prev.map(s => s.id === sessionId ? { ...s, title } : s));
    });
    return unsub;
  }, [previewMode]);

  // WS live updates for proactive agent/user messages (direct mode)
  useEffect(() => {
    if (previewMode) return;
    const unsub = wsClient.on('chat:proactive_message', (event) => {
      const p = event.payload;
      const targetUserId = p['targetUserId'] as string | undefined;
      if (targetUserId && targetUserId !== authUser?.id) return;
      const agentId = (p['agentId'] as string) ?? '';
      const agentName = (p['agentName'] as string) ?? t('page.fallbackAgent');
      const message = (p['message'] as string) ?? '';
      const sessionId = (p['sessionId'] as string) ?? '';
      const messageId = (p['messageId'] as string) ?? '';
      const meta = (p['metadata'] as Record<string, unknown>) ?? {};
      if (!agentId || !message) return;
      if (message === '[cancelled]' || message === '[Stream cancelled]') return;

      const isUserTurn = meta.role === 'user';
      const isActivity = !isUserTurn && (!!meta.activityLog || message.startsWith('[ACTIVITY:'));

      // Strip notify_context HTML comments from real-time messages
      const { cleaned: displayMessage, priority: parsedPriority } = stripNotifyContext(message);
      const isNotify = !isUserTurn && (!!meta.notifyUser || displayMessage !== message);

      // 归属 = 事件自带的 sessionId（**确定**）。旧实现在这里做了两件错事：
      //  ① 看的不是这个会话就 `return` —— 消息直接被丢掉（注释写的是「静默缓存」，
      //     实际没写任何 buffer，切过去也不会出现）；
      //  ② `sessionId || activeSessionId` —— 没有 sessionId 的迟到消息被写进
      //     **当前视图**的会话，同一 agent 两个 tab 时串消息。
      // 现在：归属确定就写它自己的 buffer（视图不是它时 displayChanged=false，
      // 切过去就在）；归属拿不到（既无 sessionId 也不是该 agent 的主会话）就
      // 显式不写，绝不猜当前视图。
      const key = makeConvKey('direct', agentId, '', '');
      const proactiveSession =
        sessionId
        || sessions.find(s => s.agentId === agentId && s.isMain)?.id
        || null;
      if (!proactiveSession) return;

      const isWsFallback = !!meta.isMainSession && !isUserTurn;
      const fallbackUserText = typeof meta.userText === 'string' ? meta.userText : '';
      const fallbackUserId = typeof meta.userMessageId === 'string' ? meta.userMessageId : '';
      // Bubble clock = message start time (WS envelope / server createdAt), not "now" on render.
      const createdAt =
        (typeof meta.createdAt === 'string' && meta.createdAt)
        || (typeof (event as { timestamp?: string }).timestamp === 'string'
          ? (event as { timestamp: string }).timestamp
          : undefined)
        || new Date().toISOString();
      const displayTime = (() => {
        try { return new Date(createdAt).toLocaleTimeString(); }
        catch { return new Date().toLocaleTimeString(); }
      })();

      const newMsg: ChatMsg = {
        id: messageId || `proactive_${Date.now()}`,
        sender: isUserTurn ? 'user' : 'agent',
        text: displayMessage,
        time: displayTime,
        rawCreatedAt: createdAt,
        ...(isUserTurn
          ? {}
          : {
              agentName,
              agentId,
              ...(isNotify ? { isNotification: true, notifyPriority: (meta.priority as string) ?? parsedPriority } : {}),
              ...(isActivity ? {
                isActivityLog: true,
                activityType: meta.activityType as string | undefined,
                outcome: meta.outcome as string | undefined,
                mailboxItemId: meta.mailboxItemId as string | undefined,
                taskId: meta.taskId as string | undefined,
                requirementId: meta.requirementId as string | undefined,
              } : {}),
              ...(!isActivity && meta.taskId ? { taskId: meta.taskId as string } : {}),
              ...(!isActivity && meta.requirementId ? { requirementId: meta.requirementId as string } : {}),
            }),
      };

      // Unread notify_user is surfaced as a bottom card — hide the bubble immediately
      // so it doesn't flash before the notifications refresh lands.
      if (isNotify && newMsg.id) {
        setHiddenNotifyMsgIds(prev => (prev.includes(newMsg.id) ? prev : [...prev, newMsg.id]));
      }

      // WS fallback messages (from SSE disconnect recovery) should replace the
      // last partial/stopped agent message rather than duplicating it.
      updateConvMsgs(key, prev => {
        if (prev.some(m => m.id === newMsg.id)) return prev;

        // Feishu assistant event may carry the inbound user text as a safety net.
        // Insert chronologically (never append) so the user bubble stays BEFORE
        // the agent reply even when the fallback arrives after the reply.
        let base = prev;
        if (!isUserTurn && fallbackUserText) {
          const hasUser = base.some(m =>
            (fallbackUserId && m.id === fallbackUserId)
            || (m.sender === 'user' && m.text === fallbackUserText),
          );
          if (!hasUser) {
            base = insertChatMsgByCreatedAt(base, {
              id: fallbackUserId || `feishu_user_${newMsg.id}`,
              sender: 'user' as const,
              text: fallbackUserText,
              time: new Date().toLocaleTimeString(),
              // Bubble clock mirrors the agent reply's start time so a fallback
              // user turn is never placed after the in-flight response.
              rawCreatedAt: newMsg.rawCreatedAt,
            });
          }
        }

        if (isWsFallback) {
          for (let i = base.length - 1; i >= 0; i--) {
            const msg = base[i]!;
            if (msg.sender === 'agent' && msg.agentId === agentId && msg.isStopped) {
              const updated = [...base];
              updated[i] = { ...newMsg, id: msg.id };
              return updated;
            }
          }
        }
        // Chronological insert — late notify WS must not always append after an
        // in-flight reply that started later (would look "inserted in the wrong place").
        return insertChatMsgByCreatedAt(base, newMsg);
      }, proactiveSession);
    });
    return unsub;
  }, [previewMode, updateConvMsgs, t, sessions]);

  // ── Task helpers ─────────────────────────────────────────────────────────────
  const linkedTask = tasks.find(t => t.id === linkedTaskId);

  const createAndLinkTask = async () => {
    if (!selectedAgent) return;
    const title = newTaskTitle.trim() || (messages[0]?.text.slice(0, 60) ?? t('page.newTaskTitle'));
    try {
      await api.tasks.create(title, t('page.taskFromChat', { name: currentAgent?.name ?? t('page.fallbackAgent') }), selectedAgent, selectedAgent, 'medium');
      setNewTaskTitle('');
      setShowTaskPicker(false);
      // Reload tasks to get new ID
      const { tasks: updated } = await api.tasks.list();
      setTasks(updated);
      const newest = updated.find(t => t.title === title);
      if (newest) setLinkedTaskId(newest.id);
    } catch { /* ignore */ }
  };

  // Reset linked task when switching agents
  useEffect(() => { setLinkedTaskId(null); }, [selectedAgent]);

  // ── Sending ──────────────────────────────────────────────────────────────────

  const [rememberTarget, setRememberTarget] = useState<ChatMsg | null>(null);
  const [rememberBusy, setRememberBusy] = useState(false);
  const [branchingMsgId, setBranchingMsgId] = useState<string | null>(null);


  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);

  const lastAgentMsgId = useMemo(() => {
    for (let j = messages.length - 1; j >= 0; j--) {
      if (messages[j]?.sender === 'agent' && !messages[j]?.isActivityLog) return messages[j]!.id;
    }
    return null;
  }, [messages]);

  const handleCopy = useCallback((msg: ChatMsg) => {
    const text = msg.segments
      ? msg.segments.filter(s => s.type === 'text').map(s => (s as { content: string }).content).join('\n')
      : msg.text;
    void navigator.clipboard.writeText(text);
    setCopiedMsgId(msg.id);
    setTimeout(() => setCopiedMsgId(prev => prev === msg.id ? null : prev), 2000);
  }, []);

  const handleReplyMsg = useCallback((msg: ChatMsg) => {
    const senderName = msg.sender === 'user' ? (authUser?.name ?? t('page.fallbackYou')) : (msg.agentName ?? t('page.fallbackAgent'));
    setChatReplyTo({ id: msg.id, sender: senderName, text: msg.text });
    // Auto-insert @mention when replying to an agent in a group channel
    if (chatMode === 'channel' && msg.sender === 'agent' && msg.agentName) {
      const mention = `@${msg.agentName} `;
      setInput(prev => prev.startsWith(mention) ? prev : mention + prev);
    }
    textareaRef.current?.focus();
  }, [authUser?.name, chatMode, t]);

  const handleRememberConfirm = async (userNote: string) => {
    if (!rememberTarget || !selectedAgent || chatMode !== 'direct') return;
    const parentSessionId = activeSessionId;
    if (!parentSessionId || parentSessionId === NEW_CHAT_PLACEHOLDER_ID) return;
    setRememberBusy(true);
    try {
      const result = await api.agents.evolveFromMessage(selectedAgent, {
        parentSessionId,
        // 「这条消息是否已经落库」——而不是猜 id 前缀。
        // 消息身份统一后，乐观气泡与落库行同形（`cm_*`），所以前缀再也分不出
        // 「还没存下去的那一条」；而在飞的（isStreaming）气泡就一定是没落库的。
        // 旧前缀判断保留，因为历史会话里可能还留着旧形状的 id。
        sourceMessageId: rememberTarget.isStreaming === true
          || rememberTarget.id.startsWith('a_') || rememberTarget.id.startsWith('u_')
          ? undefined
          : rememberTarget.id,
        sourceText: (rememberTarget.text || '').slice(0, 500) || undefined,
        userNote: userNote.trim() || undefined,
      });
      const nowIso = new Date().toISOString();
      const childSession: ChatSessionInfo = {
        id: result.sessionId,
        agentId: selectedAgent,
        userId: authUser?.id ?? null,
        title: 'Remember / Evolution',
        isMain: false,
        metadata: {
          kind: 'evolution',
          parentSessionId: result.parentSessionId,
          sourceMessageId: rememberTarget.id,
          sourceAgentId: selectedAgent,
          createdFrom: 'remember_button',
        },
        createdAt: nowIso,
        lastMessageAt: nowIso,
      };
      setRememberTarget(null);
      setSessions(prev => [childSession, ...prev.filter(s => s.id !== childSession.id)]);
      setOpenSessionTabs(prev => prev.some(t => t.id === childSession.id) ? prev : [...prev, childSession]);
      setActiveSessionId(childSession.id);
      const key = makeConvKey('direct', selectedAgent, activeChannel, activeDmUserId);
      // View-only reset + re-pin: the PARENT session's buffer and any live
      // stream stay intact (writes route by sessionId, never by the view), so
      // a still-running parent stream keeps landing in its own buffer while
      // this child conversation starts empty.
      resetConv(key, childSession.id);
      setStoredActiveSession(selectedAgent, childSession.id);
      resetDisplay(key);
      await hookSend(result.seedPrompt, { sessionIdOverride: result.sessionId });
    } catch (err) {
      console.error('evolve-from-message failed', err);
    } finally {
      setRememberBusy(false);
    }
  };

  /**
   * 切到某个会话。
   *
   * `keyOverride` 是给「跨会话意图」（发送到对话）用的：那条路径上 agent 刚刚变，
   * `currentConvKeyRef.current` 还是**上一个 agent 的 key**，拿它去 loadSessionMessages
   * 就把目标会话的消息写进了旧 key 的缓冲 —— 新 key 是空的，于是 chip 进了输入框、
   * 聊天区却是空白（真机复现）。调用方知道目标 agent，就应该把 key 显式传进来。
   */
  const switchSession = async (s: ChatSessionInfo, keyOverride?: string) => {
    const switchSeq = ++sessionSwitchSeqRef.current;
    const prevSessionId = activeSessionId;
    const key = keyOverride ?? currentConvKeyRef.current;
    // Leaving this view: remember where the user was, so coming back to it (now
    // or later in this process) restores that spot instead of inheriting the
    // next view's scrollTop.
    rememberScrollPosition(scrollMemoryKey(key, prevSessionId));
    // Single entry point: updates view state + manager routing gate together.
    // Without the gate pin the gate stays on whatever resetConv pinned last
    // (new-chat placeholder) or undefined, so `updateMessages` judges every
    // stream same-session: a still-running stream from the PREVIOUS tab keeps
    // writing into the shared display buffer and mixes its bubbles into THIS
    // tab (user bubble lands below a streaming agent bubble / blank bubble
    // until refresh — the multi-tab direct-mode corruption family).
    changeActiveSession(key, s.id);
    // Restore this session's own position — bottom when it has no record yet.
    scheduleScrollRestore(scrollMemoryKey(key, s.id));
    setShowSessions(false);
    resumeChatScrollFollow();
    setShowScrollBtn(false);
    newMsgCountRef.current = 0;
    setNewMsgCount(0);
    // Sync sending visual with the target session:
    // - If the target session is really streaming → show spinner
    // - Otherwise → suppress spinner
    //
    // 判据只读权威（服务端镜像）。旧写法读 membership 登记簿：它是「传输附着」账，
    // 漏销一次就永久为真，于是“已结束的 tab 永远转圈”或“正在输出的 tab 不转圈”。
    const isStreaming = sessionStreamState.isStreaming(s.id);
    setSending(isStreaming);
    if (isStreaming) {
      setActivities(actBuffers.get(s.id) ?? []);
    } else {
      setActivities([]);
    }
    if (selectedAgent) setStoredActiveSession(selectedAgent, s.id);
    if (prevSessionId && prevSessionId !== NEW_CHAT_PLACEHOLDER_ID) {
      saveSessionToCache(key, prevSessionId);
    }
    // If this session has no cached messages yet, show the loading state
    // immediately instead of a blank "new chat" surface while the DB fetch
    // is in flight. The try/finally guarantees the spinner is cleared even
    // when loadSessionMessages' own showSpinner guard doesn't fire (e.g. the
    // currentConvKey ref lags the just-switched activeSessionId).
    const restored = restoreSessionFromCache(key, s.id);
    if ((!restored || restored.length === 0) && s.id !== NEW_CHAT_PLACEHOLDER_ID) {
      setLoadingChat(true);
    }
    setOpenSessionTabs(prev => prev.some(t => t.id === s.id) ? prev : [...prev, s]);
    // Remove from closed-tabs list since user explicitly opened it
    if (selectedAgent) removeClosedTab(selectedAgent, s.id);
    // Always attempt DB load to sync with server. The phase-aware loadSessionMessages
    // blocks display writes during streaming, preventing race conditions.
    // Only the most recent switch may clear loadingChat (rapid tab switching).
    if (currentConvKeyRef.current !== key) currentConvKeyRef.current = key;
    try {
      await loadSessionMessages(s.id, key);
    } finally {
      if (sessionSwitchSeqRef.current === switchSeq) setLoadingChat(false);
    }
    // 总是让传输层去权威对账：目标会话可能仍有活回合（我们只是在别处把 SSE 拆了）。
    // `tryReattachActiveStream` 自带冷却节流，并由 `decideOnStreamEnd` 决定「续接还是
    // 结案」——回合真的结束了它会走 `finalizeIfDetached` 收尾。以前这里用 `!isStreaming`
    // 拦住，于是「标记还在、但没有传输」的会话切回来只会显示一个永不更新的气泡。
    if (selectedAgent) {
      void tryReattachActiveStream(selectedAgent, s.id, key);
    }
  };

  /**
   * Branch from the latest completed assistant reply: the backend copies the
   * visible message prefix + the rich memory session into a new chat session.
   * On success switchSession loads the inherited history and makes the child
   * the active conversation; the parent view/stream is left untouched.
   */
  const handleBranchFromMessage = async (msg: ChatMsg) => {
    if (
      chatMode !== 'direct' || !selectedAgent || !activeSessionId
      || activeSessionId === NEW_CHAT_PLACEHOLDER_ID || branchingMsgId
    ) return;
    setBranchingMsgId(msg.id);
    try {
      const res = await api.sessions.fork(activeSessionId, msg.id);
      const nowIso = new Date().toISOString();
      const child: ChatSessionInfo = {
        id: res.sessionId,
        agentId: res.agentId,
        userId: authUser?.id ?? null,
        title: res.title,
        isMain: false,
        metadata: res.metadata,
        createdAt: nowIso,
        lastMessageAt: nowIso,
      };
      setSessions(prev => [child, ...prev.filter(s => s.id !== child.id)]);
      await switchSession(child);
    } catch (err) {
      console.error('branch session failed', err);
    } finally {
      setBranchingMsgId(null);
    }
  };

  /**
   * 「发送到对话」的落地握手（放在 switchSession 之后：这里要引用它）。
   *
   * 为什么不用 setTimeout：agent 切换与 session 加载都是异步的，固定 300ms 只是在赌
   * 谁先完成 —— 赌赢能跳，赌输就是「点了确认没反应」，且没有任何断言会红。
   * 现在等 `selectedAgent` 真的切到目标 agent 后才取会话、切过去，**最后**才落 chip；
   * chip 必须在切换之后落，因为切换会话会重载草稿，先落的会被覆盖。
   */
  const runPendingSendTo = useCallback(async () => {
    const pending = pendingSendToRef.current;
    if (!pending) return;
    pendingSendToRef.current = null;
    // 本次落地的身份令牌。"发送到对话"的是**一对** (agentId, sessionId)，
    // 而 switchSession 内部用闭包里的 selectedAgent 去写
    // markus_active_session_<agent> —— 如果这次回调是 agent 切换完成前那一帧
    // 创建的，就会把目标会话 id 写到**旧 agent** 名下，目标 agent 那边什么也没写，
    // 表现为「选了 B 却发给 A」。所以下面所有写操作都显式绑定 pending.agentId，
    // 并用自己的 seq 防被后来的意图顶掉。
    const agentId = pending.agentId;
    const seq = ++sendToSeqRef.current;
    try {
      const { sessions: rows } = await api.sessions.listByAgent(agentId, 50);
      if (sendToSeqRef.current !== seq) return; // 已被更新的意图取代
      const target = rows.find(s => s.id === pending.sessionId) ?? null;
      const plan = planSendToLanding({
        intentAgentId: agentId,
        intentSessionId: pending.sessionId,
        found: target,
      });
      if (plan.action === 'abort' || !target) {
        // 目的地自相矛盾（会话属于别的 agent）或已消失。这里**绝不能**把 chip
        // 落进「当前那个」会话 —— 那正是「发错地方」本身：用户会以为那就是目标。
        // 会话说自己是谁才是唯一权威，宁可不动，并留下可诊断痕迹。
        console.warn('[send-to-chat] abort landing', {
          reason: plan.action === 'abort' ? plan.reason : 'session-missing',
          agentId, sessionId: pending.sessionId, listed: rows.length,
        });
        return;
      }
      // 显式传目标 agent 的 conv key：不依赖 currentConvKeyRef（它这一刻还是旧 agent 的）。
      await switchSession(target, makeConvKey('direct', agentId, activeChannel, activeDmUserId));
      if (sendToSeqRef.current !== seq) return;
      // 把会话归属**显式钉在会话自己的 agentId 上**（退化到意图值）：不依赖
      // switchSession 闭包里的 selectedAgent，也不让两个 agent 共享一个会话 id。
      setStoredActiveSession(target.agentId ?? agentId, target.id);
      if (pending.chips) applyNavChatChips(pending.chips);
    } catch (err) {
      // 与上面同理：不要静默吞错，也不要在失败路径上把 chip 落进当前会话。
      // 落进去 = 让用户拿着「以为在对的地方」的内容发出去，正是要修的 bug。
      console.error('[send-to-chat] failed to land on target conversation', err, {
        agentId, sessionId: pending.sessionId,
      });
    }
  }, [switchSession, applyNavChatChips]);
  consumePendingSendToRef.current = runPendingSendTo;

  useEffect(() => {
    const pending = pendingSendToRef.current;
    // 「已停在该 agent 上」那一半由 handleNav 直接消费（同值 setState 不重渲染，
    // 这个 effect 根本不会重跑）；这里只负责需要一次 agent 切换的情况。
    if (!pending || selectedAgent !== pending.agentId) return;
    void runPendingSendTo();
  }, [selectedAgent, runPendingSendTo]);

  const closeSessionTab = (sessionId: string) => {
    setOpenSessionTabs(prev => prev.filter(t => t.id !== sessionId));
    // Persist closure so this tab doesn't reappear on page refresh
    if (selectedAgent && sessionId !== NEW_CHAT_PLACEHOLDER_ID) {
      addClosedTab(selectedAgent, sessionId);
    }
    if (activeSessionId === sessionId) {
      const remaining = openSessionTabs.filter(t => t.id !== sessionId);
      if (remaining.length > 0) {
        void switchSession(remaining[remaining.length - 1]!);
      } else {
        newConversation();
      }
    }
  };

  // ── Full-history search ───────────────────────────────────────────────────
  // 服务端 FTS5 命中与本地即时命中都收编进全局 SearchModal（cmd+P 弹窗）的
  // 「聊天记录」分类；Team 只注册消息源与跳转回调（见 searchBridge effect）。

  /**
   * Pending「跳到某条消息」request from a search hit. Resolved in stages, because the
   * target may live in a different agent / session tab whose transcript loads async:
   *   stage 1 → wait for the right agent;
   *   stage 2 → make the target session tab active **and await its transcript**;
   *   stage 3 → hand off to jumpToMessage (the ONE「跳到某条消息」implementation).
   * Staging is what makes「点了搜索结果」actually land on the message instead of only
   * switching the view and silently doing nothing. `pendingFocusRef` itself is
   * declared next to `pendingRestoreRef` (same family: "where this view should be").
   */

  /** 通知审阅完成后的落点（判读完再应用，避免用户还在看弹窗底下就已经换会话）。 */
  const pendingNotifyLandingRef = useRef<{
    agentId: string;
    sessionId?: string | null;
    messageId?: string;
    preferMain?: boolean;
  } | null>(null);

  const handleFindServerResultClick = useCallback((result: SearchResult) => {
    // 跳转开始即亮遮罩；jumpToMessage 收尾 / 超时兜底时清。
    jumpBusySeqRef.current += 1;
    setJumpBusy(true);
    if (result.source === 'channel' && result.channel) {
      setChatMode('channel');
      setActiveChannel(result.channel);
      setMainTab('chat');
      pendingFocusRef.current = { messageId: result.id, mode: 'channel', channel: result.channel };
      return;
    }
    if (result.source === 'direct' && result.agentId) {
      setChatMode('direct');
      setMainTab('chat');
      if (result.agentId !== selectedAgent) selectAgent(result.agentId);
      pendingFocusRef.current = {
        messageId: result.id,
        mode: 'direct',
        agentId: result.agentId,
        sessionId: result.sessionId ?? null,
        // 目标自身的时间：让跳转的取数器能在「翻过这个时间仍未命中」时判定
        // 「目标不在本会话」（已删除/不属于这里）并收手，不必空翻到会话开头。
        createdAt: result.createdAt,
      };
    }
  }, [selectedAgent, selectAgent]);

  // Drive a pending focus request forward as its prerequisites become true.
  //
  // Stage 2 **awaits** `switchSession` (which awaits the transcript load) instead
  // of guessing readiness from `!loadingChat`. That flag cannot tell「loaded」from
  // 「not started yet」, so the old heuristic could hand off to `jumpToMessage`
  // while the buffer still held the PREVIOUS session's messages → the jump found
  // nothing and silently did nothing (「消息都没加载出来」).
  useEffect(() => {
    const p = pendingFocusRef.current;
    if (!p) {
      // 没有待办导航时，挂起的预填不应该无限期活着（否则会污染下一次切会话）。
      pendingPrefillRef.current = null;
      return;
    }

    const finish = () => {
      focusNavRef.current = null;
      if (pendingFocusRef.current !== p) return; // superseded by a newer navigation
      pendingFocusRef.current = null;
      // 会话已切完：这时落预填文本才是最终值（切换途中的旧草稿已重载过）。
      const queuedPrefill = pendingPrefillRef.current;
      if (queuedPrefill != null) {
        pendingPrefillRef.current = null;
        setInput(queuedPrefill);
      }
      if (p.messageId) void jumpToMessage(p.messageId, p.createdAt);
    };

    if (p.mode === 'channel') {
      if (chatMode !== 'channel' || activeChannel !== p.channel) return;
      if (loadingChat) return;
      finish();
      return;
    }

    if (chatMode !== 'direct' || mainTab !== 'chat') return;
    if (p.agentId && p.agentId !== selectedAgent) return; // stage 1: agent switch

    // Landing after a notification review that has no single target session
    // (reports from several sessions): go to the agent's MAIN session.
    const targetSessionId = p.preferMain
      ? (sessions.find(s => s.isMain) ?? openSessionTabs.find(t => t.isMain))?.id
      : p.sessionId;
    if (p.preferMain && !targetSessionId) return; // session list not in yet

    if (targetSessionId && targetSessionId !== activeSessionId) {
      if (focusNavRef.current === p) return; // a switch for this request is already in flight
      const target = sessions.find(s => s.id === targetSessionId)
        ?? openSessionTabs.find(t => t.id === targetSessionId)
        ?? (sessions.length === 0 ? null : undefined);
      // The session list hasn't arrived yet: wait, don't switch blind.
      if (target === null) return;
      focusNavRef.current = p;
      void (async () => {
        const now = new Date().toISOString();
        await switchSession(target ?? {
          id: targetSessionId, agentId: p.agentId ?? selectedAgent ?? '',
          userId: null, title: null, createdAt: now, lastMessageAt: now,
        });
        finish(); // transcript for the target session is now loaded
      })();
      return;
    }

    if (loadingChat) return;
    finish();
  }, [
    chatMode, activeChannel, selectedAgent, activeSessionId, sessions, sessionsHasMore,
    openSessionTabs, loadingChat, mainTab, visibleMessages, jumpToMessage, switchSession,
  ]);

  const newConversation = () => {
    // A brand-new session has no transcript to come back to: remember the view we
    // are leaving and drop any restore still in flight.
    rememberScrollPosition(activeScrollKeyRef.current);
    cancelScrollRestore();
    pendingRestoreRef.current = null;
    setActiveSessionId(NEW_CHAT_PLACEHOLDER_ID);
    // No model state to reset: the composer's label follows the AGENT (its own
    // bound model, else global routing), never the session — so a fresh chat
    // cannot inherit a foreign pick.
    const key = currentConvKeyRef.current;
    // View-only reset + re-pin to the new-chat placeholder. A still-running
    // stream from a PREVIOUS session keeps its buffer and keeps consuming its
    // SSE (writes route by sessionId, never by the view) — the fresh tab starts
    // empty without destroying anyone else's in-flight transcript. (The old
    // reset deleted the viewed buffer here, which silently ate the live stream
    // of whichever tab the user was on — concurrent-session bubble loss.)
    resetConv(key, NEW_CHAT_PLACEHOLDER_ID);
    resetDisplay(key);
    setShowSessions(false);
    // Add a placeholder "New Chat" tab
    setOpenSessionTabs(prev => {
      const without = prev.filter(t => t.id !== NEW_CHAT_PLACEHOLDER_ID);
      return [{
        id: NEW_CHAT_PLACEHOLDER_ID,
        agentId: selectedAgent ?? '',
        userId: null,
        title: t('page.newChat'),
        createdAt: new Date().toISOString(),
        lastMessageAt: new Date().toISOString(),
      }, ...without];
    });
    // Mint a REAL session id right away so this tab is isolated from the start.
    // The first message then carries its own conversation identity
    // (`conv:<sessionId>`) — the key the backend's entity affinity locks on.
    // With only a placeholder, two fresh tabs share no distinguishable entity and
    // both fall back to `system:<agentId>`, i.e. they serialise instead of running
    // in parallel.
    const agentForNew = selectedAgent;
    if (agentForNew) {
      void api.sessions.create(agentForNew)
        .then(res => {
          const created = res?.session;
          if (!created?.id) return;
          const newId = created.id;
          // Adopt only if the user is STILL on this fresh, still-unbound tab —
          // otherwise a late response would hijack a conversation already in flight.
          if (currentConvKeyRef.current !== key) return;
          const pinned = activeSessionBuffer.get(key);
          if (pinned !== undefined && pinned !== NEW_CHAT_PLACEHOLDER_ID) return;
          changeActiveSession(key, newId);
          setStoredActiveSession(agentForNew, newId);
          setOpenSessionTabs(prev => prev.map(tab =>
            tab.id === NEW_CHAT_PLACEHOLDER_ID
              ? { ...tab, id: newId, title: created.title ?? tab.title }
              : tab,
          ));
        })
        .catch(() => { /* best-effort — if this fails the first message mints one server-side */ });
    }
  };

  // Delete a 1:1 session (#597). The confirm dialog lives in SessionHistoryPanel;
  // this is the post-confirm path: API call + no-reload local state evolution
  // (lib/sessionDelete.ts is the single decision point for what the view does
  // next). Server-side cascade: chat_messages rows die with the session
  // (FK ON DELETE CASCADE); agent memory / uploaded files / compaction
  // artifacts are NOT touched — they belong to the agent, not the session row.
  const handleDeleteSession = useCallback(async (s: ChatSessionInfo) => {
    const agentId = selectedAgent;
    try {
      await api.sessions.delete(s.id);
    } catch (err) {
      showToast(
        t('page.sessionDeleteFailed', { error: err instanceof Error ? err.message : String(err) }),
        'error',
      );
      return;
    }
    // Drop this session's local buffer family FIRST, while nothing can still
    // write into it: a late stream delta for a deleted session must not
    // resurrect a buffer row that no session list entry will ever show.
    bufMgr.buffers.delete(s.id);
    bufMgr.actBuffers.delete(s.id);
    bufMgr.setWindowBounds(s.id, { hasMore: false, oldestCursor: null });
    // The server-side cascade already removed the transcript; a re-fetch of the
    // deleted session would 404/empty — the local plan below is authoritative.
    const plan = planSessionDeletion({
      sessions,
      sessionsTotal,
      openSessionTabs,
      activeSessionId,
      deletedSessionId: s.id,
      placeholderId: NEW_CHAT_PLACEHOLDER_ID,
      sessionsPage,
    });
    setSessions(plan.sessions);
    setSessionsTotal(plan.sessionsTotal);
    setOpenSessionTabs(plan.openSessionTabs);
    // 游标随列表缩水回退一页（决策在 planSessionDeletion，这里只落 state）——
    // 不退的话下次 load more 按旧页号请求，顶上来未加载的那行会被去重吞掉。
    setSessionsPage(plan.nextSessionsPage);
    if (agentId) {
      // Closed-tab bookkeeping: a deleted session must not linger in the
      // closed-tabs set (it would shadow nothing, but keeps the set growing).
      removeClosedTab(agentId, s.id);
      if (getStoredActiveSession(agentId) === s.id) setStoredActiveSession(agentId, null);
    }
    if (plan.next.kind === 'switch') {
      void switchSession(plan.next.session);
    } else if (plan.next.kind === 'newChat') {
      newConversation();
    }
    showToast(t('page.sessionDeleted', { title: sessionTabTitle(s, t) }));
  }, [
    selectedAgent, sessions, sessionsTotal, openSessionTabs, activeSessionId,
    sessionsPage, bufMgr, t, switchSession, newConversation,
  ]);


  // ── 需求3：输入框自动聚焦（切换 agent / session tab / 从其他页面进入 Team chat）──
  const focusComposer = useCallback(() => {
    if (previewMode || !isActive) return;
    if (mainTab !== 'chat') return;
    if (renamingSessionId || editingHeaderName || editingHeaderDesc) return; // 内联编辑不抢焦点
    if (mentionDropdown || slashDropdown) return; // 下拉导航不抢
    if (rememberTarget) return; // 模态打开不抢
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el && !el.disabled) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  }, [previewMode, isActive, mainTab, renamingSessionId, editingHeaderName, editingHeaderDesc, mentionDropdown, slashDropdown, rememberTarget]);

  // ── W49（Owner 2026-12-08）：Vimium 式输入模式 ────────────────────────
  // 旧行为：agent / session / channel 一变就 focusComposer()。而 j/k 在 L1 导航
  // 恰好会切 agent → 焦点被抢进输入框，之后每次 j/k 都变成在输入框里打字，
  // 列表导航直接断掉（Owner 报的“上下导航没法继续”）。
  //
  // 新模型（照 Vimium）：列表态下 j/k 永远只移动选中；按 I 进输入模式，
  // Esc 退出（textarea 自己的 Escape → blur 已就位）。**不再有任何隐式聚焦**。
  // 显式动作仍保留聚焦：Cmd+N 新建对话、Ctrl+Tab 切会话、点击回复。
  useEffect(() => {
    if (previewMode || !isActive || mainTab !== 'chat') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (e.key !== 'i' && e.key !== 'I') return;
      if (rememberTarget || mentionDropdown || slashDropdown) return; // 模态/下拉不接
      if (isXtermTarget(e.target)) return; // 终端内不劫持
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return; // 已在输入态：i 就是字符 i
      e.preventDefault();
      focusComposer();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [previewMode, isActive, mainTab, rememberTarget, mentionDropdown, slashDropdown, focusComposer]);

  // ── W52（Owner 2026-12-08）：聊天记录像文档一样键盘浏览 ──────────────
  // 此前聊天区只有滚轮和「回到底部」按钮，j/k 只存在于 L1 —— 键盘用户没法
  // 读历史。这里按 Vimium 补一套，且**只在内容区生效**：
  //   j / ↓  下一行    k / ↑  上一行
  //   gg     回顶部    G      到底部
  // L1 有自己的 j/k（ChatTeamSidebar），pane 判定保证两者互不吃键。
  const lastGGRef = useRef(0);
  useEffect(() => {
    if (previewMode || !isActive || isMobile) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (rememberTarget || mentionDropdown || slashDropdown) return;
      if (isXtermTarget(e.target)) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (keyboardPane !== 'content') return; // L1 / 其他窗格自己处理
      const box = chatScrollRef.current;
      if (!box) return;
      const LINE = 72; // 一行气泡的近似高度，滚动步长够「文档感」
      // W53（Owner 2026-12-08）：内容区按 h 退回 L1。
      // l/h 统一为「深入 / 退出一层」的对称方向键：
      //   L1 里 l → 未展开先展开，已展开则进内容区；内容区里 h → 回 L1。
      if (e.key === 'h') {
        e.preventDefault();
        keyboardPaneCtx?.setKeyboardPane('l1');
        return;
      }
      if (e.key === 'j' || e.key === 'ArrowDown') {
        e.preventDefault();
        box.scrollTop += LINE;
        return;
      }
      if (e.key === 'k' || e.key === 'ArrowUp') {
        e.preventDefault();
        box.scrollTop -= LINE;
        return;
      }
      if (e.key === 'G') { // Shift+g：到底
        e.preventDefault();
        box.scrollTop = box.scrollHeight;
        return;
      }
      if (e.key === 'g') {
        const now = Date.now();
        if (now - lastGGRef.current < 500) { // gg：回顶部
          lastGGRef.current = 0;
          e.preventDefault();
          box.scrollTop = 0;
          return;
        }
        lastGGRef.current = now;
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [previewMode, isActive, isMobile, keyboardPane, layout, rememberTarget, mentionDropdown, slashDropdown]);

  // ── 需求4+5：Cmd/Ctrl+N 新建对话；Ctrl+Tab / Ctrl+Shift+Tab 切换会话 tab ──
  useEffect(() => {
    if (previewMode || !isActive || isMobile) return;
    const onKey = (e: KeyboardEvent) => {
      if (rememberTarget) return;
      if (mentionDropdown || slashDropdown) return; // 下拉打开时让 composer 处理 Ctrl+P/N/Tab
      if (isXtermTarget(e.target)) return; // 终端内不劫持
      const shortcut = resolveTeamChatShortcut(
        { key: e.key, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey },
        isMac,
      );
      if (shortcut === 'new-conversation') {
        if (chatMode !== 'direct' || !selectedAgent || mainTab !== 'chat') return;
        const t = e.target as HTMLElement | null;
        if (t && t !== textareaRef.current && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
        e.preventDefault();
        newConversation();
        focusComposer();
        return;
      }
      // cycle-session-next / cycle-session-prev
      if (shortcut === 'cycle-session-next' || shortcut === 'cycle-session-prev') {
        if (chatMode !== 'direct' || !selectedAgent || mainTab !== 'chat') return;
        if (openSessionTabs.length < 2) return;
        const dir = shortcut === 'cycle-session-prev' ? -1 : 1;
        const nextId = cycleSessionTabId(openSessionTabs.map(s => s.id), activeSessionId, dir);
        if (!nextId) return;
        e.preventDefault();
        const target = openSessionTabs.find(s => s.id === nextId);
        if (!target) return;
        if (target.id === NEW_CHAT_PLACEHOLDER_ID) {
          setActiveSessionId(NEW_CHAT_PLACEHOLDER_ID);
          const key = currentConvKeyRef.current;
          resetConv(key, NEW_CHAT_PLACEHOLDER_ID);
          resetDisplay(key);
        } else {
          void switchSession(target);
        }
        focusComposer();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [
    previewMode, isActive, isMobile, isMac, chatMode, selectedAgent, mainTab,
    openSessionTabs, activeSessionId, mentionDropdown, slashDropdown,
    rememberTarget, newConversation, switchSession, focusComposer,
    setActiveSessionId, resetConv, resetDisplay, currentConvKeyRef,
  ]);

  const handleInputChange = (val: string) => {
    // Resolve the edit against the chip ranges BEFORE storing the text: a change
    // that touches a chip's range removes the whole chip (backspace eats the
    // token), every other range just shifts. One function owns that rule.
    const nextDraft = reconcileEdit({ text: input, chips: chatContext }, val);
    setInput(nextDraft.text);
    setChatContext(nextDraft.chips);

    const cursorPos = textareaRef.current?.selectionStart ?? val.length;
    const textBeforeCursor = val.slice(0, cursorPos);

    const atIdx = textBeforeCursor.lastIndexOf('@');
    if (atIdx >= 0) {
      const charBefore = atIdx === 0 ? '' : textBeforeCursor[atIdx - 1]!;
      const isValidPosition = atIdx === 0 || /[\s\n,，。！？!?;；:：、（）()\[\]【】]/.test(charBefore);
      if (isValidPosition) {
        const fragment = textBeforeCursor.slice(atIdx + 1);
        if (!fragment.includes(' ') && !fragment.includes('\n')) {
          loadEntityMentions();
          setMentionDropdown(true);
          setMentionFilter(fragment.toLowerCase());
          // 把触发位置记成事实：选中那一刻 textarea 已失焦，光标不可信。
          mentionTriggerRef.current = { at: atIdx, fragment };
          setMentionSelectedIndex(0);
          return;
        }
      }
    }
    mentionTriggerRef.current = null;
    setMentionDropdown(false);

    // ---- / slash command detection ----
    if (slashCommands.length > 0) {
      const slashIdx = textBeforeCursor.lastIndexOf('/');
      if (slashIdx >= 0) {
        const charBeforeSlash = slashIdx === 0 ? '' : textBeforeCursor[slashIdx - 1]!;
        const isValidSlashPos = slashIdx === 0 || /[\s\n,，。！？!?;；:：、（）()\[\]【】]/.test(charBeforeSlash);
        if (isValidSlashPos) {
          const slashFragment = textBeforeCursor.slice(slashIdx + 1);
          if (!slashFragment.includes(' ') && !slashFragment.includes('\n')) {
            loadSlashCommands();
            setSlashDropdown(true);
            setSlashFilter(slashFragment.toLowerCase());
            setSlashSelectedIndex(0);
            return;
          }
        }
      }
    }
    setSlashDropdown(false);
  };

  const insertSlashCommand = useCallback((cmd: { name: string; description: string }) => {
    const cursorPos = textareaRef.current?.selectionStart ?? input.length;
    const before = input.slice(0, cursorPos);
    const slashIdx = before.lastIndexOf('/');
    const after = input.slice(cursorPos);
    const newVal = input.slice(0, slashIdx) + '/' + cmd.name + ' ' + after;
    setInput(newVal);
    setSlashDropdown(false);
    setSlashSelectedIndex(0);
    const newPos = slashIdx + cmd.name.length + 2;
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(newPos, newPos);
    });
  }, [input]);

  const insertMention = (name: string, entityType?: string, entityId?: string) => {
    const cursorPos = textareaRef.current?.selectionStart ?? input.length;
    // 按**记录的触发位置**删 `@前缀`，不按当前光标：点下拉项会让 textarea 失焦，
    // 光标可能停在旧位置，于是前缀残留（Owner 2026-11-06 实测）。
    const newVal = removeMentionTrigger(input, mentionTriggerRef.current, cursorPos);
    mentionTriggerRef.current = null;
    setInput(newVal);
    setMentionDropdown(false);
    setMentionSelectedIndex(0);
    const content = entityType && entityId
      ? `@[${name}](${entityType}:${entityId})`
      : name.includes(' ') ? `@[${name}]` : `@${name}`;
    addChatContext({
      // 类型只由 `kind` 承载。pill 已经渲染「图标 + 类型词」，再往 label 里塞
      // `[图标类型] ` 就会让一个标签出现两个图标（Owner 2026-11-06 实测）。label 只放标题。
      kind: entityType && isChipKind(entityType) ? entityType : 'note',
      label: name,
      content: `${content} `,
      id: `mention_${Date.now()}`,
    } as ChatChip);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
    });
  };

  // ── File attachment handling ─────────────────────────────────────────────────
  const MAX_FILE_SIZE = 10 * 1024 * 1024;
  const MAX_FILES = 5;
  const SUPPORTED_DOC_TYPES = new Set([
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.ms-excel',
    'application/msword',
    'text/csv',
    'text/html',
    'application/json',
    'application/xml',
    'text/xml',
    'application/epub+zip',
  ]);

  const isFileSupported = useCallback((f: File) => {
    return f.type.startsWith('image/') || SUPPORTED_DOC_TYPES.has(f.type);
  }, []);

  const isImageFile = (f: { name: string; dataUrl: string }) => {
    return f.dataUrl.startsWith('data:image/');
  };

  const getFileIcon = (name: string, dataUrl: string) => {
    if (isImageFile({ name, dataUrl })) return null;
    const ext = name.split('.').pop()?.toLowerCase() ?? '';
    const iconMap: Record<string, IconName> = {
      pdf: 'file', docx: 'file-text', doc: 'file-text', xlsx: 'bar-chart', xls: 'bar-chart',
      pptx: 'paperclip', csv: 'bar-chart', json: 'wrench', xml: 'wrench', html: 'globe', epub: 'book',
    };
    return iconMap[ext] ?? 'folder';
  };

  const addFiles = useCallback((files: FileList | File[]) => {
    const fileArr = Array.from(files).filter(isFileSupported);
    if (fileArr.length === 0) return;
    for (const file of fileArr) {
      if (file.size > MAX_FILE_SIZE) continue;
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = reader.result as string;
        setPendingImages(p => {
          if (p.length >= MAX_FILES) return p;
          if (p.some(img => img.dataUrl === dataUrl)) return p;
          return [...p, { id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, dataUrl, name: file.name }];
        });
      };
      reader.readAsDataURL(file);
    }
  }, [isFileSupported]);

  const removeImage = useCallback((id: string) => {
    setPendingImages(prev => prev.filter(img => img.id !== id));
  }, []);

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    const files = e.clipboardData?.files;
    if (files && files.length > 0) {
      const supported = Array.from(files).filter(isFileSupported);
      if (supported.length > 0) {
        e.preventDefault();
        addFiles(supported);
      }
    }
  }, [addFiles, isFileSupported]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    const files = e.dataTransfer?.files;
    if (files && files.length > 0) {
      addFiles(Array.from(files).filter(isFileSupported));
    }
  }, [addFiles, isFileSupported]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
  }, []);

  // ── Derived ───────────────────────────────────────────────────────────────────
  const currentAgent = agents.find(a => a.id === selectedAgent);
  /**
   * "Working" as the HEADER means it, derived ONCE for the whole header.
   *
   * `resolveAgentStatus(status, streaming)` is the same derivation the L1 sidebar dot and the
   * streaming bubble already use, so the avatar ring and the "工作中..." label cannot disagree
   * (the 2026-10-03 ghost badge came from a second, message-derived source).
   */
  const headerAgentStreaming = useAgentSessionStreaming(currentAgent?.id);
  const headerAgentWorking = !!currentAgent
    && resolveAgentStatus(currentAgent.status, headerAgentStreaming).tone === 'busy';

  // W21：停止状态在 header 名字旁明确标注，并提供与 L1 同一份管理弹窗。
  // 弹窗本体仍在 ChatTeamSidebar（单一实现）；这里只发一个「请求打开」信号。
  const [entityMenuRequest, setEntityMenuRequest] = useState<
    { kind: 'agent' | 'team'; id: string; teamId?: string; x: number; y: number; nonce: number } | null
  >(null);
  const entityMenuNonceRef = useRef(0);
  const openEntityMenu = (kind: 'agent' | 'team', id: string, teamId: string | undefined, e: React.MouseEvent) => {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    // 侧栏被折叠时先展开：菜单渲染在 L1 组件里，侧栏卸载了就无处可开。
    if (layoutLeftCollapsed) layout?.setLeftCollapsed(false);
    entityMenuNonceRef.current += 1;
    setEntityMenuRequest({ kind, id, teamId, x: rect.left, y: rect.bottom + 4, nonce: entityMenuNonceRef.current });
  };
  const headerActiveTeam = activeTeamId ? teams.find(tm => tm.id === activeTeamId) : undefined;
  const headerTeamAgents = headerActiveTeam ? agents.filter(a => a.teamId === headerActiveTeam.id) : [];
  const headerStopped = chatMode === 'direct'
    ? currentAgent?.status === 'offline'
    : headerTeamAgents.length > 0 && headerTeamAgents.every(a => a.status === 'offline');
  const isAdminUser = authUser?.role === 'owner' || authUser?.role === 'admin';
  const currentUserName = authUser?.name ?? t('page.fallbackYou');
  const lastMsg = visibleMessages[visibleMessages.length - 1];
  const isLastPending = sending && lastMsg?.sender === 'agent';
  const isLastVisualStreaming = streamingVisual && lastMsg?.sender === 'agent' && (liveStreamForView || !!previewData);
  const channelTeamMemberIds = useMemo(() => {
    if (chatMode !== 'channel') return null;
    if (activeChannel.startsWith('group:custom:')) {
      const gc = groupChats.find(g => g.channelKey === activeChannel);
      if (gc?.members) return new Set(gc.members.filter(m => m.type === 'agent').map(m => m.id));
      return null;
    }
    if (!activeTeamId) return null;
    const team = teams.find(t => t.id === activeTeamId);
    if (!team) return null;
    return new Set(team.members.filter(m => m.type === 'agent').map(m => m.id));
  }, [chatMode, activeChannel, activeTeamId, teams, groupChats]);
  const filteredAgents = agents
    .filter(a => channelTeamMemberIds ? channelTeamMemberIds.has(a.id) : true)
    .filter(a => a.name.toLowerCase().includes(mentionFilter));
  const filteredEntityItems = entityMentionItems.filter(e => e.name.toLowerCase().includes(mentionFilter));
  type MentionDropdownItem = { kind: 'agent'; agent: AgentInfo } | { kind: 'entity'; entity: EntityMentionItem };
  const allMentionItems: MentionDropdownItem[] = useMemo(() => [
    ...filteredAgents.map(a => ({ kind: 'agent' as const, agent: a })),
    ...filteredEntityItems.map(e => ({ kind: 'entity' as const, entity: e })),
  ], [filteredAgents, filteredEntityItems]);

  const activeDmUser = humans.find(h => h.id === activeDmUserId);
  const isSelfDm = activeDmUserId === authUser?.id || !activeDmUserId;

  const activeGroupChat = groupChats.find(gc => gc.channelKey === activeChannel);

  // 把「当前会话消息 + 跳转回调」注册给全局 SearchModal（聊天记录分类）。
  // 事件机制与 'markus:open-search' 同族：Team 是 lazy 页，App 不 prop-drill。
  // 跳转分两路（Owner 2026-12-21）：本地命中 = 当前会话已加载消息 → 直接
  // jumpToMessage；服务端命中（可能在别的 agent / 会话 / 频道）→ 走
  // handleFindServerResultClick 的分阶段跳转，否则跨会话点击落不准。
  useEffect(() => {
    if (mainTab !== 'chat' || previewMode) {
      window.dispatchEvent(new CustomEvent('markus:search-bridge', { detail: null }));
      return;
    }
    const team = activeTeamId ? teams.find(tm => tm.id === activeTeamId) : undefined;
    const agentName = chatMode === 'direct'
      ? currentAgent?.name
      : chatMode === 'channel'
        ? (activeGroupChat?.name ?? team?.name)
        : activeDmUser?.name;
    const sessionTitle = sessions.find(sc => sc.id === activeSessionId)?.title;
    const bridge = {
      messages: chatSearchMessages,
      onJump: handleFindServerResultClick,
      onLocalJump: jumpToMessageById,
      agentName,
      // 「Messages with <agent>」的口径：direct 模式下服务端命中也只搜该 agent
      // 的会话；channel / dm 模式不过滤（频道本身就是范围）。
      searchAgentId: chatMode === 'direct' ? selectedAgent : undefined,
      sessionTitle,
    };
    window.dispatchEvent(new CustomEvent('markus:search-bridge', { detail: bridge }));
    return () => { window.dispatchEvent(new CustomEvent('markus:search-bridge', { detail: null })); };
  }, [chatSearchMessages, jumpToMessageById, handleFindServerResultClick, mainTab, previewMode, chatMode, currentAgent?.name, activeGroupChat?.name, activeTeamId, teams, activeDmUser?.name, sessions, activeSessionId, selectedAgent]);

  // Fetch custom group chat details (with member list) when selected
  useEffect(() => {
    if (previewMode) return;
    if (!activeChannel.startsWith('group:custom:')) return;
    const gc = groupChats.find(g => g.channelKey === activeChannel);
    if (!gc || gc.members) return;
    api.groupChats.getById(gc.id).then(d => {
      if (d.chat.members) {
        setGroupChats(prev => prev.map(g => g.id === gc.id ? { ...g, members: d.chat.members } : g));
      }
    }).catch(() => {});
  }, [previewMode, activeChannel, groupChats]);

  // Load pending approvals for the agent in the active direct chat:
  //   - request_user_input (has `questions`) → banner + UserInputModal;
  //   - tool execution approvals (git writes …) → banner + ToolApprovalModal.
  // Both BLOCK the agent turn, so both need a near-field entry point, not just the bell.
  const refreshUserInputs = useCallback(async () => {
    if (previewMode || chatMode !== 'direct' || !selectedAgent) {
      setUserInputApprovals([]);
      setToolApprovals([]);
      return;
    }
    try {
      // Bypass GET dedup cache — otherwise a pre-approval poll (empty list) can
      // shadow the WS-driven refresh for up to DEDUP_TTL_MS and hide the chat card.
      invalidateApiCache('/approvals');
      const { approvals } = await api.approvals.list('pending');
      // 「是不是提问型审批」只在 lib/approvalRequested.ts 维护一份（isUserInputApproval），
      // 与事件驱动路径共用同一谓词 —— 不在这里再算一遍（R2：同一判据两套度量）。
      setUserInputApprovals(approvals.filter(a =>
        isUserInputApproval(a) &&
        ((a.details?.agentId as string | undefined) ?? a.agentId) === selectedAgent,
      ));
      setToolApprovals(selectToolApprovals(approvals, {
        agentId: selectedAgent,
        sessionId: activeSessionId && activeSessionId !== NEW_CHAT_PLACEHOLDER_ID ? activeSessionId : null,
      }));
    } catch { /* */ }
  }, [previewMode, chatMode, selectedAgent, activeSessionId]);

  // Load unread notify_user cards for the active session (mirrors user-input cards).
  const refreshSessionNotifies = useCallback(async () => {
    if (
      previewMode
      || chatMode !== 'direct'
      || !selectedAgent
      || !activeSessionId
      || activeSessionId === NEW_CHAT_PLACEHOLDER_ID
    ) {
      setSessionNotifyCards([]);
      return;
    }
    try {
      invalidateApiCache('/notifications');
      const { notifications } = await api.notifications.list(authUser?.id, true, {
        type: 'agent_report',
        limit: 30,
      });
      const cards = notifications
        .filter(n =>
          !n.read
          && n.type === 'agent_report'
          && !n.metadata?.creditExhausted
          && ((n.metadata?.agentId as string | undefined) === selectedAgent)
          && notifySessionId(n) === activeSessionId,
        )
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
        .slice(0, 5);
      setSessionNotifyCards(cards);
      // Authoritative hide-set from unread cards (clears stale optimistic ids after read).
      setHiddenNotifyMsgIds(
        cards
          .map(n => n.metadata?.messageId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      );
    } catch { /* */ }
  }, [previewMode, chatMode, selectedAgent, activeSessionId, authUser?.id]);

  // WS 连接状态：唯一事实源是 socket 的 readyState（WSClient.isConnected），
  // 不是 UI 侧自维护的第二个布尔。在线时审批横幅走事件驱动（0 周期请求），
  // 断开时 2.5s 回读才作为兜底启用（判定单点导出于 lib/approvalRequested.ts）。
  const [wsOnline, setWsOnline] = useState(() => wsClient.isConnected());
  useEffect(() => wsClient.onStateChange(setWsOnline), []);
  // 'connected' 是服务端在每次（重）连接时发的事件。首连由下面 effect 顶部的
  // 全量回读覆盖，跳过；重连时补一次回读，盖住断线窗口内创建的审批 ——
  // 服务端不重放断线期间发出的事件（`since` 参数被忽略）。
  const wsEverConnectedRef = useRef(false);

  useEffect(() => {
    refreshUserInputs();
    refreshSessionNotifies();
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (debounceTimer) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void refreshUserInputs();
        void refreshSessionNotifies();
      }, 400);
    };
    // 事件驱动的正常路径：服务端在 pending 创建的那一刻广播 `approval:requested`
    // （`hitl-service.emitApprovalRequested`），收到后**增量插入**该条横幅（按 id
    // 幂等），不重拉全量列表。payload 与 `GET /api/approvals` 条目逐字段相同
    // （契约：docs/api/guides/websocket.md §Contract: approval-requested v1 +
    // 后端 JSON 样例）；解析与分类走 lib/approvalRequested.ts，与全量路径共用
    // 同一谓词（isUserInputApproval / isToolExecutionApproval / selectToolApprovals）。
    const unsubA = wsClient.on('approval:requested', (event) => {
      if (previewMode || chatMode !== 'direct' || !selectedAgent) return;
      const approval = parseApprovalRequested(event.payload);
      if (!approval) return;
      const updaters = approvalRequestedUpdaters(approval, {
        agentId: selectedAgent,
        sessionId: activeSessionId && activeSessionId !== NEW_CHAT_PLACEHOLDER_ID ? activeSessionId : null,
      });
      setUserInputApprovals(updaters.userInput);
      setToolApprovals(updaters.tool);
    });
    // 重连补读：断线窗口内创建的审批不会靠重放送达，连接恢复时全量回读一次。
    const unsubReconnect = wsClient.on('connected', () => {
      const first = !wsEverConnectedRef.current;
      wsEverConnectedRef.current = true;
      if (first) return; // 首连：本 effect 顶部的全量回读已覆盖
      void refreshUserInputs();
    });
    // A terminal approval transition, from ANY surface — including an external
    // IM (Feishu card tap) that never touches this client. Without this the
    // banner above the composer would linger after the approval was already
    // settled elsewhere; it is derived from the pending list, so it must refresh
    // when that list changes.
    const unsubR = wsClient.on('approval:resolved', scheduleRefresh);
    const unsubN = wsClient.on('notification', scheduleRefresh);
    // Keep the in-chat card in sync when the user responds from another surface
    // (e.g. the notification bell modal) — the resolved approval drops out of the
    // pending list and the card disappears instead of looking re-submittable.
    const onNotifChanged = () => scheduleRefresh();
    window.addEventListener('markus:notifications-changed', onNotifChanged);
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubA();
      unsubReconnect();
      unsubR();
      unsubN();
      window.removeEventListener('markus:notifications-changed', onNotifChanged);
    };
    // selectedAgent / chatMode / previewMode / activeSessionId 是增量插入 handler
    // 的直接依赖（refreshUserInputs 同源于这四个，但 exhaustive-deps 不认传递性）。
  }, [refreshUserInputs, refreshSessionNotifies, previewMode, chatMode, selectedAgent, activeSessionId]);

  /**
   * 周期回读已降级为**断线兜底**：正常路径是事件驱动 —— 服务端在 pending 创建
   * 的那一刻广播 `approval:requested`，横幅在上面增量插入（Owner 2026-12-10 报的
   * 「横幅要退出聊天页再进来才看到」的根因「服务端不广播」已由后端修复，
   * tsk_417600d61bc48b16c58266d1）。WS 在线时这里 0 周期请求；仅当 socket 非 OPEN
   * （断开 / 事件可能漏收）且一轮进行中，才按 2.5s 回读 pending 列表。
   *
   * 真相仍然只有服务端那一份，回读只补触发点。有界 —— 轮次结束（sending=false）
   * 或 WS 恢复即停，不常驻轮询；移动端从后台回到前台时由 hook 立刻补一次。
   */
  usePeriodicRefresh(
    shouldPollForApprovalRequests({
      previewMode: !!previewMode,
      chatMode,
      hasSelectedAgent: !!selectedAgent,
      sending: !!sending,
      wsOnline,
    }),
    refreshUserInputs,
    2500,
  );

  // Tool approvals BLOCK the agent turn. A bell notification the user may never open
  // is not enough — so when a fresh one lands on the chat the user is actually looking
  // at, open its dialog once. Auto-open exactly once per approval id; if the user
  // dismisses it, the banner above the composer stays as their entry point.
  // 只在「审批新到达」时自动开一次弹窗——不得在用户关掉一条后连锁打开下一条。
  // 旧写法 `find(a => !autoOpenedApprovalIds.has(a.id))` 在多条 pending 时会形成
  // 「关一条弹一条」的循环，表现就像「关不掉批准弹窗」（Owner 2026-12-13 实测）。
  const prevToolApprovalIds = useRef<Set<string>>(new Set());
  useEffect(() => {
    const prev = prevToolApprovalIds.current;
    prevToolApprovalIds.current = new Set(toolApprovals.map(a => a.id));
    if (!isActive || previewMode || chatMode !== 'direct' || mainTab !== 'chat') return;
    if (activeToolApproval || activeInputModal || activeNotifyModal) return;
    const newlyArrived = toolApprovals.filter(
      a => !prev.has(a.id) && !autoOpenedApprovalIds.current.has(a.id),
    );
    const next = newlyArrived[0];
    if (!next) return;
    autoOpenedApprovalIds.current.add(next.id);
    setActiveToolApproval(next);
  }, [isActive, previewMode, chatMode, mainTab, toolApprovals, activeToolApproval, activeInputModal, activeNotifyModal]);

  const handleUserInputSubmit = useCallback(async (
    approvalId: string,
    r: { approved: boolean; comment?: string; selectedOption?: string; answers?: UserInputAnswer[] },
  ) => {
    setRespondingInputId(approvalId);
    try {
      await api.approvals.respond(approvalId, r.approved, authUser?.id, r.comment, r.selectedOption, r.answers);
      setUserInputApprovals(prev => prev.filter(a => a.id !== approvalId));
      window.dispatchEvent(new CustomEvent('markus:notifications-changed'));
    } catch {
      // 审批可能已在别处被判掉（另一个标签页 / IM / 已过期 / 行已被清理）：静默吞错
      // 会让用户卡在「点了没反应、又关不掉弹窗」的死胡同（Owner 2026-12-13 实测）。
      // 失败也必须给出口 —— 关弹窗 + 重读 pending 让服务端那一份收敛（R1：不拿本地
      // 猜测当事实；行若仍 pending 会经回读重新出现在横幅上）。
      void refreshUserInputs();
    } finally {
      setActiveInputModal(null);
      setRespondingInputId(null);
    }
  }, [authUser?.id, refreshUserInputs]);

  const handleToolApprovalDecision = useCallback(async (
    approvalId: string,
    approved: boolean,
    comment?: string,
  ) => {
    setRespondingApprovalId(approvalId);
    try {
      await api.approvals.respond(approvalId, approved, authUser?.id, comment);
      setToolApprovals(prev => prev.filter(a => a.id !== approvalId));
      window.dispatchEvent(new CustomEvent('markus:notifications-changed'));
    } catch {
      // 同上：审批已在别处判掉（或行已被清理）时，不能把用户锁在弹窗里。
      void refreshUserInputs();
    } finally {
      setActiveToolApproval(null);
      setRespondingApprovalId(null);
    }
  }, [authUser?.id, refreshUserInputs]);

  /**
   * Close the review queue and apply its landing decision.
   *
   * Landing is deferred until the queue is done (read or dismissed) so the chat does
   * not switch sessions under a modal the user is still reading. Dismissing early does
   * NOT skip the landing: the user already asked to go to this agent by clicking the
   * roster, so completing the navigation is what they expect.
   */
  const finishNotifyReview = useCallback(() => {
    setNotifyReview(null);
    const land = pendingNotifyLandingRef.current;
    pendingNotifyLandingRef.current = null;
    if (!land) return;
    pendingFocusRef.current = {
      messageId: land.messageId,
      mode: 'direct',
      agentId: land.agentId,
      sessionId: land.sessionId,
      preferMain: land.preferMain,
    };
  }, []);

  /**
   * If the user switches to another agent mid-review, drop the stale queue.
   * (Clicking two roster rows quickly used to leave a dialog for the previous agent.)
   */
  useEffect(() => {
    const reviewAgent = notifyReview?.agentId;
    if (!reviewAgent || reviewAgent === selectedAgent) return;
    setNotifyReview(null);
    pendingNotifyLandingRef.current = null;
  }, [notifyReview?.agentId, selectedAgent]);

  /**
   * Roster → agent. Besides switching the view, surface that agent's unread
   * `notify_user` reports right away.
   *
   * Why: a bell the user never opens is not an entry point, and the plain path lands on
   *「whatever session I last looked at」— where the session-scoped notification banner
   * does not match, so the reports become invisible and the user has no idea anything
   * was sent. Reviewing them here, then landing on the session they came from, closes
   * that loop.
   */
  const maybeReviewAgentNotifications = useCallback(async (agentId: string) => {
    if (previewMode || !authUser?.id || notifyReview) return;
    try {
      invalidateApiCache('/notifications');
      const { notifications } = await api.notifications.list(authUser.id, true, {
        type: 'agent_report',
        limit: 30,
      });
      const items = selectAgentReviewNotifications(notifications, agentId);
      if (items.length === 0) return;
      const landing = resolveReviewLanding(items);
      pendingNotifyLandingRef.current = landing.sessionId
        ? { agentId, sessionId: landing.sessionId, messageId: landing.messageId ?? undefined }
        : { agentId, sessionId: null, preferMain: true };
      setNotifyReview({ items, index: 0, agentId });
    } catch { /* notifications are best-effort; never block navigation */ }
  }, [previewMode, authUser?.id, notifyReview]);

  const selectAgentFromRoster = useCallback((agentId: string) => {
    setChatMode('direct');
    selectAgent(agentId);
    setMainTab('chat');
    void maybeReviewAgentNotifications(agentId);
  }, [maybeReviewAgentNotifications, selectAgent]);

  const handleNotifyAcknowledge = useCallback(async (notificationId: string) => {
    setAcknowledgingNotifyId(notificationId);
    const review = notifyReview;
    try {
      const card = review?.items.find(n => n.id === notificationId) ?? activeNotifyModal;
      const messageId = typeof card?.metadata?.messageId === 'string' ? card.metadata.messageId : null;
      await api.notifications.markRead(notificationId);
      setSessionNotifyCards(prev => prev.filter(n => n.id !== notificationId));
      if (messageId) {
        setHiddenNotifyMsgIds(prev => prev.filter(id => id !== messageId));
      }
      // Step through the queue one report at a time; only the last one closes it.
      const nextIndex = (review?.index ?? 0) + 1;
      if (review && nextIndex < review.items.length) {
        setNotifyReview({ ...review, index: nextIndex });
      } else {
        finishNotifyReview();
      }
      window.dispatchEvent(new CustomEvent('markus:notifications-changed'));
    } catch { /* */ }
    setAcknowledgingNotifyId(null);
  }, [notifyReview, activeNotifyModal, finishNotifyReview]);

  const modeTitle =
    chatMode === 'channel' ? (activeGroupChat?.name ?? activeChannel) :
    chatMode === 'direct'  ? (currentAgent?.name ?? t('page.selectAgent')) :
    chatMode === 'dm'      ? (isSelfDm ? t('chat.myNotes') : (activeDmUser?.name ?? t('page.directMessage'))) :
    t('page.chatTitle');

  const directGreetingIdx = useMemo(() => Math.floor(Math.random() * 5), [selectedAgent, activeSessionId]);
  // 空态问候语必须跟随「当前会话对象」：与 Agent 对话才用「您有什么吩咐？」；
  // 与人类（或自己）的 DM、团队频道不能用 Agent 口吻的提示语。
  const dmGreetingIdx = useMemo(() => Math.floor(Math.random() * 3), [activeDmUserId, isSelfDm, activeSessionId]);
  const emptyGreeting = useMemo(() => {
    if (chatMode === 'dm') {
      if (isSelfDm) return t(`page.placeholder.dmSelfOptions.${dmGreetingIdx}`);
      // 对方（人类）名字还没加载出来时，退回到不含名字的问候语，避免出现「给  发消息」。
      const name = activeDmUser?.name ?? '';
      return name
        ? t(`page.placeholder.dmOtherOptions.${dmGreetingIdx}`, { name })
        : t('page.placeholder.dmOtherEmpty');
    }
    if (chatMode === 'direct' && selectedAgent) return t(`page.placeholder.directOptions.${directGreetingIdx}`);
    return '';
  }, [chatMode, isSelfDm, activeDmUser?.name, dmGreetingIdx, selectedAgent, directGreetingIdx, t]);
  const isAgentOffline = chatMode === 'direct' && !!currentAgent && currentAgent.status === 'offline';
  const placeholder =
    chatMode === 'channel' ? (activeGroupChat ? t('page.placeholder.channel', { name: activeGroupChat.name }) : t('page.placeholder.channelWithMention', { name: activeChannel })) :
    chatMode === 'dm'      ? (isSelfDm ? t('page.placeholder.dmSelf') : t('page.placeholder.dmOther', { name: activeDmUser?.name ?? '' })) :
    isAgentOffline ? t('page.placeholder.agentOffline') :
    selectedAgent ? t('page.placeholder.direct') : t('page.placeholder.noAgent');

  // ── Render ────────────────────────────────────────────────────────────────────
  const showChatOnMobile = isMobile && mobileLayer === 'chat';
  // W34（Owner 2026-12-07 报障）：返回键目标已删除 L2，但旧规则仍在按
  // 「对话属于某个团队 → 回该团队页」算 hash，导致 agent 聊天页返回落到团队群聊。
  // 移动端只有两层（L1 roster / L3 chat），聊天页的上一层恒为 L1。
  const mobileChatBackHash = PAGE.TEAM;
  // Loading label: name the conversation being loaded, instead of a generic
  // "Loading conversation…" (UX: switching to a session with history should
  // not look like a brand-new chat while the history loads).
  const loadingChatLabel = useMemo(() => {
    if (chatMode === 'direct') {
      const sess = sessions.find(s => s.id === activeSessionId);
      if (sess?.title) return sess.title;
      if (currentAgent?.name) return currentAgent.name;
    }
    return (chatMode === 'channel'
      ? (activeGroupChat?.name ?? activeChannel)
      : activeDmUser?.name) || t('page.loadingChat', { defaultValue: 'Loading conversation…' });
  }, [chatMode, sessions, activeSessionId, currentAgent?.name, activeChannel, activeDmUserId, activeGroupChat?.name, activeDmUser?.name, t]);

  const isEmptyChat = mainTab === 'chat' && visibleMessages.length === 0 && !loadingChat;
  // Non-empty sessions: Cursor-style single-line composer that grows with content.
  const compactComposer = mainTab === 'chat' && visibleMessages.length > 0;
  compactComposerRef.current = compactComposer;

  // 阻塞型近场提示（提问型审批 / 工具决策审批）在场时隐藏输入框：横幅独占
  // 用户注意力。草稿存于父级 state，隐藏不丢字；审批落定后输入框自行回来。
  // notify_user 通知卡不阻塞轮次，不触发隐藏。横幅区与输入框共用这一谓词（R2）。
  const blockingPromptPending = userInputApprovals.length > 0 || toolApprovals.length > 0;

  // 提问弹窗的草稿按 approval.id 缓存在父级：关掉弹窗再点同一条横幅，
  // 之前输入的内容还在（Owner 2026-12-23）。弹窗卸载不丢草稿。
  const [inputModalDrafts, setInputModalDrafts] = useState<Record<string, Record<string, { selectedOptionIds: string[]; text: string }>>>({});

  // 自增高复测：**只在布局形态变化时**跑一次（单行↔多行切换、图片条出现）。
  // 依赖里绝不能再放 input —— onChange 已经同步测过一次，再来一次 post-paint
  // 复测就会把高度写晚一帧：第 N 帧按旧高度绘制，第 N+1 帧才把 composer 拔高，
  // 上方 flex-1 消息区随之上移 —— 用户看到的就是每键一下抖。
  useEffect(() => {
    const id = requestAnimationFrame(() => adjustTextareaHeight());
    return () => cancelAnimationFrame(id);
  }, [compactComposer, adjustTextareaHeight]);
  // 模型选择器始终在输入框下面一行（不再和 textarea 抢宽度）：输入框满宽，
  // 滚动条贴右边缘，模型名再长也只会截断自己那一行。
  const composerSlots = composerLayout();

  return (
    <div ref={teamContainerRef} className="flex-1 overflow-hidden flex relative">
      {/* ── Left sidebar (ChatTeamSidebar) — L1 (hidden in preview fullscreen) ── */}
      {!rightPanelFullscreen && <ChatTeamSidebar
        authUser={authUser}
        agents={agents}
        teams={teams}
        humans={humans}
        tasks={tasks}
        externalAgents={externalAgents}
        groupChats={groupChats}
        chatMode={chatMode}
        selectedAgent={selectedAgent}
        activeChannel={activeChannel}
        activeDmUserId={activeDmUserId}
        previewMode={previewMode}
        onSelectAgent={(agentId) => { selectAgentFromRoster(agentId); setShowMemberPanel(false); if (isMobile) enterMobileDetail(); }}
        onSelectChannel={(channelKey) => { setChatMode('channel'); setActiveChannel(channelKey); setMainTab('chat'); setShowMemberPanel(false); if (isMobile) enterMobileDetail(); }}
        onSelectDm={(userId) => { setChatMode('dm'); setActiveDmUserId(userId); setMainTab('chat'); setShowMemberPanel(false); if (isMobile) enterMobileDetail(); }}
        onSelectTeam={(teamId) => {
          // Team channels are synthetic `group:{teamId}` — do not depend on a refreshed
          // groupChats entry (that race made brand-new teams unclickable until reload).
          const teamGc = groupChats.find(gc => gc.type === 'team' && gc.teamId === teamId);
          const channelKey = teamGc?.channelKey ?? `group:${teamId}`;
          // W32：移动端不再有 L2 团队页（Owner 2026-12-07）——点 L1 团队行直接进群聊。
          setChatMode('channel');
          setActiveChannel(channelKey);
          setMainTab('chat');
          setShowMemberPanel(false);
          if (!teamGc) {
            void refreshGroupChats();
            void refreshTeams();
          }
          if (isMobile) enterMobileDetail();
        }}
        selectedTeamId={activeTeamId ?? (chatMode === 'direct' && currentAgent?.teamId ? currentAgent.teamId : null)}
        onRefreshTeams={refreshTeams}
        onRefreshAgents={refreshAgents}
        onRefreshHumans={refreshHumans}
        onRefreshGroupChats={refreshGroupChats}
        onViewProfile={handleViewProfile}
        onManageGroupMembers={(channelKey) => { setChatMode('channel'); setActiveChannel(channelKey); setMainTab('chat'); setShowMemberPanel(true); if (isMobile) enterMobileDetail(); }}
        unreadByAgent={unreadByAgent}
        unreadByChannel={unreadByChannel}
        width={isMobile ? undefined : chatSidebar.width}
        onResizeStart={isMobile ? undefined : chatSidebar.onResizeStart}
        hidden={(isMobile && mobileLayer !== 'roster') || (!isMobile && layoutLeftCollapsed)}
        onCollapse={() => layout?.setLeftCollapsed(true)}
        revealActiveSeq={l1RevealSeq}
        initialLoading={initialLoading}
        focused={!isMobile && !layoutLeftCollapsed && keyboardPane === 'l1'}
        openMenuRequest={entityMenuRequest}
      />}


      {/* ── Main area (hidden in preview fullscreen) ── */}
      {!rightPanelFullscreen && (!isMobile || showChatOnMobile) && (
      <div className={`relative overflow-hidden flex flex-col ${rightPanelPayload && autoSplit ? 'flex-[4_1_0%] min-w-0' : `flex-1 ${isMobile || rightPanelPayload ? 'min-w-0' : 'min-w-[400px]'}`}`}>
        {/* Agent browser invites float over the CHAT column (not the window edge) so
            the right panel / native browser view can never cover them. */}
        {!isMobile && <AgentBrowserInvites />}
        {/* Header */}
        <div className="shrink-0 relative pb-2">
          {isMobile ? (
            <>
              {/* Mobile Row 1: back + name + status */}
              <div className="flex items-center px-3 h-11 gap-2">
                <button
                  onClick={() => { window.location.hash = mobileChatBackHash; }}
                  className="touch-hot text-fg-secondary hover:text-fg-primary transition-colors p-1 -ml-1 shrink-0"
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
                </button>
                {/* Name + process state share ONE line, horizontally centered:
                    the state is a coloured dot, not a labelled pill, so the
                    header stays one row on a phone instead of stacking a
                    second status row under it. */}
                <div className="flex-1 min-w-0 flex items-center justify-center gap-1.5">
                  <span className="font-semibold text-sm truncate min-w-0">{modeTitle}</span>
                  {chatMode === 'direct' && currentAgent && (
                    <>
                      <AgentStatusDot agent={currentAgent} />
                    </>
                  )}
                </div>
                <button
                  onClick={() => setShowMoreMenu(o => !o)}
                  aria-label={t('page.moreActions', { defaultValue: '更多操作' })}
                  className={`touch-hot p-1.5 rounded-md transition-colors shrink-0 ${showMoreMenu ? 'bg-brand-500/15 text-brand-500' : 'text-fg-secondary'}`}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="19" cy="12" r="1.7" /></svg>
                </button>
              </div>
              {/* Everything Row 2 used to hold lives here instead. A phone has
                  no spare row for a tab strip plus three icon buttons, and the
                  tab strip made the detail view reachable by swiping — a
                  gesture that fought the horizontal swipe-back gesture. The
                  detail view is now opt-in via this menu and always exited
                  with Back, never by swiping. */}
              {showMoreMenu && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setShowMoreMenu(false)} />
                  <div className="absolute right-2 top-full z-50 w-44 py-1 bg-surface-secondary border border-border-default rounded-xl shadow-2xl shadow-black/40">
                    <button
                      onClick={() => { setShowMoreMenu(false); if (!isProfileTab(mainTab)) switchToProfile(); }}
                      className="w-full flex items-center gap-2 px-3 py-2 text-xs text-fg-secondary hover:bg-surface-overlay text-left"
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="8" r="3.5" /><path d="M5 20a7 7 0 1 1 14 0" /></svg>
                      {chatMode === 'channel' ? t('page.teamTab') : t('page.profileTab')}
                    </button>
                    <button
                      onClick={() => { setShowMoreMenu(false); dispatchSearchOpen('messages'); }}
                      className="w-full flex items-center gap-2 px-3 py-2 text-xs text-fg-secondary hover:bg-surface-overlay text-left"
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z" /></svg>
                      {t('page.findInConversation')}
                    </button>
                    {chatMode === 'direct' && !isProfileTab(mainTab) && (
                      <button
                        onClick={() => { setShowMoreMenu(false); newConversation(); }}
                        className="w-full flex items-center gap-2 px-3 py-2 text-xs text-fg-secondary hover:bg-surface-overlay text-left"
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M12 5v14M5 12h14" /></svg>
                        {t('page.newChat')}
                      </button>
                    )}
                    {chatMode === 'direct' && !isProfileTab(mainTab) && (
                      <button
                        ref={historyBtnRef}
                        onClick={() => { setShowMoreMenu(false); setShowSessions(true); }}
                        className="w-full flex items-center gap-2 px-3 py-2 text-xs text-fg-secondary hover:bg-surface-overlay text-left"
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                        {t('page.historyTitle')}
                      </button>
                    )}
                    {chatMode === 'channel' && activeGroupChat?.type === 'custom' && (
                      <button
                        onClick={() => { setShowMoreMenu(false); setShowMemberPanel(true); }}
                        className="w-full flex items-center gap-2 px-3 py-2 text-xs text-fg-secondary hover:bg-surface-overlay text-left"
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></svg>
                        {t('page.membersTitle', { defaultValue: '成员' })} ({activeGroupChat.members?.length ?? activeGroupChat.memberCount ?? 0})
                      </button>
                    )}
                  </div>
                </>
              )}
            </>
          ) : (
          /* Desktop: redesigned header with flattened tabs + inline editing */
          (() => {
            const activeTeam = activeTeamId ? teams.find(t => t.id === activeTeamId) : undefined;
            const activeTabs: MainTab[] =
              chatMode === 'direct' && selectedAgent ? AGENT_TABS
              : chatMode === 'channel' && activeTeamId ? TEAM_TAB_SET
              : ['chat'];

            const handleSaveHeaderName = async () => {
              const trimmed = headerNameDraft.trim();
              if (!trimmed) { setEditingHeaderName(false); return; }
              try {
                if (chatMode === 'direct' && selectedAgent) {
                  await api.agents.updateConfig(selectedAgent, { name: trimmed });
                  refreshAgents();
                } else if (chatMode === 'channel' && activeTeamId) {
                  await api.teams.update(activeTeamId, { name: trimmed });
                  refreshTeams();
                }
              } catch { /* */ }
              setEditingHeaderName(false);
            };

            const handleSaveHeaderDesc = async () => {
              try {
                if (chatMode === 'direct' && selectedAgent) {
                  await api.agents.updateConfig(selectedAgent, { title: headerDescDraft });
                  refreshAgents();
                } else if (chatMode === 'channel' && activeTeamId) {
                  await api.teams.update(activeTeamId, { description: headerDescDraft });
                  refreshTeams();
                }
              } catch { /* */ }
              setEditingHeaderDesc(false);
            };

            const headerName = chatMode === 'direct' ? currentAgent?.name : chatMode === 'channel' ? (activeTeam?.name ?? activeGroupChat?.name) : (activeDmUser?.name ?? '');
            const headerDesc = chatMode === 'direct' ? (currentAgent?.role || '') : chatMode === 'channel' ? (activeTeam?.description || '') : '';
            const headerAvatarUrl = chatMode === 'direct' ? currentAgent?.avatarUrl : undefined;
            const headerAvatarName = headerName || 'U';
            const showEntityInfo = (chatMode === 'direct' && selectedAgent) || (chatMode === 'channel' && activeTeamId);

            return (
            <div className="flex flex-col">
              {/* Row 1: L1/L2 toggle + avatar + name/desc + action buttons.
                  Owner 2026-12-21：顶部留白与主侧栏 header 同一口径
                  （electron-mac-top-safe + pt/pb-3；行高单点在 index.css），并且整行的
                  空白区域都是拖动区——中段名字块不再整体 no-drag。 */}
              <div data-electron-drag className="electron-mac-top-safe flex items-center px-4 pt-3 pb-3 gap-2.5">
                {/* Expand sidebars button — shown when sidebars are collapsed */}
                {layoutLeftCollapsed && !isMobile && (
                  <button
                    onClick={() => layout?.setLeftCollapsed(false)}
                    /* Owner 2026-12-22 (round 2): rail toggles carry NO brand
                       emphasis in either state — quiet gray everywhere, same
                       footprint as the collapse button (w-8 h-8, stroke 1.5). */
                    className="w-8 h-8 flex items-center justify-center rounded-lg transition-colors shrink-0 text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated"
                    title={t('page.toggleSidebar')}
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                      <line x1="9" y1="3" x2="9" y2="21" />
                    </svg>
                  </button>
                )}

                {/* Avatar */}
                {showEntityInfo && (
                  <div data-no-drag className="shrink-0">
                  {chatMode === 'channel' && activeTeamId ? (
                    <div className="w-9 h-9 rounded-xl bg-brand-600 text-on-brand flex items-center justify-center text-sm font-bold">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
                    </div>
                  ) : (
                    <div className="relative" ref={agentAvatarRef}>
                      {/* Header-level busy ring only. The streaming bubble itself
                          now uses the DSH-style elapsed footer (StreamingElapsedStatus). */}
                      {headerAgentWorking && (
                        <span className="streaming-ring" aria-hidden="true"><span className="streaming-ring-spin" /></span>
                      )}
                      <button
                        type="button"
                        onClick={() => setAgentAvatarEditing(v => !v)}
                        className="block rounded-xl shrink-0 transition-opacity hover:opacity-80 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
                        title={t('page.editAgentAvatar')}
                        aria-label={t('page.editAgentAvatar')}
                        aria-expanded={agentAvatarEditing}
                      >
                        <Avatar name={headerAvatarName} avatarUrl={headerAvatarUrl} size={36} className="rounded-xl shrink-0 pointer-events-none" />
                      </button>
                      {agentAvatarEditing && (
                        <div
                          data-no-drag
                          className="absolute z-50 top-full left-0 mt-1.5 rounded-xl bg-surface-secondary border border-border-default shadow-2xl overflow-hidden w-60"
                        >
                          <AvatarUpload
                            currentUrl={headerAvatarUrl}
                            name={headerAvatarName}
                            size={240}
                            shape="rounded"
                            targetType="agent"
                            targetId={currentAgent?.id}
                            onUploaded={(url) => {
                              // 乐观路径在前：关掉浮层、当场换图；全量刷新只用于后台对齐。
                              setAgentAvatarEditing(false);
                              patchAgentAvatar(currentAgent?.id, url);
                              refreshAgents();
                            }}
                          />
                        </div>
                      )}
                    </div>
                  )}
                  </div>
                )}

                {/* Name & Description (inline editable) — container is a drag
                    region; only the interactive name/desc themselves are no-drag. */}
                {showEntityInfo ? (
                  <div className="flex-1 min-w-0">
                    <div className="header-name-row flex items-center gap-2 min-w-0">
                      {editingHeaderName ? (
                        <input
                          ref={headerNameRef}
                          value={headerNameDraft}
                          onChange={e => setHeaderNameDraft(e.target.value)}
                          onBlur={handleSaveHeaderName}
                          onKeyDown={e => { if (e.key === 'Enter') handleSaveHeaderName(); if (e.key === 'Escape') setEditingHeaderName(false); }}
                          className="text-sm font-semibold bg-transparent border-b border-brand-500 outline-none py-0 px-0 min-w-[80px] max-w-[240px]"
                          autoFocus
                        />
                      ) : (
                        <span
                          data-no-drag
                          className="text-sm font-semibold truncate cursor-pointer hover:text-brand-500 transition-colors min-w-0"
                          onClick={() => { setHeaderNameDraft(headerName ?? ''); setEditingHeaderName(true); }}
                          title={t('chat.clickToEditName')}
                        >
                          {headerName}
                        </span>
                      )}
                      {headerAgentWorking && (
                        <span className="header-agent-working-label text-xs font-normal text-fg-tertiary shrink-0" data-testid="header-agent-working">
                          ({t('common:status.working')}<span className="working-dots" aria-hidden="true">...</span>)
                        </span>
                      )}
                      {headerStopped && (
                        <span data-testid="header-stopped-badge" className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-gray-500/20 text-gray-400 font-medium leading-none">
                          {t('common:status.offline')}
                        </span>
                      )}
                      {isAdminUser && showEntityInfo && (
                        <button
                          onClick={e => {
                            if (chatMode === 'direct' && currentAgent) openEntityMenu('agent', currentAgent.id, currentAgent.teamId, e);
                            else if (activeTeamId) openEntityMenu('team', activeTeamId, undefined, e);
                          }}
                          className="w-6 h-6 flex items-center justify-center rounded-md text-fg-muted hover:text-fg-primary hover:bg-surface-elevated transition-colors shrink-0"
                          title={t('chat.rowActions')}
                          data-testid="header-entity-manage"
                        >
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>
                        </button>
                      )}
                      {/* W23：桌面 header 去掉等待信息徽章（Owner 2026-12-07）——
                          等待状态在「概览」里看，header 只留名字 + 管理齿轮。 */}
                    </div>
                    {(chatMode === 'direct' || (chatMode === 'channel' && activeTeamId)) && (
                      editingHeaderDesc ? (
                        <input
                          ref={headerDescRef}
                          value={headerDescDraft}
                          onChange={e => setHeaderDescDraft(e.target.value)}
                          onBlur={handleSaveHeaderDesc}
                          onKeyDown={e => { if (e.key === 'Enter') handleSaveHeaderDesc(); if (e.key === 'Escape') setEditingHeaderDesc(false); }}
                          className="text-[11px] text-fg-tertiary bg-transparent border-b border-brand-500/50 outline-none py-0 px-0 w-full max-w-[400px] mt-0.5"
                          placeholder={t('chat.addTitle')}
                          autoFocus
                        />
                      ) : (
                        <div
                          data-no-drag
                          className="text-[11px] text-fg-tertiary truncate cursor-pointer hover:text-fg-secondary transition-colors mt-0.5"
                          onClick={() => { setHeaderDescDraft(headerDesc); setEditingHeaderDesc(true); }}
                          title={t('chat.clickToEditTitle')}
                        >
                          {headerDesc || 'No title'}
                        </div>
                      )
                    )}
                  </div>
                ) : (
                  <div className="flex-1 min-w-0 flex items-center gap-2">
                    <span className="font-semibold text-sm truncate">{modeTitle}</span>
                    {chatMode === 'dm' && (
                      <span className="text-xs text-fg-tertiary">
                        {isSelfDm ? t('page.privateNotepad') : ''}
                      </span>
                    )}
                  </div>
                )}

                {/* Right side buttons */}
                <div data-no-drag className="ml-auto flex items-center gap-2 shrink-0">
                  {/* Primary action first: New chat → Find → History → Side panel. */}
                  {chatMode === 'direct' && currentAgent && mainTab === 'chat' && (
                    <button
                      onClick={newConversation}
                      title={t('page.newChatKbdHint', { kbd: formatShortcutKeys(['N'], isMac) })}
                      className="text-xs font-semibold text-on-brand bg-brand-600 hover:bg-brand-700 px-3.5 py-1.5 rounded-lg shadow-sm transition-colors flex items-center gap-1"
                    >
                      {t('page.newChatButton')}
                    </button>
                  )}
                  {/* Find across the FULL history (local transcript + server FTS5).
                      Owner 2026-12-21：opens as a modal, not an inline row. */}
                  <button
                    onClick={() => dispatchSearchOpen('messages')}
                    className="p-1.5 rounded-md transition-colors text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated"
                    title={`${t('page.findInConversationHint')} (${formatShortcutKeys(['F'], isMac)})`}
                    data-testid="find-in-conversation-btn"
                  >
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M8 6h11M8 12h11M8 18h6" />
                      <circle cx="17.5" cy="17.5" r="3.5" />
                      <path strokeLinecap="round" d="M20.5 20.5L22 22" />
                    </svg>
                  </button>
                  {chatMode === 'channel' && activeGroupChat?.type === 'custom' && (
                    <button
                      onClick={() => setShowMemberPanel(!showMemberPanel)}
                      className={`text-xs px-2.5 py-1 rounded-md border transition-colors flex items-center gap-1.5 ${
                        showMemberPanel
                          ? 'bg-brand-500/15 text-brand-500 border-brand-500/30'
                          : 'text-fg-secondary hover:text-fg-primary border-border-default hover:bg-surface-elevated'
                      }`}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></svg>
                      {activeGroupChat.members?.length ?? activeGroupChat.memberCount ?? 0}
                    </button>
                  )}
                  {chatMode === 'direct' && currentAgent && mainTab === 'chat' && (
                    <button
                      ref={historyBtnRef}
                      onClick={() => setShowSessions(!showSessions)}
                      className={`p-1.5 rounded-md transition-colors ${showSessions ? 'bg-surface-overlay text-fg-primary' : 'text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated'}`}
                      title={t('page.historyTitle')}
                    >
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                    </button>
                  )}
                  {/* Owner 2026-12-21：右栏打开时这个按钮消失——关闭动作移到
                      右栏自己的右上角（同一个面板图标，见 RightPanel 关闭按钮）。
                      Owner 2026-12-22 (round 2)：开关两态都不带主题色，灰色 +
                      与 L1 开关同尺寸（见按钮内注释）。 */}
                  {!isMobile && <AgentBrowserLane />}
                  {!isMobile && layout && !rightPanelPayload && (
                    <button
                      onClick={() => layout.toggleRightPanel()}
                      /* Owner 2026-12-22 (round 2): no brand in either state;
                         footprint unified with the L1 toggle (w-8 h-8 button,
                         16px svg, 18×18 glyph, stroke 1.5) — the divider sits
                         on the RIGHT side to mirror the panel being toggled. */
                      className="w-8 h-8 flex items-center justify-center rounded-lg transition-colors shrink-0 text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated"
                      title={t('page.rightPanelToggle', { defaultValue: 'Toggle side panel' })}
                    >
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                        <line x1="15" y1="3" x2="15" y2="21" />
                      </svg>
                    </button>
                  )}
                </div>
              </div>

              {/* Row 2: Flattened tabs */}
              {activeTabs.length > 1 && (
                <div className="flex items-center gap-1 px-4 pb-1.5 overflow-x-auto scrollbar-hide">
                  {activeTabs.map(tab => (
                    <button
                      key={tab}
                      onClick={() => setMainTab(tab)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap flex items-center gap-1 ${
                        mainTab === tab
                          ? 'bg-brand-500/15 text-brand-500'
                          : 'text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated/50'
                      }`}
                    >
                      <span><Icon name={tabIcon(tab)} size={12} /></span>
                      {tabLabel(tab, t)}
                    </button>
                  ))}
                </div>
              )}
            </div>
            );
          })()
          )}

          {/* Session tab bar (direct mode, chat tab) — hide when only 1 session */}
          {chatMode === 'direct' && selectedAgent && mainTab === 'chat' && openSessionTabs.length > 1 && (() => {
            // 只认**服务端权威**（WS `session:stream_state` 推送 + 分钟级批量轮询兜底，
            // 见 lib/sessionStreamState.ts）。组件顶部已订阅 `useSessionStreamRevision()`，
            // 任何会话的存活性变化都会重渲染，后台 tab 的圆点无需先切过去。
            //
            // 这里曾 OR 三项本地副本：① 传输附着登记簿 `getStreamSession()`（实测它登记
            // 的其实是「本客户端有没有为这个会话挂着 SSE」，对后台会话天然为空）；
            // ② 视图级 `sending`；③ 当前 tab 显示缓冲的 `hasStreamingTail`。三者寿命各不
            // 相同，正是「圆点消失但仍在输出」的来源。权威换成服务端事实后，三项全删。
            const isStreamingTab = (s: ChatSessionInfo) => sessionStreamState.isStreaming(s.id);
            return (
            <div ref={sessionTabBarRef} className="flex items-center gap-0 px-3 overflow-x-auto scrollbar-hide">
              {openSessionTabs.map(s => {
                // 完整标题同时用作原生 hover tooltip：tab 自身在 max-w-[180px]
                // 处截断，只有悬停才能看全。
                const tabTitle = sessionTabTitle(s, t);
                return (
                <div
                  key={s.id}
                  data-session-tab-id={s.id}
                  title={sessionTabTooltip(s, t)}
                  className={`group flex items-center gap-1.5 px-3 py-1.5 text-xs cursor-pointer rounded-md transition-colors shrink-0 max-w-[180px] ${
                    s.id === activeSessionId
                      ? 'text-brand-500 bg-brand-500/10'
                      : 'text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated/50'
                  }`}
                  onClick={() => {
                    if (s.id === NEW_CHAT_PLACEHOLDER_ID) {
                      setActiveSessionId(NEW_CHAT_PLACEHOLDER_ID);
                      // Same view-only reset + re-pin as newConversation(): the
                      // previous session's live stream keeps its own buffer.
                      const key = currentConvKeyRef.current;
                      resetConv(key, NEW_CHAT_PLACEHOLDER_ID);
                      resetDisplay(key);
                    } else {
                      void switchSession(s);
                    }
                  }}
                >
                  {s.isMain && <span className="text-[10px] opacity-50 shrink-0">●</span>}
                  <span className="truncate">{tabTitle}</span>
                  {isStreamingTab(s) && (
                    // Same "agent working" signal as the sidebar (L1) — a blue
                    // pulsing dot, shown only while this session is generating.
                    <span
                      className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse shrink-0"
                      title={t('common:status.working')}
                      aria-label={t('common:status.working')}
                      data-testid="session-tab-streaming"
                    />
                  )}
                  {!s.isMain && (
                    <button
                      onClick={(e) => { e.stopPropagation(); closeSessionTab(s.id); }}
                      className="opacity-0 group-hover:opacity-100 text-fg-tertiary hover:text-fg-secondary transition-opacity shrink-0"
                    >
                      <Icon name="x" size={12} />
                    </button>
                  )}
                </div>
                );
              })}
            </div>
            );
          })()}

  {/* Find-in-conversation 弹窗已删除：本地 + 服务端命中统一由全局 SearchModal
      （cmd+P）的「聊天记录」分类承接（Owner 2026-12-21）。 */}
          {chatMode === 'direct' && mainTab === 'chat'
            && (openSessionTabs.find(s => s.id === activeSessionId) ?? sessions.find(s => s.id === activeSessionId))
              ?.metadata?.kind === 'evolution' && (
            <div className="px-4 py-1.5 text-[11px] text-fg-tertiary border-b border-border-default bg-surface-secondary/40">
              {t('page.messageActions.evolvedFrom')}
            </div>
          )}

          {/* Group chat member management panel */}
          {chatMode === 'channel' && activeGroupChat?.type === 'custom' && showMemberPanel && (() => {
            const gc = activeGroupChat;
            const currentMembers = gc.members ?? [];
            const allCandidates: PanelCandidate[] = [];
            for (const a of agents) {
              if (!currentMembers.some(m => m.id === a.id)) {
                allCandidates.push({ id: a.id, name: a.name, type: 'agent', subtitle: a.role || 'Agent' });
              }
            }
            for (const h of humans) {
              if (!currentMembers.some(m => m.id === h.id)) {
                allCandidates.push({ id: h.id, name: h.name, type: 'human', subtitle: h.email || h.role || '' });
              }
            }
            return (
              <GroupMemberPanel
                members={currentMembers}
                candidates={allCandidates}
                currentUserId={authUser?.id}
                memberCount={currentMembers.length}
                ownerId={gc.ownerId ?? null}
                onSetOwner={(ownerId) => {
                  // 唯一写入口：后端 PATCH 只写 group_chat_members.role 这一列。
                  // 成功后按后端新值（ownerId）刷新本地投影，不本地推断分组。
                  void api.groupChats.update(gc.id, { ownerId }).then(() => {
                    setGroupChats(prev => prev.map(g => g.id === gc.id ? {
                      ...g,
                      ownerId,
                      members: (g.members ?? []).map(m => ({
                        ...m,
                        role: ownerId && m.id === ownerId ? 'owner' as const : 'member' as const,
                      })),
                    } : g));
                  }).catch(() => {});
                }}
                onClose={() => setShowMemberPanel(false)}
                onRemoveMember={(memberId) => {
                  void api.groupChats.removeMember(gc.id, memberId).then(() => {
                    setGroupChats(prev => prev.map(g => g.id === gc.id ? { ...g, members: (g.members ?? []).filter(x => x.id !== memberId), memberCount: (g.memberCount ?? 1) - 1 } : g));
                  }).catch(() => {});
                }}
                onAddMember={(candidateId) => {
                  const c = allCandidates.find(x => x.id === candidateId);
                  if (!c) return;
                  void api.groupChats.addMember(gc.id, c.id, c.type, c.name).then(() => {
                    setGroupChats(prev => prev.map(g => g.id === gc.id ? {
                      ...g,
                      members: [...(g.members ?? []), { id: c.id, name: c.name, type: c.type }],
                      memberCount: (g.memberCount ?? 0) + 1,
                    } : g));
                  }).catch(() => {});
                }}
              />
            );
          })()}

          {/* Floating history panel — extracted to SessionHistoryPanel (#597) */}
          {chatMode === 'direct' && selectedAgent && showSessions && (
            <SessionHistoryPanel
              panelRef={historyPanelRef}
              sessions={sessions}
              sessionsLoading={sessionsLoading}
              sessionsHasMore={sessionsHasMore}
              sessionsLoadingMore={sessionsLoadingMore}
              sessionsTotal={sessionsTotal}
              renamingSessionId={renamingSessionId}
              renamingDraft={renamingDraft}
              activeSessionId={activeSessionId}
              onClose={() => setShowSessions(false)}
              onSelectSession={(s) => void switchSession(s)}
              onStartRename={startRenameSession}
              onSubmitRename={(s) => void submitRenameSession(s)}
              onCancelRename={cancelRenameSession}
              onRenameDraftChange={setRenamingDraft}
              onLoadMore={() => void loadMoreSessions()}
              onDeleteSession={handleDeleteSession}
            />
          )}
        </div>

        {/* Profile Tab — mobile: legacy full profile, desktop: headless tab content */}
        {isMobile && mainTab === 'profile' && chatMode === 'direct' && selectedAgent && (
          <div className="flex-1 overflow-y-auto">
            <AgentProfile
              agentId={selectedAgent}
              onBack={() => setMainTab('chat')}
              inline
              defaultTab={profileDefaultTab}
              initialSection={profileSection}
              highlightMailboxId={profileHighlightMailboxId}
              onSwipeBack={() => { if (isProfileTab(mainTabRef.current)) history.back(); else setMainTab('chat'); }}
              authUser={authUser}
            />
          </div>
        )}
        {isMobile && mainTab === 'profile' && chatMode === 'channel' && activeTeamId && (
          <div className="flex-1 overflow-y-auto">
            <TeamProfile
              teamId={activeTeamId}
              onBack={() => setMainTab('chat')}
              inline
              onSelectAgent={(agentId) => { setChatMode('direct'); selectAgent(agentId); setMainTab('chat'); }}
            />
          </div>
        )}

        {/* Desktop: flattened profile tab content (headless mode) */}
        {!isMobile && isProfileTab(mainTab) && chatMode === 'direct' && selectedAgent && (
          <div className="flex-1 overflow-y-auto">
            <AgentProfile
              agentId={selectedAgent}
              onBack={() => setMainTab('chat')}
              inline
              headless
              activeTab={mainTab as ProfileTab}
              initialSection={profileSection}
              highlightMailboxId={profileHighlightMailboxId}
              authUser={authUser}
            />
          </div>
        )}
        {!isMobile && isProfileTab(mainTab) && chatMode === 'channel' && activeTeamId && (
          <div className="flex-1 flex flex-col min-h-0">
            <TeamProfile
              teamId={activeTeamId}
              onBack={() => setMainTab('chat')}
              inline
              headless
              activeTab={mainTab as TeamTab}
              onSelectAgent={(agentId) => { setChatMode('direct'); selectAgent(agentId); setMainTab('chat'); }}
            />
          </div>
        )}

        {/* Chat Tab: Messages */}
        <div className={`flex-1 overflow-hidden flex flex-col relative ${isEmptyChat ? 'justify-center' : ''} ${mainTab !== 'chat' ? 'hidden' : ''}`}>
          {loadingChat && visibleMessages.length === 0 && (
            <div className="flex-1 flex flex-col items-center justify-center gap-2.5" role="status" aria-live="polite">
              <Spinner className="h-6 w-6 text-brand-400" />
              <div className="flex flex-col items-center gap-0.5">
                <span className="text-xs text-fg-tertiary animate-pulse">
                  {t('page.loadingChat', { defaultValue: 'Loading conversation…' })}
                </span>
                <span className="text-[11px] text-fg-muted max-w-[70%] truncate">{loadingChatLabel}</span>
              </div>
            </div>
          )}
          {loadingMoreVisible && (
            <div className="absolute top-0 left-0 right-0 z-10 flex justify-center pointer-events-none pt-2">
              <span className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-surface-secondary/90 backdrop-blur-sm border border-border-default shadow">
              <svg className="animate-spin h-3.5 w-3.5 text-brand-400" viewBox="0 0 24 24" fill="none">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
              </svg>
              <span className="text-xs text-fg-tertiary">{t('page.loadingEarlierMessages')}</span>
              </span>
            </div>
          )}
          {/* 跳转到搜索结果消息的等待遮罩（Owner 2026-12-22）：跨会话跳转要切 agent →
              切会话加载 → 逐页回溯历史，期间界面停在旧内容上，看着像没反应。 */}
          {jumpBusy && (
            <div
              data-jump-busy="true"
              role="status"
              aria-live="polite"
              className="absolute inset-0 z-30 flex items-center justify-center bg-surface-primary/70 backdrop-blur-[1px]"
            >
              <span className="flex items-center gap-2 px-4 py-2 rounded-full bg-surface-secondary border border-border-default shadow-lg">
                <Spinner className="h-4 w-4 text-brand-400" />
                <span className="text-xs text-fg-secondary">{t('page.jumpingToMessage')}</span>
              </span>
            </div>
          )}
          <div ref={chatScrollRef} data-swipe-owner className={`${isEmptyChat ? 'hidden' : 'flex-1'} overflow-y-auto overscroll-y-contain scrollbar-thin ${isMobile ? 'px-4 py-2' : `p-5 ${chatRightReserve}${showTurnRail ? ' pl-11' : ''}`}`} onScroll={handleChatScroll}>

          {visibleMessages.length > 0 && (
          <div style={{ height: chatVirtualizer.getTotalSize(), width: '100%', position: 'relative' }}>
            {chatVirtualizer.getVirtualItems().map(virtualRow => {
              const vIdx = virtualRow.index;
              const msg = visibleMessages[vIdx]!;
              const prevMsg = vIdx > 0 ? visibleMessages[vIdx - 1] : null;
              const curDate = getDateKey(msg.rawCreatedAt);
              const prevDate = prevMsg ? getDateKey(prevMsg.rawCreatedAt) : '';
              // Require both sides to have a date — optimistic local bubbles often omit
              // rawCreatedAt, which previously made every agent reply look like a new day ("今天").
              const showDateSep = Boolean(curDate && prevDate && curDate !== prevDate);
              const isLastMsg = vIdx === visibleMessages.length - 1;
              const isPending = isLastPending && isLastMsg;
              const isStreamingMsg = shouldPaintStreamingBubble({
                msgIsStreaming: !!msg.isStreaming,
                liveStreamForView,
                liveBubbleId: liveBubbleIdForView,
                msgId: msg.id,
              });
              // 光环 = 「这轮还在输出」，**不看有没有正文**：思考、工具调用都算输出，
              // 即使还没吐出任何文字也该让用户看到这轮是活的（老板 2026-10-18）。
              // 气泡里那列工具行的问题由 visibleTimelineBlocks 解决，不靠光环。
              const showStreamingBubble = (isLastVisualStreaming && isLastMsg) || isStreamingMsg;
              const showActions = chatMode === 'channel' || (!isStreamingMsg || msg.isStopped);

              return (
                <div
                  key={msg.id}
                  data-index={vIdx}
                  ref={chatVirtualizer.measureElement}
                  style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${virtualRow.start}px)` }}
                >
                <div className="pb-3">
                {showDateSep && (
                  <div className="flex items-center gap-3 py-2 my-1">
                    <div className="flex-1 h-px bg-border-default" />
                    <span className="text-[10px] text-fg-tertiary font-medium uppercase tracking-wider shrink-0">{formatDateLabel(msg.rawCreatedAt!, dateLabels)}</span>
                    <div className="flex-1 h-px bg-border-default" />
                  </div>
                )}
                <div id={`msg-${msg.id}`} className={`group/msg flex transition-colors rounded-lg ${isMobile ? 'gap-0' : 'gap-3'}`}>
                  {chatMode === 'channel' ? (
                    <div
                      className={`shrink-0 cursor-pointer ${isMobile ? 'hidden' : ''}`}
                      onClick={(e) => {
                        if (msg.sender === 'agent' && msg.agentId) {
                          const rect = e.currentTarget.getBoundingClientRect();
                          setAvatarPopover({ agentId: msg.agentId, top: rect.top, left: rect.right + 8 });
                        }
                      }}
                    >
                      <Avatar
                        name={msg.sender === 'user' ? currentUserName : (msg.agentName ?? t('page.fallbackAgent'))}
                        avatarUrl={msg.sender === 'user' ? authUser?.avatarUrl : agents.find(a => a.id === msg.agentId)?.avatarUrl}
                        size={32}
                        bgClass={msg.sender === 'user' ? 'bg-brand-600' : 'bg-brand-500/15 text-brand-600'}
                        className={msg.sender === 'agent' ? 'hover:ring-1 hover:ring-brand-500/40 rounded-lg' : 'rounded-lg'}
                      />
                    </div>
                  ) : (
                    <div className={`shrink-0 ${isMobile ? 'hidden' : ''}`}>
                      <Avatar
                        name={msg.sender === 'user' ? currentUserName : (msg.agentName ?? (chatMode === 'direct' ? currentAgent?.name ?? t('page.fallbackAgent') : t('page.fallbackAgent')))}
                        avatarUrl={msg.sender === 'user' ? authUser?.avatarUrl : (agents.find(a => a.id === (msg.agentId ?? (chatMode === 'direct' ? currentAgent?.id : undefined)))?.avatarUrl)}
                        size={32}
                        bgClass={msg.sender === 'user' ? 'bg-brand-600' : 'bg-brand-500/15 text-brand-600'}
                        className="rounded-lg"
                      />
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline gap-2">
                      {/* One avatar treatment for BOTH sides on mobile: same size,
                          same place (start of the name row). An agent reply used to
                          get an 18px inline avatar while the user kept a 32px column
                          avatar — the agent looked like a lesser participant. */}
                      {isMobile && (
                        <Avatar
                          name={msg.sender === 'user'
                            ? currentUserName
                            : (msg.agentName ?? (chatMode === 'direct' ? currentAgent?.name ?? t('page.fallbackAgent') : t('page.fallbackAgent')))}
                          avatarUrl={msg.sender === 'user'
                            ? authUser?.avatarUrl
                            : agents.find(a => a.id === (msg.agentId ?? (chatMode === 'direct' ? currentAgent?.id : undefined)))?.avatarUrl}
                          size={22}
                          bgClass={msg.sender === 'user' ? 'bg-brand-600' : 'bg-brand-500/15 text-brand-600'}
                          className="rounded self-center"
                        />
                      )}
                      <span className="text-sm font-medium text-fg-primary">
                        {msg.sender === 'user'
                          ? currentUserName
                          : chatMode === 'channel'
                            ? (msg.agentName ?? t('page.fallbackAgent'))
                            : <ChatAgentLink
                                name={msg.agentName ?? (chatMode === 'direct' ? currentAgent?.name ?? t('page.fallbackAgent') : t('page.fallbackAgent'))}
                                agentId={msg.agentId ?? (chatMode === 'direct' ? currentAgent?.id : undefined)}
                                agents={agents}
                                onViewProfile={handleViewProfile}
                              />
                        }
                      </span>
                    </div>
                    {msg.replyToId && msg.replyToSender && (
                      <button
                        onClick={() => {
                          const el = document.getElementById(`msg-${msg.replyToId}`);
                          if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.classList.add('bg-brand-500/10'); setTimeout(() => el.classList.remove('bg-brand-500/10'), 1500); }
                        }}
                        className="flex items-center gap-1.5 mt-0.5 mb-1 pl-2 py-0.5 border-l-2 border-brand-500/40 text-xs text-fg-tertiary hover:text-fg-secondary transition-colors cursor-pointer"
                      >
                        <span className="font-medium text-brand-500">{msg.replyToSender}</span>
                        <span className="truncate max-w-[250px]">{msg.replyToText ?? '...'}</span>
                      </button>
                    )}
                    {(() => {
                      const meta = channelThreadMeta.get(msg.id);
                      if (!meta) return null;
                      const expanded = !meta.collapsed;
                      return (
                        <button
                          data-testid={`thread-toggle-${msg.id}`}
                          onClick={() => {
                            setExpandedThreads(prev => {
                              const next = new Set(prev);
                              if (next.has(msg.id)) next.delete(msg.id);
                              else next.add(msg.id);
                              return next;
                            });
                          }}
                          className="flex items-center gap-1 mt-0.5 mb-1 pl-2 text-xs text-brand-500 hover:text-brand-400 transition-colors"
                        >
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className={expanded ? '' : '-rotate-90'}>
                            <polyline points="6 9 12 15 18 9" />
                          </svg>
                          <span>{expanded ? t('page.threadHide') : t('page.threadShow')}</span>
                          <span className="text-fg-tertiary">· {t('page.threadReplies', { count: meta.replyCount })}</span>
                        </button>
                      );
                    })()}
                    <div className={`mt-0.5 ${msg.sender === 'agent' ? 'py-1' : 'bg-surface-secondary rounded-2xl px-3.5 py-2.5 w-fit max-w-full'} ${
                      showStreamingBubble && msg.sender === 'agent' ? 'streaming-bubble' : ''
                    }`}>
                      {msg.sender === 'user'
                        ? <div className="text-sm text-fg-secondary whitespace-pre-wrap msg-break-anywhere">
                            {msg.images && msg.images.length > 0 && (
                              <div className="flex flex-wrap gap-1.5 mb-1">
                                {msg.images.map((src, idx) => (
                                  <img
                                    key={idx}
                                    src={src}
                                    alt=""
                                    className="max-w-[200px] max-h-[150px] rounded-lg object-cover cursor-pointer hover:opacity-80 transition-opacity"
                                    onClick={() => setImagePreviewSrc(src)}
                                  />
                                ))}
                              </div>
                            )}
                            {chatMode === 'channel'
                              ? renderMentionText(msg.text, agents, (agent, e) => {
                                  const rect = e.currentTarget.getBoundingClientRect();
                                  setAvatarPopover({ agentId: agent.id, top: rect.bottom, left: rect.left });
                                })
                              : <ChatChipText
                                  text={msg.text}
                                  chips={msg.sender === 'user' ? msg.chips : undefined}
                                  className="leading-relaxed"
                                  renderText={chunk => renderMentionText(chunk, agents, (agent, e) => {
                                    const rect = e.currentTarget.getBoundingClientRect();
                                    setAvatarPopover({ agentId: agent.id, top: rect.bottom, left: rect.left });
                                  })}
                                />
                            }
                          </div>
                        : msg.sender === 'agent' && chatMode === 'channel' && !(msg.segments && msg.segments.length > 0)
                          ? (isStreamingMsg && !msg.text?.trim()
                            ? <ActivityIndicator activities={activities} isActive />
                            : <ErrorBoundary
                                resetKeys={[msg.text]}
                                fallback={<div className="whitespace-pre-wrap break-words msg-break-anywhere text-sm text-fg-secondary">{msg.text}</div>}
                              >
                                <MarkdownMessage content={msg.text} className="text-sm text-fg-secondary" onMentionClick={handleMentionClick} knownNames={agentNames} />
                              </ErrorBoundary>)
                          : <ErrorBoundary
                              resetKeys={[msg.id, msg.text, msg.segments?.length, isStreamingMsg]}
                              fallback={<div className="whitespace-pre-wrap break-words msg-break-anywhere text-sm text-fg-secondary">{msg.text}</div>}
                            >
                              <AgentMessageBody
                                msg={msg}
                                isStreaming={isStreamingMsg}
                                liveActivities={isStreamingMsg ? activities : EMPTY_ACTIVITIES}
                                onMentionClick={handleMentionClick}
                                knownNames={agentNames}
                              />
                            </ErrorBoundary>
                      }
                      {msg.isNotification && (
                        <NotificationBadge priority={msg.notifyPriority} />
                      )}
                    </div>
                    {showActions && !previewMode && (
                      <div className={`transition-opacity ${msg.isStopped || msg.isError || msg.emptyReply || isMobile || msg.id === lastAgentMsgId ? 'opacity-100' : 'opacity-0 group-hover/msg:opacity-100'}`}>
                        <MessageActions
                          msg={msg}
                          onCopy={handleCopy}
                          onReply={handleReplyMsg}
                          onRemember={chatMode === 'direct' ? setRememberTarget : undefined}
                          onBranch={
                            chatMode === 'direct' && isLastMsg && msg.sender === 'agent'
                            && !isStreamingMsg && !msg.isError && !msg.emptyReply && !msg.isStopped
                            && activeSessionId && activeSessionId !== NEW_CHAT_PLACEHOLDER_ID
                              ? handleBranchFromMessage
                              : undefined
                          }
                          branching={branchingMsgId === msg.id}
                          showRemember={chatMode === 'direct'}
                          isCopied={copiedMsgId === msg.id}
                          appendix={
                            chatMode === 'direct' && activeSessionId && activeSessionId !== NEW_CHAT_PLACEHOLDER_ID
                              ? <SessionCacheBadgeHost sessionId={activeSessionId} messageId={msg.id} placeholderId={NEW_CHAT_PLACEHOLDER_ID} />
                              : undefined
                          }
                          timeMeta={{
                            text: formatSmartTime(msg.time, msg.rawCreatedAt, dateLabels),
                            title: msg.rawCreatedAt ? new Date(msg.rawCreatedAt).toLocaleString() : undefined,
                          }}
                        />
                      </div>
                    )}
                  </div>
                </div>
                </div>
                </div>
              );
            })}
          </div>
          )}
          <div ref={messagesEnd} />

          {/* Scroll to bottom — floats over the transcript.
              Must contribute ZERO height to the scroll content. Whether this
              affordance is shown is decided by `scrollHeight - clientHeight -
              scrollTop`; if it occupies space inside the scroller, showing it
              grows scrollHeight by its own height (measured: 42px), which flips
              the decision that governs it — a bistable loop right around the
              bottom threshold, visible as endless flicker. Clicking the button
              never hit it because the jump lands on the true bottom, where the
              distance is 0 either way.
              So: a zero-height sticky anchor, and the pill absolutely positioned
              inside it. The affordance can no longer influence its own trigger. */}
          <ScrollToBottomAffordance
            show={showScrollBtn && mainTab === 'chat'}
            newMsgCount={newMsgCount}
            label={t('page.scrollToBottom')}
            newMsgLabel={t('page.newMessages', { count: newMsgCount })}
            onClick={() => {
              // Explicit jump = the user handing the viewport back.
              resumeChatScrollFollow();
              scrollChatToBottom('smooth');
            }}
          />
        </div>

        {/* 轮次导航轨（Owner 2026-12-22）：聊天区左侧，显示轮次 + 当前轮次；
            悬停浮窗看该轮提问（一行）与回答前缀（三行）；点击平滑跳到该轮。
            桌面端才有；移动端宽屏不够放。 */}
        {showTurnRail && (
          <div
            className="pointer-events-none absolute left-0.5 z-20 -translate-y-1/2"
            style={{ top: chatViewportH > 0 ? chatViewportH / 2 : '50%' }}
          >
            <TurnRail
              turns={chatTurns}
              activeIndex={activeTurnIndex}
              onSelect={onSelectTurn}
              labelFor={(n) => t('page.turnLabel', { n })}
              maxHeight={turnRailMaxHeight}
            />
          </div>
        )}

        {/* Avatar popover */}
        {avatarPopover && (() => {
          const popAgent = agents.find(a => a.id === avatarPopover.agentId);
          if (!popAgent) return null;
          return (
            <AvatarPopover
              agent={popAgent}
              anchorRect={{ top: avatarPopover.top, left: avatarPopover.left }}
              onClose={() => setAvatarPopover(null)}
              onViewProfile={handleViewProfile}
            />
          );
        })()}

        {/* Empty state greeting (above input when no messages) */}
        {isEmptyChat && (emptyGreeting || placeholder) && (
          <div className="text-center mb-4">
            <h2 className="text-xl font-semibold text-fg-primary">{emptyGreeting || placeholder}</h2>
          </div>
        )}

        {/* Pending user-input / notify_user cards for this direct-chat session */}
        {chatMode === 'direct' && (blockingPromptPending || sessionNotifyCards.length > 0) && (
          <div className={`${isMobile ? 'px-3 py-2' : 'px-5 py-3'} shrink-0 ${isEmptyChat ? '' : chatRightReserve}`}>
            <div className={`${isMobile ? '' : `${CHAT_COLUMN.widthClass} mx-auto`} flex flex-col gap-1.5`}>
              {userInputApprovals.map(a => (
                <button
                  key={a.id}
                  onClick={() => setActiveInputModal(a)}
                  className="w-full text-left min-h-[160px] rounded-xl border border-border-default bg-surface-elevated hover:border-brand-500/50 transition-colors flex items-stretch overflow-hidden shadow-sm"
                >
                  {/* 品牌色左轨：「轮次在等你」的安静标记，取代满卡琥珀的警示感
                      （Owner 2026-12-23：「配色像出错了，很吓人」）。 */}
                  <span className="w-1 shrink-0 bg-brand-500" aria-hidden="true" />
                  {/* 邮件版式（Owner 2026-12-23）：标题行（徽章+标题+时间）在上、
                      正文居中、发件人签名行在下；标题/正文/发件人左缘对齐
                      （与徽章同列），CTA 沉到内容右下角。 */}
                  <span className="flex-1 min-w-0 px-5 py-3.5 flex flex-col gap-1">
                    {/* 标题行：标题 + 时间（徽章已去掉，Owner 2026-12-23；
                        标题/正文/发件人全部靠左对齐） */}
                    <span className="flex items-center gap-2 min-w-0">
                      <span className="min-w-0 text-base font-semibold text-fg-primary leading-snug line-clamp-1">{a.title}</span>
                      <span className="shrink-0 text-[11px] text-fg-tertiary whitespace-nowrap">{formatSmartTime(a.requestedAt, a.requestedAt, dateLabels)}</span>
                    </span>
                    {/* 正文预览（信件内容） */}
                    <span className="text-[13px] text-fg-secondary leading-relaxed line-clamp-2">
                      {a.questions?.[0]?.prompt ?? t('page.userInputPrompt', { count: a.questions?.length ?? 1, defaultValue: `${a.questions?.length ?? 1} question(s) awaiting your response` })}
                      {(a.questions?.length ?? 0) > 1 && (
                        <> · {t('page.userInputMoreCount', { count: a.questions?.length ?? 0, defaultValue: '{{count}} questions total' })}</>
                      )}
                    </span>
                    {/* 签名行：发件人 */}
                    <span className="mt-auto flex items-center gap-2 min-w-0 pt-1">
                      {a.agentName && (
                        <span className="text-xs text-fg-tertiary truncate">{t('page.approvalSource', { agent: a.agentName, defaultValue: 'From {{agent}}' })}</span>
                      )}
                    </span>
                  </span>
                  {/* 品牌色 CTA：沉到内容右下角（Owner 2026-12-23） */}
                  <span className="shrink-0 self-end mr-5 mb-3.5 px-4 py-2 rounded-lg bg-brand-600 text-on-brand text-sm font-medium inline-flex items-center gap-1.5">
                    {t('page.userInputRespond', { defaultValue: 'Respond' })}
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6" /></svg>
                  </span>
                </button>
              ))}
              {toolApprovals.map(a => (
                <button
                  key={a.id}
                  onClick={() => setActiveToolApproval(a)}
                  className="w-full text-left min-h-[160px] rounded-xl border border-border-default bg-surface-elevated hover:border-brand-500/50 transition-colors flex items-stretch overflow-hidden shadow-sm"
                >
                  <span className="w-1 shrink-0 bg-brand-500" aria-hidden="true" />
                  {/* 与提问横幅同构的邮件版式。 */}
                  <span className="flex-1 min-w-0 px-5 py-3.5 flex flex-col gap-1">
                    {/* 标题行：标题 + 时间（与提问横幅同构） */}
                    <span className="flex items-center gap-2 min-w-0">
                      <span className="min-w-0 text-base font-semibold text-fg-primary leading-snug line-clamp-1">{a.title}</span>
                      <span className="shrink-0 text-[11px] text-fg-tertiary whitespace-nowrap">{formatSmartTime(a.requestedAt, a.requestedAt, dateLabels)}</span>
                    </span>
                    {/* 正文预览 */}
                    <span className="text-[13px] text-fg-secondary leading-relaxed line-clamp-2">
                      {(() => {
                        const toolName = typeof a.details?.toolName === 'string' ? a.details.toolName : '';
                        const desc = (a.description ?? '').trim();
                        if (desc) return toolName ? `${toolName} · ${desc}` : desc;
                        return toolName || t('page.toolApprovalPrompt', { defaultValue: 'Tool execution awaiting your approval' });
                      })()}
                    </span>
                    {/* 签名行：发件人 */}
                    <span className="mt-auto flex items-center gap-2 min-w-0 pt-1">
                      {a.agentName && (
                        <span className="text-xs text-fg-tertiary truncate">{t('page.approvalSource', { agent: a.agentName, defaultValue: 'From {{agent}}' })}</span>
                      )}
                    </span>
                  </span>
                  <span className="shrink-0 self-end mr-5 mb-3.5 px-4 py-2 rounded-lg bg-brand-600 text-on-brand text-sm font-medium inline-flex items-center gap-1.5">
                    {t('page.toolApprovalReview', { defaultValue: 'Review' })}
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6" /></svg>
                  </span>
                </button>
              ))}
              {sessionNotifyCards.map(n => {
                const isHigh = n.priority === 'high' || n.priority === 'urgent';
                return (
                  <button
                    key={n.id}
                    onClick={() => setNotifyReview({ items: [n], index: 0 })}
                    className={`w-full text-left px-3.5 py-2.5 rounded-xl border transition-colors flex items-center gap-3 ${
                      isHigh
                        ? 'border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/15'
                        : 'border-blue-500/40 bg-blue-500/10 hover:bg-blue-500/15'
                    }`}
                  >
                    <span className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${
                      isHigh ? 'bg-amber-500/20 text-amber-500' : 'bg-blue-500/20 text-blue-500'
                    }`}>
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                        <path d="M13.73 21a2 2 0 0 1-3.46 0" />
                      </svg>
                    </span>
                    <span className="flex-1 min-w-0">
                      <span className="flex items-baseline gap-1.5 min-w-0">
                        <span className="flex-1 text-sm font-medium text-fg-primary truncate">{notifTitle(n, t)}</span>
                        <span className="text-[10px] text-fg-tertiary shrink-0 whitespace-nowrap" title={formatExactTime(n.createdAt, i18n.language)}>{timeAgo(n.createdAt, t)}</span>
                      </span>
                      <span className="block text-xs text-fg-tertiary truncate">
                        {notifBody(n, t).replace(/\s+/g, ' ').trim() || t('page.notifyUserPrompt', { defaultValue: 'Agent notification awaiting your attention' })}
                      </span>
                    </span>
                    <span className={`text-xs font-medium shrink-0 inline-flex items-center gap-1 ${isHigh ? 'text-amber-500' : 'text-blue-500'}`}>
                      {t('page.notifyUserView', { defaultValue: 'View' })}
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6" /></svg>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
        {activeInputModal && (
          <UserInputModal
            approval={activeInputModal}
            submitting={respondingInputId === activeInputModal.id}
            readOnly={activeInputModal.status !== 'pending'}
            initialDrafts={inputModalDrafts[activeInputModal.id]}
            onDraftsChange={(d) => setInputModalDrafts(prev => ({ ...prev, [activeInputModal.id]: d }))}
            onClose={() => setActiveInputModal(null)}
            onSubmit={(r) => handleUserInputSubmit(activeInputModal.id, r)}
          />
        )}
        {activeToolApproval && (
          <ToolApprovalModal
            approval={activeToolApproval}
            submitting={respondingApprovalId === activeToolApproval.id}
            readOnly={activeToolApproval.status !== 'pending'}
            onClose={() => setActiveToolApproval(null)}
            onDecision={(approved, comment) => handleToolApprovalDecision(activeToolApproval.id, approved, comment)}
          />
        )}
        {activeNotifyModal && (
          <NotifyUserModal
            notification={activeNotifyModal}
            agentName={currentAgent?.name}
            acknowledging={acknowledgingNotifyId === activeNotifyModal.id}
            index={notifyReview?.index ?? 0}
            total={notifyReview?.items.length ?? 1}
            onClose={finishNotifyReview}
            onAcknowledge={() => handleNotifyAcknowledge(activeNotifyModal.id)}
          />
        )}
        {rememberTarget && (
          <RememberModal
            busy={rememberBusy}
            onConfirm={(note) => { void handleRememberConfirm(note); }}
            onCancel={() => { if (!rememberBusy) setRememberTarget(null); }}
          />
        )}

        {/* Input (only in chat tab) — 阻塞型提示在场时整体隐藏（含用量脚注与
            Shift+Enter 提示）：横幅独占近场。草稿在父级 state，隐藏不丢。 */}
        {!blockingPromptPending && (
        <div data-keep-edit-focus className={`${isMobile ? 'px-3 py-2' : 'px-5 py-3'} relative shrink-0 ${isEmptyChat ? '' : chatRightReserve}`} onDrop={handleDrop} onDragOver={handleDragOver}>
          <div className={`bg-surface-primary border border-border-default shadow-lg shadow-black/10 ${
            isMobile
              ? `${compactComposer ? 'rounded-2xl p-2' : 'rounded-2xl p-3'}`
              : `${compactComposer ? 'rounded-2xl p-2' : 'rounded-2xl p-3'} ${CHAT_COLUMN.widthClass} mx-auto`
          }`}>
          {mentionDropdown && allMentionItems.length > 0 && (
            <div className="absolute bottom-full left-4 mb-1 bg-surface-elevated border border-border-default rounded-lg shadow-xl overflow-hidden z-10 max-h-64 max-w-xs w-72 overflow-y-auto">
              <div className="px-3 py-1.5 text-[10px] text-fg-tertiary font-medium uppercase tracking-wider border-b border-border-default">
                {t('page.mentionAgent')}
              </div>
              {allMentionItems.map((item, i) => item.kind === 'agent' ? (
                <button
                  key={`agt-${item.agent.id}`}
                  ref={el => { if (i === mentionSelectedIndex && el) el.scrollIntoView({ block: 'nearest' }); }}
                  onClick={() => insertMention(item.agent.name)}
                  onMouseEnter={() => setMentionSelectedIndex(i)}
                  className={`w-full text-left px-4 py-2 text-sm flex items-center gap-2 transition-colors ${
                    i === mentionSelectedIndex ? 'bg-brand-500/15 text-brand-500' : 'text-fg-secondary hover:bg-surface-overlay'
                  }`}
                >
                  <Avatar name={item.agent.name} avatarUrl={item.agent.avatarUrl} size={24} bgClass="bg-brand-500/20 text-brand-500" />
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-surface-overlay text-fg-tertiary shrink-0">{t('page.mentionType.agent')}</span>
                  <span className="flex-1 min-w-0 truncate">{item.agent.name}</span>
                  <span className="text-xs text-fg-tertiary ml-auto shrink-0">{item.agent.role}</span>
                </button>
              ) : (
                <button
                  key={`${item.entity.entityType}-${item.entity.id}`}
                  ref={el => { if (i === mentionSelectedIndex && el) el.scrollIntoView({ block: 'nearest' }); }}
                  onClick={() => insertMention(item.entity.name, item.entity.entityType, item.entity.id)}
                  onMouseEnter={() => setMentionSelectedIndex(i)}
                  className={`w-full text-left px-4 py-2 text-sm flex items-center gap-2 transition-colors ${
                    i === mentionSelectedIndex ? 'bg-brand-500/15 text-brand-500' : 'text-fg-secondary hover:bg-surface-overlay'
                  }`}
                >
                  <span className="w-6 h-6 flex items-center justify-center text-sm shrink-0">{ <Icon name={((ENTITY_TYPE_ICON as Record<string, IconName>)[item.entity.entityType] ?? 'file')} size={14} /> }</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-surface-overlay text-fg-tertiary shrink-0">{t(`page.mentionType.${item.entity.entityType}`, { defaultValue: item.entity.entityType })}</span>
                  <span className="flex-1 min-w-0 truncate">{item.entity.name}</span>
                  <span className="text-xs text-fg-tertiary ml-auto shrink-0">{item.entity.role}</span>
                </button>
              ))}
            </div>
          )}
          {slashDropdown && filteredSlashCmds.length > 0 && (
            <div className="absolute bottom-full left-4 mb-1 bg-surface-elevated border border-border-default rounded-lg shadow-xl overflow-hidden z-10 max-h-64 max-w-xs w-72 overflow-y-auto">
              <div className="px-3 py-1.5 text-[10px] text-fg-tertiary font-medium uppercase tracking-wider border-b border-border-default">
                {t('page.slashSkill')}
              </div>
              {filteredSlashCmds.map((cmd, i) => (
                <button
                  key={cmd.name}
                  ref={el => { if (i === slashSelectedIndex && el) el.scrollIntoView({ block: 'nearest' }); }}
                  onClick={() => insertSlashCommand(cmd)}
                  onMouseEnter={() => setSlashSelectedIndex(i)}
                  className={`w-full text-left px-4 py-2 text-sm flex items-center gap-2 transition-colors ${
                    i === slashSelectedIndex ? 'bg-brand-500/15 text-brand-500' : 'text-fg-secondary hover:bg-surface-overlay'
                  }`}
                >
                  <span className="text-xs w-5 h-5 flex items-center justify-center shrink-0"><Icon name="wrench" size={11} /></span>
                  <span className="flex-1 min-w-0 truncate font-mono text-[13px]">/{cmd.name}</span>
                  <span className="text-[10px] text-fg-tertiary ml-auto shrink-0 max-w-[100px] truncate">{cmd.description}</span>
                </button>
              ))}
            </div>
          )}
          {chatContext.length > 0 && (
            <div className="flex items-center gap-1.5 mb-2 flex-wrap" data-chip-strip>
              {chatContext.map(chip => (
                <ChatChipPill
                  key={chip.id}
                  kind={chip.kind}
                  label={chip.label}
                  title={chip.content}
                  removeLabel={t('common:remove', { defaultValue: 'Remove' })}
                  onRemove={() => {
                    const res = removeChip({ text: input, chips: chatContext }, chip.id);
                    setInput(res.draft.text);
                    setChatContext(res.draft.chips);
                  }}
                />
              ))}
            </div>
          )}
          {pendingImages.length > 0 && (
            <div className="flex items-center gap-2 mb-2 overflow-x-auto pb-1">
              {pendingImages.map(img => (
                <div key={img.id} className="relative group/img shrink-0">
                  {isImageFile(img) ? (
                    <img src={img.dataUrl} alt={img.name} className="w-16 h-16 rounded-lg object-cover border border-border-default" />
                  ) : (
                    <div className="w-16 h-16 rounded-lg border border-border-default bg-surface-elevated flex flex-col items-center justify-center gap-0.5" title={img.name}>
                      <span className="leading-none">{getFileIcon(img.name, img.dataUrl) && <Icon name={getFileIcon(img.name, img.dataUrl)!} size={16} />}</span>
                      <span className="text-[9px] text-fg-tertiary truncate max-w-[56px] px-0.5">{img.name.split('.').pop()?.toUpperCase()}</span>
                    </div>
                  )}
                  <button
                    onClick={() => removeImage(img.id)}
                    className="absolute -top-1.5 -right-1.5 w-5 h-5 bg-surface-secondary border border-gray-600 rounded-full flex items-center justify-center text-fg-secondary hover:text-red-500 hover:border-red-500 text-xs opacity-0 group-hover/img:opacity-100 transition-opacity"
                  >
                    ×
                  </button>
                </div>
              ))}
              {pendingImages.length < MAX_FILES && (
                <button
                  onClick={() => fileInputRef.current?.click()}
                  className="w-16 h-16 rounded-lg border border-dashed border-gray-600 flex items-center justify-center text-fg-tertiary hover:text-fg-secondary hover:border-gray-400 transition-colors shrink-0"
                  title={t('page.addMoreFiles')}
                >
                  <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 5v14M5 12h14" /></svg>
                </button>
              )}
            </div>
          )}
          {pendingImages.length > 0 && pendingImages.some(f => isImageFile(f)) && currentAgent && currentAgent.modelSupportsVision === false && (
            <div className="text-[10px] text-amber-500/80 mb-1.5 flex items-center gap-1">
              <svg className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 9v4m0 4h.01M12 2L2 22h20L12 2z" strokeLinecap="round" strokeLinejoin="round" /></svg>
              {t('page.visionWarning')}
            </div>
          )}
          <input ref={fileInputRef} type="file" accept="image/*,.pdf,.docx,.xlsx,.pptx,.xls,.doc,.csv,.json,.xml,.html,.epub" multiple className="hidden" onChange={e => { if (e.target.files) addFiles(e.target.files); e.target.value = ''; }} />
          {chatReplyTo && (
            <div className="flex items-center gap-2 mb-2 px-3 py-1.5 bg-surface-elevated rounded-lg border border-border-default/50">
              <div className="flex-1 min-w-0 pl-2 border-l-2 border-brand-500/50">
                <span className="text-[11px] font-medium text-brand-500">{chatReplyTo.sender}</span>
                <p className="text-[11px] text-fg-tertiary truncate">{chatReplyTo.text}</p>
              </div>
              <button onClick={() => setChatReplyTo(null)} className="text-fg-tertiary hover:text-fg-secondary shrink-0 p-0.5">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
              </button>
            </div>
          )}
          <div className={composerSlots.root}>
            <div className={composerSlots.mainRow}>
              <button
                onClick={() => fileInputRef.current?.click()}
                disabled={chatMode === 'direct' && (!selectedAgent || isAgentOffline)}
                className={`${compactComposer ? 'p-1.5 touch-hot' : 'px-2.5 py-2.5'} text-fg-tertiary hover:text-fg-secondary disabled:opacity-40 transition-colors rounded-xl hover:bg-surface-elevated shrink-0 self-end mb-0.5`}
                title={t('page.attachFilesTitle')}
              >
                <svg className={compactComposer ? 'w-[18px] h-[18px]' : 'w-5 h-5'} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                  <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
              <textarea
                ref={textareaRef}
                value={input}
                onFocus={handleComposerFocus}
                onBlur={handleComposerBlur}
                onChange={e => {
                  handleInputChange(e.target.value);
                  adjustTextareaHeight();
                }}
                onKeyDown={e => {
                  // IME composition guard (中文/日文/韩文输入法):
                  // While the input method is composing (e.g. pinyin), pressing
                  // Enter commits the composition into the textarea, NOT send.
                  const nat = e.nativeEvent;
                  if (nat.isComposing === true || nat.keyCode === 229) return;
                  if (mentionDropdown && allMentionItems.length > 0) {
                    const isUp = e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p');
                    const isDown = e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n');
                    const isSelect = e.key === 'Enter' || e.key === 'Tab';
                    const isClose = e.key === 'Escape';
                    if (isUp) { e.preventDefault(); setMentionSelectedIndex(prev => (prev - 1 + allMentionItems.length) % allMentionItems.length); return; }
                    if (isDown) { e.preventDefault(); setMentionSelectedIndex(prev => (prev + 1) % allMentionItems.length); return; }
                    if (isSelect) {
                      e.preventDefault();
                      const sel = allMentionItems[mentionSelectedIndex];
                      if (sel) {
                        if (sel.kind === 'agent') insertMention(sel.agent.name);
                        else insertMention(sel.entity.name, sel.entity.entityType, sel.entity.id);
                      }
                      return;
                    }
                    if (isClose) { e.preventDefault(); setMentionDropdown(false); return; }
                  }
                  if (slashDropdown && filteredSlashCmds.length > 0) {
                    const isUp = e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p');
                    const isDown = e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n');
                    const isSelect = e.key === 'Enter' || e.key === 'Tab';
                    const isClose = e.key === 'Escape';
                    if (isUp) { e.preventDefault(); setSlashSelectedIndex(prev => (prev - 1 + filteredSlashCmds.length) % filteredSlashCmds.length); return; }
                    if (isDown) { e.preventDefault(); setSlashSelectedIndex(prev => (prev + 1) % filteredSlashCmds.length); return; }
                    if (isSelect) { e.preventDefault(); const cmd = filteredSlashCmds[slashSelectedIndex]; if (cmd) insertSlashCommand(cmd); return; }
                    if (isClose) { e.preventDefault(); setSlashDropdown(false); return; }
                  }
                  // Escape leaves the composer so JK/HL on the current keyboard pane work again.
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.currentTarget.blur();
                    return;
                  }
                  // Chips are ranges, so "delete one character of it" has no
                  // meaning — Backspace/Delete next to a chip removes the WHOLE
                  // chip. Done here (not in reconcileEdit) because only the key
                  // event knows the user meant to step over the token.
                  if ((e.key === 'Backspace' || e.key === 'Delete') && chatContext.length > 0) {
                    const el = textareaRef.current;
                    if (el && el.selectionStart === el.selectionEnd) {
                      const caret = el.selectionStart ?? 0;
                      const hit = chatContext.find(c => e.key === 'Backspace'
                        ? caret > c.start && caret <= c.end
                        : caret >= c.start && caret < c.end);
                      if (hit) {
                        e.preventDefault();
                        const res = removeChip({ text: input, chips: chatContext }, hit.id);
                        setInput(res.draft.text);
                        setChatContext(res.draft.chips);
                        requestAnimationFrame(() => {
                          const node = textareaRef.current;
                          if (node) node.setSelectionRange(res.caret, res.caret);
                        });
                        return;
                      }
                    }
                  }
                  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendFromComposer(); }
                }}
                onPaste={handlePaste}
                placeholder={placeholder}
                disabled={chatMode === 'direct' && (!selectedAgent || isAgentOffline)}
                rows={compactComposer ? 1 : 2}
                // 满宽（模型选择器已在下面一行，不再和它抢宽度）：输入框占满
                // 卡片宽度，滚动条贴右边缘。min-w-0 是 flex 子项能正确收缩的
                // 前提，这一行只剩回形针一个 shrink-0，不会再被压成竖排。
                className={`flex-1 min-w-0 w-full bg-transparent rounded-xl text-sm outline-none disabled:opacity-40 transition-colors resize-none overflow-y-auto leading-relaxed placeholder:text-fg-secondary ${
                  compactComposer ? 'px-2 py-1.5' : 'px-4 py-3'
                }`}
                style={{
                  minHeight: compactComposer ? '36px' : '52px',
                  maxHeight: `${composerMaxHeightPx(compactComposer)}px`,
                }}
              />
            </div>
            <div className={composerSlots.toolbar}>
              {chatMode === 'direct' && (
                <ChatModelMenu
                  value={agentBoundModel}
                  agentId={selectedAgent}
                  disabled={!selectedAgent || isAgentOffline}
                  reasoningEffort={agentReasoningEffort}
                  onSelectReasoningEffort={(level, scope) => {
                    if (scope === 'agent') setAgentReasoningEffort(level);
                    void applyChatReasoningEffortSelection(level, scope, selectedAgent).catch(() => { /* ignore */ });
                  }}
                  onSelect={(sel, scope) => {
                    if (scope === 'agent') {
                      // Bind the model to the AGENT: every session of this agent
                      // then shows (and uses) it — no per-session divergence.
                      setAgentBoundModel(sel);
                      void applyChatModelSelection(sel, scope, selectedAgent).catch(() => { /* ignore */ });
                      return;
                    }
                    // Global pick: update global routing AND reset the current
                    // agent to "follow global" — so the shown label equals both
                    // the global default and the agent's actual model (no
                    // ambiguity). The agent no longer carries a model of its own,
                    // so the label falls back to the global default.
                    setAgentBoundModel(null);
                    void applyChatModelSelection(sel, scope, selectedAgent).catch(() => { /* ignore */ });
                  }}
                />
              )}
              {(chatMode === 'direct' ? sending && liveStreamForView : sending) && chatMode !== 'dm' ? (
                <button
                  onClick={stopSending}
                  className={`${compactComposer ? 'w-8 h-8 rounded-full flex items-center justify-center touch-hot' : 'px-3 py-2.5 rounded-xl'} bg-red-600 hover:bg-red-500 text-white text-sm transition-colors`}
                  title={t('page.stopAgent')}
                >
                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="currentColor">
                    <rect x="4" y="4" width="16" height="16" rx="2" />
                  </svg>
                </button>
              ) : (
                <button
                  onClick={() => sendFromComposer()}
                  disabled={(chatMode === 'direct' && (!selectedAgent || isAgentOffline)) || (!input.trim() && pendingImages.length === 0)}
                  className={
                    compactComposer
                      ? 'w-8 h-8 rounded-full flex items-center justify-center touch-hot bg-brand-600 hover:bg-brand-500 disabled:opacity-40 text-on-brand transition-colors'
                      : 'px-5 py-2.5 bg-brand-600 hover:bg-brand-500 disabled:opacity-40 text-on-brand text-sm rounded-xl transition-colors'
                  }
                  title={t('common:send')}
                >
                  {compactComposer ? (
                    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                      <path d="M12 19V5M5 12l7-7 7 7" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  ) : (
                    t('common:send')
                  )}
                </button>
              )}
            </div>
          </div>
          </div>
          {/* 会话用量脚注只属于 direct 会话（有 sessionId 的那种）。群聊 / 私聊
              （channel / dm）没有「当前会话」——activeSessionId 会残留上一个
              direct 会话的 id，挂上脚注就把别的会话的数字带进群聊输入框下面。
              与消息气泡里的 SessionCacheBadgeHost 同一条 direct 闸门。 */}
          {chatMode === 'direct' && (
            <SessionUsageFooter
              sessionId={activeSessionId}
              placeholderId={NEW_CHAT_PLACEHOLDER_ID}
              busy={sending}
              refreshKey={`${visibleMessages.length}:${sending ? 1 : 0}:${lastAgentMsgId ?? ''}`}
            />
          )}
          {/* Shift+Enter hint — only while the user is typing (any composer mode).
              Shares the composer box's width wrapper (CHAT_COLUMN token) so it
              lines up with the input's right edge, not the chat column's (which
              is far wider whenever the right panel is closed). */}
          {(input.trim() || pendingImages.length > 0) && (
            <div className={`mt-0.5 flex justify-end px-1 pointer-events-none select-none ${isMobile ? '' : `${CHAT_COLUMN.widthClass} mx-auto`}`}>
              <span className="text-[10px] text-fg-tertiary/80">{t('common:shiftEnterHint')}</span>
            </div>
          )}
        </div>
        )}
        </div>
      </div>
      )}

      {/* ── Right-side resource panel (preview / selection-to-agent) ── */}
      {!isMobile && rightPanelPayload && collapseRightPanel && (
        <RightPanel
          payload={rightPanelPayload}
          onClose={collapseRightPanel}
          width={rightPanelFullscreen ? containerWidth : effectiveRightPanelWidth}
          autoFlex={autoSplit && !rightPanelFullscreen}
          autoFlexMinWidth={panelMinWidthFor(maxRightPanelWidth)}
          onResizeStart={onRightPanelResizeStart}
          onAddToChat={chip => {
            // Right panel hands over { kind, label, content }; the composer owns
            // chip identity (ids are what the range model deletes by).
            let seq = 0;
            const normalized = normalizeChip(chip, () => `ctx_${Date.now()}_${++seq}`, t('chatChip.defaultLabel'));
            if (normalized) addChatContext(normalized);
          }}
          tabs={rightPanelTabs}
          activeTabId={activeRightPanelTabId}
          onSelectTab={layout?.setActiveRightPanelTab}
          onCloseTab={layout?.closeRightPanelTab}
          onNewTab={() => {
            if (!openRightPanel) return;
            if (layout?.rightPanelMode === 'terminal') {
              const terminalId = `term_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
              openRightPanel({
                kind: 'terminal',
                terminalId,
                title: 'Terminal',
              });
              return;
            }
            const browserId = `eb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
            openRightPanel({
              kind: 'url',
              url: 'about:blank',
              title: 'New Tab',
              browserId,
            });
          }}
          /* P2-11（review 2026-12-21）：持久化 mode 的池 tabs=0 时面板内容区是
             空白。给一个显式的「打开 Terminal / Browser」空态引导，点击等价于
             onNewTab（同一动作，不造第二个事实源）。 */
          emptyStateAction={rightPanelTabs.length === 0 ? () => {
            if (!openRightPanel) return;
            if (layout?.rightPanelMode === 'terminal') {
              const terminalId = `term_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
              openRightPanel({ kind: 'terminal', terminalId, title: 'Terminal' });
            } else {
              const browserId = `eb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
              openRightPanel({ kind: 'url', url: 'about:blank', title: 'New Tab', browserId });
            }
          } : undefined}
          fullscreen={rightPanelFullscreen}
          onToggleFullscreen={layout?.toggleRightPanelFullscreen}
          onBrowserMeta={layout?.updateRightPanelBrowserTab
            ? (browserId, meta) => layout.updateRightPanelBrowserTab(browserId, meta)
            : undefined}
          panelMode={layout?.rightPanelMode ?? 'browser'}
          onPanelModeChange={(mode) => layout?.switchRightPanelMode(mode)}
          onTerminalMeta={layout?.updateRightPanelTerminalTab
            ? (terminalId, meta) => layout.updateRightPanelTerminalTab(terminalId, meta)
            : undefined}
          onOpenUrlFromTerminal={(url) => {
            if (!openRightPanel) return;
            const browserId = `eb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
            openRightPanel({ kind: 'url', url, title: url, browserId });
          }}
          onOpenPathFromTerminal={(path) => {
            openRightPanel?.({ kind: 'file', path, title: path.split(/[/\\]/).pop() || path });
          }}
        />
      )}

      {imagePreviewSrc && (
        <ImagePreviewModal src={imagePreviewSrc} onClose={() => setImagePreviewSrc(null)} />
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
    </div>
  );
}

/**
 * Compact process-state marker for the mobile chat header: colour + icon only,
 * sitting right next to the name so the header needs a single row.
 *
 * Same authority as the desktop badge (resolveAgentStatus + the server-side
 * stream state) — this is a smaller presentation of one fact, not a second
 * opinion about it.
 */
function AgentStatusDot({ agent }: { agent: AgentInfo }) {
  const { t } = useTranslation(['common']);
  const streamingHere = useAgentSessionStreaming(agent.id);
  const status = resolveAgentStatus(agent.status, streamingHere);
  const label = status.labelKey ? t(`common:${status.labelKey}`) : '';
  return (
    <span
      className={`shrink-0 w-2 h-2 rounded-full ${status.dotClass} ${status.tone === 'busy' ? 'animate-pulse' : ''}`}
      title={label}
      aria-label={label}
    />
  );
}
