import { useEffect, useLayoutEffect, useState, useCallback, useMemo, useRef, memo, lazy, Suspense, useSyncExternalStore } from 'react';
import { type PageId, PAGE, resolvePageId, getPageFromHash, hashPath, pageToHash, MOBILE_REDIRECTS, L0_NAV_PAGES, PAGES_WITH_L1, PAGE_TITLES } from './routes.ts';
import { setNativeBrowserPagePaintAllowed } from './lib/nativeBrowserOverlay.ts';
import {
  handleAgentBrowserPageEvent,
  hydrateAgentBrowserPages,
  isAgentBrowserEvent,
  isAgentBrowserId,
  requestAgentBrowserPresentation,
  syncAgentBrowserViewing,
} from './lib/agentBrowser.ts';
// W10(MB-1)：resolveForViewport 与 useIsMobile 共用同一断点查询串（token 单点，见 lib/breakpoints.ts）。
import { MOBILE_MQL } from './lib/breakpoints.ts';
import { isEphemeralAuthBrowserUrl } from './lib/browserAuthUrl.ts';
import { useNavRingSwipe, ringStep, currentRingSub, requestRingSub } from './lib/navRing.ts';
import { requestHistoryModal } from './lib/historyModal.ts';
import { useAttentionBadge } from './lib/useAttentionBadge.ts';
import { useNotificationSounds } from './hooks/useNotificationSounds.ts';
import { HomePage } from './pages/Home.tsx';

const TeamPage = lazy(() => import('./pages/Team.tsx').then(m => ({ default: m.TeamPage })));
const Settings = lazy(() => import('./pages/Settings.tsx').then(m => ({ default: m.Settings })));
const StorePage = lazy(() => import('./pages/Store.tsx').then(m => ({ default: m.StorePage })));
const AgentBuilder = lazy(() => import('./pages/AgentBuilder.tsx').then(m => ({ default: m.AgentBuilder })));
const WorkPage = lazy(() => import('./pages/Work.tsx').then(m => ({ default: m.WorkPage })));
const DeliverablesPage = lazy(() => import('./pages/Deliverables.tsx').then(m => ({ default: m.DeliverablesPage })));
const SearchPage = lazy(() => import('./pages/Search.tsx').then(m => ({ default: m.SearchPage })));
// C9-E · 只读事实审计页（owner/admin 深链；不在导航栏里）
const AuditFactsPage = lazy(() => import('./pages/AuditFacts.tsx').then(m => ({ default: m.default })));
import { canViewFactsAudit } from './pages/AuditFacts.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { Sidebar } from './components/Sidebar.tsx';
import { BottomNav } from './components/BottomNav.tsx';
import { MobileBuilderTabs } from './components/MobileBuilderTabs.tsx';
import { MobileDrawer } from './components/MobileDrawer.tsx';
import { UpdateNotice, hasDesktopUpdater } from './components/UpdateNotice.tsx';
import { Onboarding } from './components/Onboarding.tsx';
import { Login, InviteSetup } from './pages/Login.tsx';
import { ChangePassword } from './pages/ChangePassword.tsx';
import { api, hubApi, clearHubLocalCache, AUTH_EXPIRED_EVENT, resetAuthExpiredNotice, type AuthUser, wsClient } from './api.ts';
import { fetchLlmSettings } from './lib/llmSettingsCache.ts';
import { navBus } from './navBus.ts';
import { useResizablePanel } from './hooks/useResizablePanel.ts';
import { useLayout, useKeyboardPane, isBrowserTabReopenSuppressed } from './contexts/LayoutContext.tsx';
import { useTheme } from './hooks/useTheme.ts';
import { useIsMobile } from './hooks/useIsMobile.ts';
import { isElectron } from './hooks/useElectron.ts';
import { getDocScrollBlocked, subscribeDocScrollBlocked } from './lib/mobileDocScroll.ts';
import { getMobileNavDepths, getMobileNavDepthsServer, isTopLevelPage, subscribeMobileNavDepth } from './lib/mobileNavDepth.ts';
import { prefetch, PREFETCH_KEYS } from './prefetchCache.ts';
import { useTranslation } from 'react-i18next';
import { SearchModal } from './components/SearchModal.tsx';
import { ShortcutsHelpModal } from './components/ShortcutsHelpModal.tsx';
import { EditProfileModal } from './components/EditProfileModal.tsx';
import { FilePreviewHost } from './components/FilePathLink.tsx';
import { isEditableTarget, isXtermTarget, terminalOwnsCtrlLetter } from './lib/keyboard-shortcuts.ts';
import { applyLessonKeyPress, type LessonKeyEvent } from './lib/shortcut-lessons.ts';
import { knownTerminalIds, rememberTerminalId } from './lib/known-terminals.ts';
import { isUserOnboarded, markUserOnboarded, clearUserOnboarded } from './lib/onboarding.ts';
import { shouldShowLanNotice, acknowledgeLanNotice } from './lib/lanNotice.ts';

/**
 * Inactive page slot = NOT LAYOUT, NOT PAINT, NOT STYLE.
 *
 * `visibility: hidden` looked cheap and was not: a hidden-but-laid-out subtree
 * still participates in style recalc and layout on every frame of the whole
 * document. Since every visited page stays mounted for the life of the app
 * (that is the point — chat streams and scroll state survive a page switch),
 * the cost grew with the number of pages the user had opened:
 *
 *   measured (renderer, 120Hz, real app):
 *     2 slots mounted   (~1.8k nodes)  → page switch: 0 long tasks, max frame 15ms
 *     7 slots mounted   (~15k nodes)   → page switch: 3–4 long tasks, ~200ms blocked,
 *                                        max frame 66–84ms (visible stutter)
 *     …same 7 slots, hidden with `display:none` instead:
 *                                      → 0 long tasks, max frame 15–18ms, idle 8.3ms
 *
 * Same DOM, same React state, same node count — only the hidden slots stopped
 * being laid out. That is why the desktop app (long-lived document) degraded
 * while a fresh web tab / the right-panel view stayed fast.
 *
 * `display: none` keeps React state (the component stays mounted) and drops the
 * subtree from layout/paint/style; it also removes it from the a11y tree, which
 * `visibility: hidden` did not.
 *
 * Cost of the change: a page that measures itself once on mount now measures
 * 0×0 while inactive, so anything size-dependent (charts, virtualized lists)
 * must re-measure on reveal — pages get `data-page-active="true"` plus a
 * `markus:page-shown` event on the slot (see PageSlot).
 */
const HIDDEN_STYLE: React.CSSProperties = {
  display: 'none',
};

/**
 * Push the browser's current language/timezone to the server if they differ
 * from what's stored, so the agent can localize prompts (language + timezone).
 */
function syncLocalePreferences(user: AuthUser): void {
  try {
    const locale = navigator.language;
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const prev = user.preferences ?? {};
    if (prev.locale === locale && prev.timezone === timezone) return;
    api.auth.updatePreferences({ locale, timezone }).catch(() => {});
  } catch { /* Intl / navigator unavailable */ }
}

function PageFallback({ docScroll }: { docScroll?: boolean } = {}) {
  const { t } = useTranslation('common');
  return (
    <div className={`flex-1 flex items-center justify-center text-fg-tertiary text-sm animate-pulse ${docScroll ? 'min-h-[50dvh]' : ''}`}>
      {t('loading')}
    </div>
  );
}

/**
 * What a page shows when its render threw.
 *
 * The alternative is a blank window: React unmounts the whole tree when no
 * boundary catches the error, so the user loses the nav, the error text and any
 * hint of what happened. This keeps the shell alive and puts the failure where
 * the user was working, with the one action that can help (retry) plus the
 * message an engineer needs to fix it.
 */
function PageError({ error, onRetry, docScroll }: { error: Error; onRetry: () => void; docScroll?: boolean }) {
  const { t } = useTranslation('common');
  return (
    <div className={`flex-1 flex items-center justify-center p-8 ${docScroll ? 'min-h-[50dvh]' : ''}`}>
      <div className="max-w-md w-full text-center space-y-3">
        <h3 className="text-sm font-medium text-fg-primary">{t('pageErrorTitle')}</h3>
        <p className="text-xs text-fg-tertiary leading-relaxed">{t('pageErrorHint')}</p>
        <pre className="text-[11px] text-left whitespace-pre-wrap break-words bg-surface-elevated rounded-lg p-3 text-fg-secondary max-h-40 overflow-auto">{error.message}</pre>
        <button
          type="button"
          onClick={onRetry}
          className="px-3 py-1.5 text-[11px] bg-brand-600 hover:bg-brand-500 text-on-brand rounded-lg font-medium"
        >
          {t('pageErrorRetry')}
        </button>
      </div>
    </div>
  );
}

const PageSlot = memo(function PageSlot({
  id, activePage, docScroll, children,
}: {
  id: PageId;
  activePage: PageId;
  /** Mobile document-root scrolling: demote this slot to a plain block so the
   *  page's own `flex-1` becomes inert and content flows into the document. */
  docScroll?: boolean;
  children: React.ReactNode;
}) {
  const active = id === activePage;
  const ref = useRef<HTMLDivElement | null>(null);
  const wasActive = useRef(active);
  // A page hidden with `display: none` measures 0×0, so size-dependent work done
  // on mount (charts, virtualized lists, editors) has to be re-measured when the
  // page comes back. Signal it once per reveal — only on an actual transition, so
  // the first mount does not get a spurious extra pass.
  useEffect(() => {
    if (active && !wasActive.current && ref.current) {
      ref.current.dispatchEvent(new CustomEvent('markus:page-shown', { bubbles: true }));
    }
    wasActive.current = active;
  }, [active]);
  return (
    <div
      ref={ref}
      data-page-slot
      data-page-active={active ? 'true' : 'false'}
      className={docScroll ? 'block overflow-hidden' : 'flex-1 overflow-hidden flex flex-col'}
      style={active ? undefined : HIDDEN_STYLE}
    >
      <Suspense fallback={<PageFallback docScroll={docScroll} />}>
        {/*
         * A page that throws during render must not take the whole app down.
         * Without a boundary React unmounts the entire tree and the user sees a
         * white window with no error — the exact shape of the 2026-11-01 bug,
         * where one bad `requirements.tags` row (a string, not an array) made
         * `(req.tags ?? []).join()` throw inside WorkPage and the whole UI
         * vanished. The read boundary now normalises that data; this keeps any
         * *future* render bug visible and survivable instead of silent and
         * total. `resetKeys` retries on page switch, so a transient error does
         * not stick until a full reload.
         */}
        <ErrorBoundary
          resetKeys={[id, active]}
          fallback={(error, reset) => (
            <PageError error={error} onRetry={reset} docScroll={docScroll} />
          )}
        >
          {children}
        </ErrorBoundary>
      </Suspense>
    </div>
  );
}, (prev, next) => {
  if (prev.docScroll !== next.docScroll) return false;
  const wasVisible = prev.id === prev.activePage;
  const isVisible = next.id === next.activePage;
  if (wasVisible !== isVisible) return false;
  if (isVisible) return prev.children === next.children;
  return true;
});

// Preserve sub-path hashes (e.g. #team/d) across page switches
const _savedPageHashes: Record<string, string> = {};
/**
 * LN-14 writer consolidation: the ONLY write path into `_savedPageHashes`.
 * `full === null` clears the entry — a plain page hash is not a sub-route and
 * must not be restored as one.
 */
function rememberPageHash(base: string, full: string | null) {
  if (full) _savedPageHashes[base] = full;
  else delete _savedPageHashes[base];
}

// Resolve a page for the current viewport: on mobile some pages are folded into
// others (e.g. Store lives inside the Assets page), so apply MOBILE_REDIRECTS.
// W15(MB-9)：Electron 桌面壳的窄窗不是手机 —— 重定向与 useIsMobile 同源判定，
// 唯一判定点在 hooks/useIsMobile.ts，这里只消费同一条件，不另造状态。
function resolveForViewport(p: PageId): PageId {
  if (!isElectron() && typeof window !== 'undefined' && window.matchMedia(MOBILE_MQL).matches) {
    return MOBILE_REDIRECTS[p] ?? p;
  }
  return p;
}

function initialPage(): PageId {
  return resolveForViewport(getPageFromHash());
}

export function App() {
  const { t } = useTranslation('common');
  const [page, setPage] = useState<PageId>(initialPage);
  // 全屏引导向导只由「登录首次」「邀请流」显式触发（见 onLogin / inviteMatch），
  // 初始恒为 false。恢复会话（auth.me）的已登录用户绝不被引导打扰。
  const [showOnboarding, setShowOnboarding] = useState(false);
  const isMobile = useIsMobile();
  // Mobile document-root scrolling: on phones (<= 767px) we let <html>/<body>
  // scroll so the browser can auto-hide its own toolbar. Excluded on Team, whose
  // chat relies on a virtualized INNER scroll container that must keep its height.
  // The chat layer keeps an inner scroller (its message list is virtualized and
  // bound to an inner element), so it opts out of document scrolling; every other
  // mobile page lets the document scroll so the browser toolbar can auto-hide.
  const chatLayerNeedsInnerScroll = useSyncExternalStore(
    subscribeDocScrollBlocked, getDocScrollBlocked, () => false,
  );
  const docScroll = isMobile && !(page === PAGE.TEAM && chatLayerNeedsInnerScroll);
  // The bottom nav belongs to TOP-LEVEL pages only: a page that drilled into a
  // detail view declares depth > 0 and gets the full screen. Scoped by owner so
  // a stale declaration from a page you just left can never hide today's nav.
  const navDepths = useSyncExternalStore(subscribeMobileNavDepth, getMobileNavDepths, getMobileNavDepthsServer);
  const showBottomNav = isMobile && page !== PAGE.SETTINGS && page !== PAGE.SEARCH && isTopLevelPage(navDepths, page);
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('mobile-doc-scroll', docScroll);
    return () => { root.classList.remove('mobile-doc-scroll'); };
  }, [docScroll]);
  // Mobile document scrolling makes the document the single scroller shared by
  // every page. Always start a page at the top: restoring a previous position
  // (or inheriting the outgoing page's, which gets clamped) can land the page at
  // its bottom — where it can no longer scroll, so the browser toolbar stops
  // auto-hiding and the feature looks broken.
  useLayoutEffect(() => {
    if (!docScroll) return;
    window.scrollTo(0, 0);
  }, [page, docScroll]);
  const theme = useTheme();
  const sidebar = useResizablePanel({
    side: 'left',
    defaultWidth: 160,
    minWidth: 140,
    maxWidth: 400,
    collapsedWidth: 64,
    // Owner 2026-12-23：主侧边栏的默认态是收起（省屏幕空间）；展开的唯一入口
    // 是 logo 按钮，且会被持久化记住。
    defaultCollapsed: true,
    storageKey: 'markus_sidebar',
  });
  const [mountedPages, setMountedPages] = useState<Set<PageId>>(() => new Set([initialPage()]));
  const [authUser, setAuthUser] = useState<AuthUser | null | 'loading'>('loading');
  const [showEditProfile, setShowEditProfile] = useState(false);
  const [systemInitialized, setSystemInitialized] = useState<boolean | null>(null);
  const [authStatus, setAuthStatus] = useState<{ hasOwner: boolean; hasMultipleUsers: boolean }>({ hasOwner: false, hasMultipleUsers: false });
  const [skipOnboardingProfile, setSkipOnboardingProfile] = useState(false);
  const [mustChangePassword, setMustChangePassword] = useState(false);
  const [llmConfigured, setLlmConfigured] = useState<boolean | null>(null);
  const [llmBannerDismissed, setLlmBannerDismissed] = useState(false);
  // Shown once per app launch when the API is reachable from the LAN (default
  // bind is 0.0.0.0). Dismissal is session-scoped on purpose — this is a
  // standing reminder, not a one-time-ever popup.
  const [lanNotice, setLanNotice] = useState<{ host: string } | null>(null);
  const [lanNoticeDismissed, setLanNoticeDismissed] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<{ latestVersion: string; currentVersion: string } | null>(null);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(() => {
    const stored = localStorage.getItem('markus_update_dismissed');
    return stored ? stored : null;
  });
  const [showSearchModal, setShowSearchModal] = useState(false);
  const [searchInitialCategory, setSearchInitialCategory] = useState<import('./components/SearchModal.tsx').SearchCategory | undefined>(undefined);
  /** Team chat 注册的「聊天记录」搜索桥（消息源 + 跳转回调），见 Team.tsx 的 markus:search-bridge。 */
  const [searchBridge, setSearchBridge] = useState<{
    messages: import('./lib/chatSearch.ts').ChatSearchableMessage[];
    onJump: (r: import('./api.ts').SearchResult) => void;
    onLocalJump: (messageId: string) => void;
    agentName?: string;
    /** 服务端搜索按该 agent 过滤（「Messages with <agent>」的口径，Owner 2026-12-21）。 */
    searchAgentId?: string;
    sessionTitle?: string;
  } | null>(null);
  const [showShortcutsHelp, setShowShortcutsHelp] = useState(false);

  const layout = useLayout();
  const keyboardPaneCtx = useKeyboardPane();
  const toggleLeftCollapsed = layout?.toggleLeftCollapsed;
  const setLeftCollapsed = layout?.setLeftCollapsed;

  // L1 收起 ⇒ L0 图标栏联动收起（Owner 2026-12-23：「无论通过何种方式收起侧边栏
  // 时，应该也收起主侧边栏；打开其他侧边栏时不需要打开主侧边栏」）。
  // 联动逻辑住在 LayoutContext（leftCollapsed false→true 边沿触发一次），
  // App 只提供 L0 的写者；L1 展开不触发——L0 只认 logo 按钮。
  const setRailsCollapseHook = layout?.setRailsCollapseHook;
  const setSidebarCollapsed = sidebar.setCollapsed;
  useEffect(() => {
    setRailsCollapseHook?.(() => setSidebarCollapsed(true));
    return () => setRailsCollapseHook?.(null);
  }, [setRailsCollapseHook, setSidebarCollapsed]);
  const keyboardPane = keyboardPaneCtx?.keyboardPane ?? 'l0';
  const setKeyboardPane = keyboardPaneCtx?.setKeyboardPane;
  const l0FocusPageId = layout?.l0FocusPageId ?? null;
  const setL0FocusPageId = layout?.setL0FocusPageId;
  const pageRef = useRef(page);
  pageRef.current = page;

  // P2-10（review 2026-12-21）：document.title 随路由更新。
  // 此前标题恒为 app 默认值，多标签页无法区分、浏览器历史条目同名。
  // 词表与侧栏同源（nav:<pageId>），标题不会和可见导航漂移。
  useEffect(() => {
    const key = PAGE_TITLES[page];
    if (!key) return;
    document.title = `${t(`nav:${key}`)} · Markus`;
  }, [page, t]);
  // LN-14: the settings-return fact has ONE owner — navBus._settingsReturnPage
  // (written below when entering Settings). The old `pageBeforeSettingsRef`
  // mirror here was written and never read.
  const toggleRightPanel = layout?.toggleRightPanel;
  const toggleTerminalPanel = layout?.toggleTerminalPanel;
  const cycleRightPanelTab = layout?.cycleRightPanelTab;
  const activateRightPanelTabAt = layout?.activateRightPanelTabAt;
  const openNewRightPanelTab = layout?.openNewRightPanelTab;
  const rightPanelOpen = layout?.rightPanelOpen ?? false;
  const activeRightPanelTabId = layout?.activeRightPanelTabId ?? null;

  // When the agent opens/selects/closes an embedded browser page, mirror it into the right panel.
  const openRightPanel = layout?.openRightPanel;
  const closeRightPanelTab = layout?.closeRightPanelTab;
  const updateRightPanelBrowserTab = layout?.updateRightPanelBrowserTab;
  const updateRightPanelTerminalTab = layout?.updateRightPanelTerminalTab;
  const rightPanelTabsRef = useRef(layout?.rightPanelTabs);
  rightPanelTabsRef.current = layout?.rightPanelTabs;
  // Agent-owned pages (agent_page_*) never touch the right panel: they feed the
  // Agent browser lane + non-blocking invitations (lib/agentBrowser). One
  // listener for page events + `present_page` requests; also hydrates live agent
  // pages after a renderer reload.
  useEffect(() => {
    // Mobile has no embedded-browser surface (lane / invites / right panel are
    // desktop-only): do not register the agent-browser listeners or hydrate a
    // lane there — a narrow Electron window must not accumulate invisible state.
    if (isMobile) return;
    const api = window.markusDesktop?.browser;
    const onPageEvent = api?.onPageEvent;
    if (!onPageEvent) return;
    const offPage = onPageEvent((event) => {
      if (!isAgentBrowserEvent(event)) return;
      handleAgentBrowserPageEvent(event);
      if (!event.browserId) return;
      if (event.type === 'closed') {
        // The agent closed its page: drop any right-panel tab showing it (unbind only).
        const tab = rightPanelTabsRef.current?.find(t => t.payload.kind === 'url' && t.payload.browserId === event.browserId);
        if (tab && closeRightPanelTab) closeRightPanelTab(tab.id);
        return;
      }
      // If the user is viewing this page in the right panel, keep the tab metadata in step.
      if (updateRightPanelBrowserTab) {
        updateRightPanelBrowserTab(event.browserId, {
          ...(event.url ? { url: event.url } : {}),
          ...(event.title ? { title: event.title } : {}),
          ...(event.pageId != null ? { pageId: event.pageId } : {}),
        });
      }
    });
    const offPresent = api?.onPresentationRequest?.((request) => {
      requestAgentBrowserPresentation(request);
    });
    let cancelled = false;
    const refreshPages = () => {
      void api?.listPages?.().then((res) => {
        if (!cancelled && res?.ok) hydrateAgentBrowserPages(res.pages ?? []);
      }).catch(() => { /* IPC unavailable */ });
    };
    refreshPages();
    // WS reconnect: page events may have been missed while disconnected — re-list
    // and reconcile (hydrate drops ghosts, adds pages created meanwhile).
    const offConn = wsClient.onStateChange((connected) => { if (connected) refreshPages(); });
    return () => { cancelled = true; offPage(); offPresent?.(); offConn(); };
  }, [isMobile, closeRightPanelTab, updateRightPanelBrowserTab]);

  useEffect(() => {
    const onPageEvent = window.markusDesktop?.browser?.onPageEvent;
    if (!onPageEvent || !openRightPanel) return;
    return onPageEvent((event) => {
      // Agent pages belong to the Agent browser lane, never to the user's panel.
      if (isAgentBrowserEvent(event)) return;
      if (event.type === 'closed') {
        const tab = rightPanelTabsRef.current?.find(
          t => t.payload.kind === 'url' && t.payload.browserId === event.browserId,
        );
        if (tab && closeRightPanelTab) closeRightPanelTab(tab.id);
        return;
      }
      if (event.type === 'navigated') {
        // Never sync Magic / OAuth into a panel tab (desktop should open externally).
        if (event.url && isEphemeralAuthBrowserUrl(event.url)) return;
        if (event.browserId && updateRightPanelBrowserTab) {
          updateRightPanelBrowserTab(event.browserId, {
            url: event.url,
            title: event.title || event.url,
          });
        }
        return;
      }
      if (event.type === 'opened' || event.type === 'selected') {
        if (!event.url && !event.browserId) return;
        // UI-owned preview hosts (eb_*) already have a panel tab — never re-open
        // them from native events (selected/opened after destroy looks like "can't close").
        if (event.browserId.startsWith('eb_')) return;
        // User just closed this browserId; ignore in-flight create/select echoes.
        if (isBrowserTabReopenSuppressed(event.browserId)) return;
        // Stale Magic / OAuth URLs must not become right-panel tabs.
        if (event.url && isEphemeralAuthBrowserUrl(event.url)) return;
        openRightPanel({
          kind: 'url',
          url: event.url || 'about:blank',
          title: event.title || event.url || 'Browser',
          browserId: event.browserId,
          pageId: event.pageId,
        });
      }
    });
  }, [openRightPanel, closeRightPanelTab, updateRightPanelBrowserTab]);

  // Mirror agent/desktop terminal open/select/close into the right panel.
  // IMPORTANT: UI already creates term_* tabs before PTY create/select. Re-calling
  // openRightPanel on those echoes steals mode back from Browser (globe click) and
  // remounts xterm in a flicker loop.
  useEffect(() => {
    const onEvent = window.markusDesktop?.terminal?.onEvent;
    if (!onEvent || !openRightPanel) return;
    return onEvent((event) => {
      if (event.type === 'closed') {
        const tab = rightPanelTabsRef.current?.find(
          t => t.payload.kind === 'terminal' && t.payload.terminalId === event.id,
        );
        // Only remove UI tab if still present; LayoutContext destroy already closed PTY.
        if (tab && closeRightPanelTab) closeRightPanelTab(tab.id);
        return;
      }
      if (event.type === 'cwd') {
        if (event.cwd) updateRightPanelTerminalTab?.(event.id, { cwd: event.cwd });
        return;
      }
      if (event.type === 'selected') {
        // Never force-open / steal mode on select echoes from the active xterm.
        if (event.title || event.cwd) {
          updateRightPanelTerminalTab?.(event.id, { title: event.title, cwd: event.cwd });
        }
        return;
      }
      if (event.type === 'opened') {
        if (knownTerminalIds.has(event.id)) {
          if (event.title || event.cwd) {
            updateRightPanelTerminalTab?.(event.id, { title: event.title, cwd: event.cwd });
          }
          return;
        }
        rememberTerminalId(event.id);
        openRightPanel({
          kind: 'terminal',
          terminalId: event.id,
          title: event.title || 'Terminal',
          cwd: event.cwd,
        });
      }
    });
  }, [openRightPanel, closeRightPanelTab, updateRightPanelTerminalTab]);

  // PTY exit → close tab (multi) or replace with a fresh shell (sole tab).
  const handleTerminalExit = layout?.handleTerminalExit;
  useEffect(() => {
    const onExit = window.markusDesktop?.terminal?.onExit;
    if (!onExit || !handleTerminalExit) return;
    return onExit((event) => {
      handleTerminalExit(event.id);
    });
  }, [handleTerminalExit]);

  // Native WebContentsViews paint above HTML. Gate them synchronously in
  // useLayoutEffect (before paint) so leaving Team / closing the panel does
  // not leave a ghost browser over Overview/Settings for multiple frames.
  // The right panel IS the viewer for agent pages: mirror "the active panel tab
  // is an agent page" into the store (lane 查看中 badge + unseen suppression).
  const activeAgentBrowserId = layout?.rightPanelOpen && layout?.rightPanel?.kind === 'url' && isAgentBrowserId(layout.rightPanel.browserId)
    ? layout.rightPanel.browserId!
    : null;
  useEffect(() => {
    syncAgentBrowserViewing(activeAgentBrowserId);
  }, [activeAgentBrowserId]);

  useLayoutEffect(() => {
    const allow = page === PAGE.TEAM && rightPanelOpen && layout?.rightPanelMode === 'browser';
    setNativeBrowserPagePaintAllowed(allow);
  }, [page, rightPanelOpen, layout?.rightPanelMode]);

  // Fresh renderer load: never inherit a stuck native view from a prior session.
  // keepAgent: an agent page is a session resource — a renderer reload must not
  // park/hide it (same option the right-panel hide paths pass).
  useEffect(() => {
    void window.markusDesktop?.browser?.hideAll?.({ keepAgent: true });
  }, []);

  // Warm the heaviest lazy page chunk while the app is idle.
  //
  // Measured on Windows rc.5 (2026-12-31): a COLD 「团队」 switch costs 2783 ms
  // vs 598 ms when the chunk is already loaded — 2.2 s of chunk parse/compile,
  // not download (the resources came from the HTTP cache in 0–61 ms). The
  // first paint of a fresh window lands on whatever route was restored, so the
  // Team chunk only gets pulled when the user asks for it. Fetch it during an
  // idle slot instead.
  useEffect(() => {
    const warm = () => { void import('./pages/Team.tsx').catch(() => {}); };
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(warm, { timeout: 3000 });
      return () => cancelIdleCallback(id);
    }
    const id = window.setTimeout(warm, 1200);
    return () => window.clearTimeout(id);
  }, []);

  // Global search shortcut: Cmd+P (Mac) / Ctrl+P (Win/Linux)
  useEffect(() => {
    if (isMobile) return;
    const isMac = navigator.platform.toUpperCase().includes('MAC');
    const onKey = (e: KeyboardEvent) => {
      if (isMac && e.metaKey && !e.ctrlKey && e.key === 'p') {
        e.preventDefault();
        setShowSearchModal(prev => !prev);
      } else if (!isMac && e.ctrlKey && !e.metaKey && e.key === 'p') {
        e.preventDefault();
        setShowSearchModal(prev => !prev);
      }
    };
    const onOpen = (e: Event) => {
      const cat = (e as CustomEvent).detail?.category as import('./components/SearchModal.tsx').SearchCategory | undefined;
      setSearchInitialCategory(cat);
      setShowSearchModal(true);
    };
    const onBridge = (e: Event) => setSearchBridge((e as CustomEvent).detail ?? null);
    document.addEventListener('keydown', onKey);
    window.addEventListener('markus:open-search', onOpen);
    window.addEventListener('markus:search-bridge', onBridge);
    return () => { document.removeEventListener('keydown', onKey); window.removeEventListener('markus:open-search', onOpen); window.removeEventListener('markus:search-bridge', onBridge); };
  }, [isMobile]);

  const closeActiveRightPanelTab = useCallback(() => {
    if (!rightPanelOpen || !activeRightPanelTabId || !closeRightPanelTab) return false;
    // Browser / terminal (and other right-panel tabs): close active tab only — never the window.
    closeRightPanelTab(activeRightPanelTabId);
    return true;
  }, [rightPanelOpen, activeRightPanelTabId, closeRightPanelTab]);

  // Desktop menu accelerators (Cmd/Ctrl+W / T) arrive via IPC so they never close the window.
  // Cmd/Ctrl+L and J arrive the same way when the embedded browser owns the keyboard:
  // the guest is a separate renderer, so its keys never reach the handlers below.
  // Without this the panel could be opened with a shortcut but not closed with it.
  useEffect(() => {
    const unsub = window.markusDesktop?.onAppShortcut?.((event) => {
      if (event.type === 'close-tab') {
        closeActiveRightPanelTab();
        return;
      }
      if (event.type === 'new-tab') {
        openNewRightPanelTab?.();
        return;
      }
      // Same guard as the in-renderer shortcuts: panel toggles are Team-only.
      if (page !== PAGE.TEAM) return;
      if (event.type === 'toggle-browser-panel') {
        toggleRightPanel?.();
        return;
      }
      if (event.type === 'toggle-terminal-panel') {
        toggleTerminalPanel?.();
      }
    });
    return () => { unsub?.(); };
  }, [closeActiveRightPanelTab, openNewRightPanelTab, page, toggleRightPanel, toggleTerminalPanel]);

  // Layout shortcuts: B left, L browser panel, J terminal panel, / help,
  // Shift+] / [ cycle tabs, 1–9 jump tab, W close tab, T new tab.
  useEffect(() => {
    if (isMobile || !toggleLeftCollapsed || !toggleRightPanel) return;
    const isMac = navigator.platform.toUpperCase().includes('MAC');
    const onKey = (e: KeyboardEvent) => {
      const mod = isMac ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);
      if (!mod || e.altKey) return;

      // Windows/Linux: a Ctrl+letter chord inside the embedded terminal belongs
      // to the terminal (PSReadLine: Ctrl+W delete-word, Ctrl+B back-char,
      // Ctrl+T transpose) — except the two right-panel toggles, which the shell
      // keeps: they are the only keyboard way out of a focused terminal, so
      // Ctrl+J has to close the panel it opened and Ctrl+L must still reach the
      // browser panel. macOS: terminal chords are Ctrl+…, ours are ⌘+… — no
      // collision, no exception.
      if (!isMac && isXtermTarget(e.target)) {
        // Terminal's own chord (Shift included) → leave the event alone.
        if (e.shiftKey || terminalOwnsCtrlLetter(e.key)) return;
        // Ours: swallow it here so xterm does NOT also send ^L / ^J to the
        // shell (xterm's textarea listener ignores preventDefault).
        e.stopPropagation();
      }

      // Cmd/Ctrl+/ → shortcuts help (also Cmd+? on US keyboards)
      if (!e.shiftKey && (e.key === '/' || e.code === 'Slash')) {
        e.preventDefault();
        setShowShortcutsHelp(prev => !prev);
        return;
      }
      if (e.shiftKey && (e.key === '?' || e.key === '/')) {
        e.preventDefault();
        setShowShortcutsHelp(prev => !prev);
        return;
      }

      // Tab cycling within current right-panel mode
      if (e.shiftKey && rightPanelOpen && cycleRightPanelTab) {
        if (e.key === ']' || e.code === 'BracketRight') {
          e.preventDefault();
          cycleRightPanelTab(1);
          return;
        }
        if (e.key === '[' || e.code === 'BracketLeft') {
          e.preventDefault();
          cycleRightPanelTab(-1);
          return;
        }
      }

      // Cmd/Ctrl+1…9 → Nth tab
      if (!e.shiftKey && rightPanelOpen && activateRightPanelTabAt) {
        const digit = e.key >= '1' && e.key <= '9' ? Number(e.key) : 0;
        if (digit >= 1) {
          e.preventDefault();
          activateRightPanelTabAt(digit - 1);
          return;
        }
      }

      if (e.shiftKey) return;
      const key = e.key.toLowerCase();
      // Always prevent Cmd/Ctrl+W from reaching the OS / window-close path.
      if (key === 'w') {
        e.preventDefault();
        e.stopPropagation();
        closeActiveRightPanelTab();
        return;
      }
      if (key === 't') {
        e.preventDefault();
        openNewRightPanelTab?.();
        return;
      }
      if (key === 'b') {
        // Collapse/expand the **page's own L1** (Team chat panels, Work project
        // list) — never the L0 icon rail: that one answers to the Markus logo
        // button only (Owner 2026-11-27).
        // Deliverables 页由页面自身处理 Cmd+B（折叠 L1 列表，见 pages/Deliverables.tsx），
        // 全局统一折叠会把 L0 + 页面 L1 一起折叠，导致双触发、行为错乱。
        if (page === PAGE.DELIVERABLES) return;
        e.preventDefault();
        toggleLeftCollapsed();
      } else if (page === PAGE.TEAM && key === 'l') {
        // Team Chat only: browser right panel. Tasks page owns Cmd+L for item detail.
        // (The xterm guard lives once, at the top of this handler — the panel
        // toggles are the chords the shell keeps while the terminal is focused.)
        e.preventDefault();
        toggleRightPanel();
      } else if (page === PAGE.TEAM && key === 'j' && toggleTerminalPanel) {
        // Team Chat only: terminal right panel. Tasks page owns Cmd+J for project detail.
        e.preventDefault();
        toggleTerminalPanel();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [
    isMobile,
    page,
    toggleLeftCollapsed,
    toggleRightPanel,
    toggleTerminalPanel,
    cycleRightPanelTab,
    activateRightPanelTabAt,
    rightPanelOpen,
    closeActiveRightPanelTab,
    openNewRightPanelTab,
  ]);

  const navigate = useCallback((p: PageId, params?: Record<string, string>) => {
    let normalized = resolvePageId(p);
    if (isMobile) {
      normalized = MOBILE_REDIRECTS[normalized] ?? normalized;
    }
    // Hide native browser immediately — don't wait for React commit/effects.
    if (normalized !== PAGE.TEAM) {
      setNativeBrowserPagePaintAllowed(false);
    }
    // Save current page's full hash (e.g. 'team/d') so it can be restored later.
    // Compare against the page's slug (not its id) since the address bar shows
    // slugs — otherwise a plain page hash looks like a sub-route and gets saved.
    const curBase = getPageFromHash();
    const curFull = window.location.hash.slice(1);
    rememberPageHash(curBase, curFull !== pageToHash(curBase) ? curFull : null);

    const fromPage = pageRef.current;
    // Remember origin before Settings so H / Back can restore it.
    if (normalized === PAGE.SETTINGS && fromPage !== PAGE.SETTINGS) {
      navBus.setSettingsReturnPage(fromPage);
      // Settings hides the app rail — land on its L1 tab sidebar for JK.
      setKeyboardPane?.('l1');
      setL0FocusPageId?.(PAGE.SETTINGS);
    }
    // Leaving Settings → restore L0 focus so JK works immediately again.
    if (fromPage === PAGE.SETTINGS && normalized !== PAGE.SETTINGS) {
      setKeyboardPane?.('l0');
      setL0FocusPageId?.(normalized);
    }

    // Explicit settings tab (e.g. Hub status → Account) must win over a restored
    // previous settings sub-hash like #settings/appearance.
    if (normalized === PAGE.SETTINGS && params?.tab) {
      const settingsHash = `settings/${params.tab}`;
      rememberPageHash(normalized, settingsHash);
      history.pushState(null, '', '#' + settingsHash);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      setPage(normalized);
      setMountedPages(prev => prev.has(normalized) ? prev : new Set([...prev, normalized]));
      return;
    }

    // Use pushState (silent, no events) for all URL changes, then dispatch
    // hashchange synchronously so external stores (e.g. Chat's hash store)
    // update in the same React render batch as setPage — eliminates flash.
    // Work page manages its own project/filter state in React; don't restore
    // a saved project-specific hash (e.g. work/proj_xxx) when clicking "Work".
    const savedHash = normalized !== PAGE.WORK ? _savedPageHashes[normalized] : undefined;
    // LN-13: ONE page switch = ONE history entry. Push the FINAL url directly;
    // the old double pushState (page root, then the saved sub-hash) left an
    // intermediate entry that was never rendered, so browser Back had to be
    // pressed twice to leave the page.
    history.pushState(null, '', '#' + (savedHash && savedHash !== pageToHash(normalized) ? savedHash : pageToHash(normalized)));
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    setPage(normalized);
    setMountedPages(prev => prev.has(normalized) ? prev : new Set([...prev, normalized]));
  }, [isMobile, setKeyboardPane, setL0FocusPageId]);

  useEffect(() => navBus.subscribeNav((p, params) => navigate(p, params)), [navigate]);

  // Horizontal swipe ring (owner spec, 2026-10-17): overview → team L1 → approvals
  // → notifications → tasks(backlog/kanban/dag/workflows) → deliverables → wrap.
  // ONE definition lives in lib/navRing.ts; this is the only gesture entry point
  // for page-level swipes, and containers that own a horizontal gesture opt out
  // with `data-swipe-owner`.
  const onRingStep = useCallback((delta: 1 | -1) => {
    const from = pageRef.current;
    const step = ringStep(from, currentRingSub(from), delta);
    if (!step) return; // off-ring pages (settings, search, store) ignore swipes
    if (step.sub) requestRingSub(step.page, step.sub);
    navigate(step.page);
  }, [navigate]);

  useNavRingSwipe({ enabled: isMobile, activePage: () => pageRef.current, onStep: onRingStep });

  // While on L0, keep the rail highlight aligned with the active page
  // (e.g. Overview selected when the app opens on Overview / when entering L0).
  useEffect(() => {
    if (keyboardPane !== 'l0') return;
    if (page === PAGE.SETTINGS) return; // Settings hides L0; don't steal focus id
    setL0FocusPageId?.(page);
  }, [keyboardPane, page, setL0FocusPageId]);

  // L0 app-rail + Settings H: j/k switch pages; L enters L1; H leaves Settings.
  useEffect(() => {
    if (isMobile || !setKeyboardPane || !setL0FocusPageId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;

      const bare = e.key.length === 1 ? e.key.toLowerCase() : e.key;

      // Settings L1: H / ← returns to the previous page (app rail is hidden here).
      if (page === PAGE.SETTINGS && (bare === 'h' || bare === 'ArrowLeft')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        navBus.leaveSettings();
        return;
      }

      if (keyboardPane !== 'l0') return;
      // While on Settings the app rail is hidden — tab JK is handled in Settings.tsx.
      if (page === PAGE.SETTINGS) return;

      const focusId = (l0FocusPageId && L0_NAV_PAGES.includes(l0FocusPageId as PageId)
        ? l0FocusPageId
        : page) as PageId;
      const idx = Math.max(0, L0_NAV_PAGES.indexOf(focusId));

      if (bare === 'j' || bare === 'ArrowDown') {
        e.preventDefault();
        e.stopImmediatePropagation();
        const next = L0_NAV_PAGES[Math.min(L0_NAV_PAGES.length - 1, idx + 1)]!;
        setL0FocusPageId(next);
        if (next !== page) navigate(next);
        requestAnimationFrame(() => {
          document.querySelector(`[data-l0-page-id="${next}"]`)?.scrollIntoView({ block: 'nearest' });
        });
        return;
      }
      if (bare === 'k' || bare === 'ArrowUp') {
        e.preventDefault();
        e.stopImmediatePropagation();
        const next = L0_NAV_PAGES[Math.max(0, idx - 1)]!;
        setL0FocusPageId(next);
        if (next !== page) navigate(next);
        requestAnimationFrame(() => {
          document.querySelector(`[data-l0-page-id="${next}"]`)?.scrollIntoView({ block: 'nearest' });
        });
        return;
      }
      if (bare === 'l' || bare === 'ArrowRight' || bare === 'Enter') {
        const target = (l0FocusPageId && L0_NAV_PAGES.includes(l0FocusPageId as PageId)
          ? l0FocusPageId
          : page) as PageId;
        // L only enters L1 — page switch is already done by j/k.
        if (!PAGES_WITH_L1.has(target)) {
          e.preventDefault();
          e.stopImmediatePropagation();
          return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        if (target !== page) navigate(target);
        setLeftCollapsed?.(false);
        setKeyboardPane('l1');
        return;
      }
      // H on L0: no further left pane
      if (bare === 'h' || bare === 'ArrowLeft') {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [
    isMobile, keyboardPane, l0FocusPageId, page, navigate,
    setKeyboardPane, setL0FocusPageId, setLeftCollapsed,
  ]);

  useEffect(() => {
    const openEdit = () => setShowEditProfile(true);
    window.addEventListener('markus:open-edit-profile', openEdit);
    return () => window.removeEventListener('markus:open-edit-profile', openEdit);
  }, []);

  // Desktop: adjust traffic light position based on sidebar visibility
  useEffect(() => {
    if (!window.markusDesktop) return;
    const hasSidebar = !isMobile && page !== PAGE.SETTINGS;
    if (hasSidebar && !sidebar.collapsed) {
      window.markusDesktop.setTrafficLightPosition(16, 16);
    } else {
      window.markusDesktop.setTrafficLightPosition(6, 16);
    }
  }, [sidebar.collapsed, page, isMobile]);

  // Desktop: handle OS notification click — land on the thing it was about.
  useEffect(() => {
    if (!window.markusDesktop) return;
    window.markusDesktop.onNotificationClick((nav) => {
      if (nav.page) {
        // LN-15: go through the bus. This path used to hand-copy its two steps
        // (localStorage params + CustomEvent dispatch) — a second implementation
        // of the same contract that could drift from navBus.navigate.
        navBus.navigate(resolvePageId(nav.page as PageId), nav.params);
        return;
      }
      // Payload carries no destination (a plain notification with no task/agent
      // meta): the only surface that still lists them is Overview's history modal.
      if (nav.openNotifications) {
        requestHistoryModal();
        navigate(PAGE.HOME);
      }
    });
  }, [navigate]);

  const checkLlmConfig = useCallback(() => {
    // Shared TTL cache: this runs at boot, right when the Settings page and the
    // composer's model menu are also reading the same document.
    fetchLlmSettings()
      .then(d => {
        if (d?.providers) {
          const configured = Object.values(d.providers as Record<string, { configured: boolean }>).some(p => p.configured);
          setLlmConfigured(configured);
        }
      })
      .catch(() => {});
  }, []);

  const applyInstallDeepLink = useCallback((installItemId: string, itemType?: string | null) => {
    if (!installItemId) return;
    const tabMap: Record<string, string> = { agent: 'agents', team: 'teams', skill: 'skills' };
    const storeTab = (itemType && tabMap[itemType]) || 'agents';
    localStorage.setItem('markus_nav_installItem', installItemId);
    localStorage.setItem('markus_nav_storeTab', storeTab);
    // Keep ?install= in the URL until Store consumes it (auth/onboarding may delay mount).
    const urlParams = new URLSearchParams(window.location.search);
    if (!urlParams.get('install')) {
      urlParams.set('install', installItemId);
      if (itemType) urlParams.set('type', itemType);
    }
    const qs = urlParams.toString();
    window.history.replaceState(null, '', `${window.location.pathname}?${qs}${hashPath(PAGE.STORE)}`);
    // LN-16: ONE navigation. Store / MobileBuilderTabs consume the deep link on
    // mount (peekInstallDeepLink reads the markus_nav_* keys and ?install=), so
    // the old 0/500/1500ms re-fire timers — a race patch for lazy mounting —
    // only re-delivered duplicate events to late listeners.
    navBus.navigate(PAGE.STORE, { storeTab, installItem: installItemId });
  }, []);

  useEffect(() => {
    // Any /api 401 means the local session is gone (see AUTH_EXPIRED_EVENT in
    // api.ts). Leaving the signed-in shell is the honest response: every write
    // would 401 anyway, and the failure used to be reported as a model-credential
    // problem while messages silently vanished.
    const onExpired = () => setAuthUser(null);
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired);
  }, []);

  useEffect(() => {
    // Deep link: ?install=ITEM_ID&type=agent|team|skill — always apply (hash may already be #explore)
    const urlParams = new URLSearchParams(window.location.search);
    const installItemId = urlParams.get('install');
    if (installItemId) applyInstallDeepLink(installItemId, urlParams.get('type'));

    // Desktop IPC: warm markus://install while UI is already loaded
    const desktop = window.markusDesktop;
    desktop?.onDeepLinkInstall?.(({ id, type }) => applyInstallDeepLink(id, type));
    void desktop?.consumePendingDeepLinkInstall?.().then((pending) => {
      if (pending?.id) applyInstallDeepLink(pending.id, pending.type);
    });

    api.auth.me()
      .then(({ user }) => {
        resetAuthExpiredNotice();
        setAuthUser(user);
        setSystemInitialized(true);
        // 恢复会话不弹全屏向导。只有服务端已持久化 guideHidden（老用户/明确
        // 关闭过引导）才写本地缓存；新用户（向导未完成/清过缓存）不写，
        // 让概览引导清单照常显示，不会因为恢复会话而丢失引导。
        setShowOnboarding(false);
        if (user.preferences?.guideHidden === true && !isUserOnboarded(user.id)) {
          markUserOnboarded(user.id);
        }
        syncLocalePreferences(user);
        wsClient.connect(user.id);
        checkLlmConfig();
        api.health().then(h => {
          if (h.updateAvailable && h.latestVersion) {
            setUpdateInfo({ latestVersion: h.latestVersion, currentVersion: h.version });
          }
          const exposedHost = h.bindHost ?? '0.0.0.0';
          if (shouldShowLanNotice(h.lanExposed === true, exposedHost)) {
            setLanNotice({ host: exposedHost });
          }
        }).catch(() => {});
        const doPrefetch = () => {
          prefetch(PREFETCH_KEYS.builderArtifacts, () => api.builder.artifacts.list());
          prefetch(PREFETCH_KEYS.builderAgents, () => api.agents.list());
          prefetch(PREFETCH_KEYS.builderHubMyItems, () => hubApi.myItems());
          prefetch(PREFETCH_KEYS.builderInstalled, () => api.builder.artifacts.installed());
          prefetch(PREFETCH_KEYS.hubAgents, () => hubApi.search({ type: 'agent', limit: 50 }));
          prefetch(PREFETCH_KEYS.hubTeams, () => hubApi.search({ type: 'team', limit: 50 }));
          prefetch(PREFETCH_KEYS.hubSkills, () => hubApi.search({ type: 'skill', limit: 50 }));
        };
        if (typeof requestIdleCallback === 'function') {
          requestIdleCallback(doPrefetch, { timeout: 5000 });
        } else {
          setTimeout(doPrefetch, 3000);
        }
      })
      .catch(() => {
        setAuthUser(null);
        api.auth.status().then(({ initialized, hasOwner, hasMultipleUsers }) => {
          setSystemInitialized(initialized);
          setAuthStatus({ hasOwner, hasMultipleUsers });
        }).catch(() => setSystemInitialized(true));
      });

    wsClient.connect();
    const unsubNotif = wsClient.on('notification', () => {
      window.dispatchEvent(new CustomEvent('markus:notifications-changed'));
    });
    const onHash = () => {
      const p = resolveForViewport(getPageFromHash());
      if (p !== PAGE.TEAM) setNativeBrowserPagePaintAllowed(false);
      setPage(p);
      setMountedPages(prev => prev.has(p) ? prev : new Set([...prev, p]));
    };
    window.addEventListener('hashchange', onHash);
    window.addEventListener('popstate', onHash);
    return () => { unsubNotif(); wsClient.disconnect(); window.removeEventListener('hashchange', onHash); window.removeEventListener('popstate', onHash); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 快捷键教学 · 全局静默学习（体验优化 A）：用户任何时刻真实使用快捷键即自动勾选，
  // 不依赖教学弹窗打开。只记录、不拦截（不 preventDefault/stopPropagation），
  // 避免影响快捷键真实行为；输入/编辑场景（isEditableTarget）不计入教学。
  useEffect(() => {
    const uid = authUser !== 'loading' && authUser !== null ? authUser.id : undefined;
    if (!uid) return;
    const isMac = navigator.platform.toUpperCase().includes('MAC');
    const onKey = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      const evt: LessonKeyEvent = {
        key: e.key, code: e.code,
        metaKey: e.metaKey, ctrlKey: e.ctrlKey,
        altKey: e.altKey, shiftKey: e.shiftKey,
      };
      if (applyLessonKeyPress(evt, uid, isMac)) {
        // 全部勾选完成 → 通知 Overview 引导清单刷新「快捷键教学」步骤完成态。
        window.dispatchEvent(new CustomEvent('markus:shortcut-lesson-complete'));
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authUser]);

  const currentUser = authUser !== 'loading' && authUser !== null ? authUser : undefined;
  // 概览徽标的全局驱动器：常驻 App 根部，与当前停在哪个页面无关，保证侧栏/底栏
  // 角标实时更新（不再只有进概览页才重算）。徽标数字的唯一发布点，见 lib/useAttentionBadge。
  useAttentionBadge(currentUser?.id);
  // 提示音接线点（回合结束 / 审批 / 待验收 / 失败）：常驻根部，与当前页面无关。
  // 事件与音色目录见 lib/notificationSounds.ts，开关在设置 → 通用。
  useNotificationSounds(!!currentUser);
  // W15(LN-22)：pageElements 的闭包只能引用稳定引用 —— theme.setMode 的稳定性
  // 过去靠注释「大概率稳定」侥幸成立。收进 ref，元素永远读到最新 setter，
  // useMemo 的依赖表回到真实依赖（不再用 eslint-disable 掩盖）。
  const themeSetModeRef = useRef(theme.setMode);
  themeSetModeRef.current = theme.setMode;
  const pageElements = useMemo<Partial<Record<PageId, React.JSX.Element>>>(() => {
    // LN-22：读 ref 里的最新 setter，元素不再固化某个时刻的闭包。
    const onThemeChange = (m: Parameters<typeof themeSetModeRef.current>[0]) =>
      themeSetModeRef.current(m);
    if (isMobile) {
      return {
        [PAGE.HOME]: <HomePage authUser={currentUser} />,
        [PAGE.TEAM]: <TeamPage authUser={currentUser} />,
        [PAGE.BUILDER]: <MobileBuilderTabs authUser={currentUser} />,
        [PAGE.SETTINGS]: <Settings theme={theme.mode} onThemeChange={onThemeChange} authUser={currentUser} onLogout={() => { api.auth.logout().catch(() => {}); clearHubLocalCache(); setAuthUser(null); }} onUserUpdated={(u) => setAuthUser(u)} />,
        [PAGE.WORK]: <WorkPage authUser={currentUser} />,
        [PAGE.DELIVERABLES]: <DeliverablesPage authUser={currentUser} />,
        [PAGE.SEARCH]: <SearchPage />,
        // C9-E · 只读事实审计：**只有 owner/admin 被挂载**。别的角色根本不创建这个元素，
        // 所以页面不会发请求、不会渲染过滤器，也不会通过任何 UI 痕迹确认它存在。
        ...(canViewFactsAudit(currentUser?.role)
          ? { [PAGE.AUDIT]: <AuditFactsPage role={currentUser?.role} authUser={currentUser} /> }
          : {}),
      };
    }
    return {
      [PAGE.HOME]: <HomePage authUser={currentUser} />,
      [PAGE.TEAM]: <TeamPage authUser={currentUser} />,
      [PAGE.SETTINGS]: <Settings theme={theme.mode} onThemeChange={onThemeChange} authUser={currentUser} onLogout={() => { api.auth.logout().catch(() => {}); clearHubLocalCache(); setAuthUser(null); }} onUserUpdated={(u) => setAuthUser(u)} />,
      [PAGE.STORE]: <StorePage authUser={currentUser} />,
      [PAGE.BUILDER]: <AgentBuilder authUser={currentUser} />,
      [PAGE.WORK]: <WorkPage authUser={currentUser} />,
      [PAGE.DELIVERABLES]: <DeliverablesPage authUser={currentUser} />,
      ...(canViewFactsAudit(currentUser?.role)
        ? { [PAGE.AUDIT]: <AuditFactsPage role={currentUser?.role} authUser={currentUser} /> }
        : {}),
    };
  }, [currentUser, theme.mode, isMobile]);

  if (authUser === 'loading' || (authUser === null && systemInitialized === null)) {
    return (
      <div className="min-h-dvh bg-surface-primary flex items-center justify-center">
        <div className="text-fg-tertiary text-sm animate-pulse">{t('loading')}</div>
      </div>
    );
  }

  // Handle invite setup flow: /#invite?token=xxx
  const hashStr = typeof window !== 'undefined' ? window.location.hash : '';
  const inviteMatch = hashStr.match(/^#invite\?token=([a-f0-9]+)/);
  if (inviteMatch) {
    return <InviteSetup token={inviteMatch[1]!} onComplete={() => {
      window.location.hash = '';
      // 兼容旧全局 key；per-user 标记在拿到 user 后清除（见下方 reload），
      // 确保被邀请新成员一定会看到一次引导向导。
      localStorage.removeItem('markus_onboarded');
      setShowOnboarding(true);
      setSkipOnboardingProfile(true);
      setAuthUser('loading');
      api.auth.me().then(d => {
        clearUserOnboarded(d.user.id);
        setAuthUser(d.user);
      }).catch(() => setAuthUser(null));
    }} />;
  }

  if (authUser === null) {
    return <Login
      hasOwner={authStatus.hasOwner}
      hasMultipleUsers={authStatus.hasMultipleUsers}
      onLogin={(user, needsOnboarding, opts) => {
        resetAuthExpiredNotice();
      setAuthUser(user);
      // Re-key the WebSocket to this user. The initial connect() ran anonymously
      // (or not at all when logged out), so without this the socket stays
      // unbound to the user until a full page reload.
      wsClient.connect(user.id);
      if (needsOnboarding) {
        // 首次登录：清掉该用户可能的历史标记，进入全屏向导（per-user）。
        clearUserOnboarded(user.id);
        setShowOnboarding(true);
        if (opts?.fromHub) setSkipOnboardingProfile(true);
      } else {
        // 老用户登录（后端 isFirstLogin=false）：本地已有完成标记（或旧全局 key）
        // 时，把「不再显示引导」持久化到服务端，换浏览器/清缓存也不打扰。
        // 新用户二登（向导中途退出/从未完成）本地无标记 → 不写，清单照常显示。
        setShowOnboarding(false);
        if (isUserOnboarded(user.id)) {
          markUserOnboarded(user.id);
          api.auth.updatePreferences({ guideHidden: true }).catch(() => { /* 离线时本地缓存仍生效 */ });
          setAuthUser({ ...user, preferences: { ...user.preferences, guideHidden: true } });
        } else {
          setAuthUser(user);
        }
      }
    }} />;
  }

  if (mustChangePassword) {
    return <ChangePassword
      onComplete={() => setMustChangePassword(false)}
      isFirstTime
    />;
  }

  if (showOnboarding) {
    return <Onboarding
      theme={theme.mode}
      onThemeChange={theme.setMode}
      skipProfile={skipOnboardingProfile}
      onProfileUpdated={(u) => {
        const next: AuthUser = {
          id: u.id,
          name: u.name,
          email: u.email,
          role: u.role,
          orgId: u.orgId ?? 'default',
          avatarUrl: u.avatarUrl,
        };
        setAuthUser(next);
      }}
      onComplete={() => {
        // 完成全屏向导后【不】标记「引导已完成」——向导只做欢迎/场景/资料/主题，
        // 真正的上手步骤（配置模型、打招呼、建项目…）由概览清单呈现。
        // 过早标记会导致新用户永远看不到清单卡。旧全局 key 顺手清理，避免污染。
        localStorage.removeItem('markus_onboarded');
        setShowOnboarding(false);
        setSkipOnboardingProfile(false);
        // Re-fetch so sidebar / People reflect the name saved during onboarding
        // (login may have still carried the placeholder "Admin").
        api.auth.me().then(d => setAuthUser(d.user)).catch(() => {});
        checkLlmConfig();
        navigate(PAGE.HOME);
      }}
    />;
  }

  return (
    <div className={`flex ${docScroll ? 'min-h-dvh' : 'h-dvh overflow-x-hidden'} bg-surface-primary text-fg-primary ${isMobile ? 'flex-col' : ''}`}>
      {/* Desktop sidebar (hidden on Settings page) */}
      {!isMobile && page !== PAGE.SETTINGS && (
        <>
          <div
            className="relative z-40 shrink-0"
            style={{ width: sidebar.width }}
          >
            <Sidebar
              currentPage={page}
              onNavigate={(p) => {
                navigate(p);
                // Clicking the app rail claims L0 — never dump into content (that kills JK/HL).
                setKeyboardPane?.('l0');
                setL0FocusPageId?.(p);
              }}
              authUser={authUser}
              collapsed={sidebar.collapsed}
              onToggleCollapse={sidebar.toggle}
              onLogout={() => { api.auth.logout().catch(() => {}); clearHubLocalCache(); setAuthUser(null); }}
              keyboardFocusPageId={l0FocusPageId}
              keyboardPaneActive={keyboardPane === 'l0'}
            />
          </div>

          <div
            className={`${sidebar.collapsed ? 'w-0' : 'w-1.5 cursor-col-resize touch-none'} shrink-0 group relative z-10 flex items-center justify-center`}
            onPointerDown={sidebar.collapsed ? undefined : sidebar.onResizeStart}
          >
            {!sidebar.collapsed && <div className="w-px h-2/3 border-l border-dashed border-transparent group-hover:border-border-default group-active:border-fg-tertiary transition-colors" />}
          </div>
        </>
      )}

      {/* W10(MB-8)：内容留白 = BottomNav 实高，两者共用 index.css 的 `--bottom-nav-height`
          （3.5rem + safe-area-inset-bottom）——别再各自抄一遍公式：上一版就是 nav 写 h-14、
          这里写 3.5rem+inset，border-box 下 nav 恒 56px 而留白 56+inset，带 home indicator
          的 iPhone 上 tab 被压扁、页面底部多出一条 inset 宽的空带。 */}
      <div className={`flex-1 ${docScroll ? '' : 'overflow-hidden'} flex flex-col min-w-0 ${showBottomNav ? 'pb-[var(--bottom-nav-height)]' : ''}`}>
        {llmConfigured === false && !llmBannerDismissed && page !== PAGE.SETTINGS && (
          <div className="flex items-center justify-between px-4 py-2 bg-amber-500/10 border-b border-amber-500/30 text-amber-600 text-sm shrink-0">
            <span className={isMobile ? 'text-xs' : ''}>{t('llmBanner.message')}</span>
            <div className="flex items-center gap-3">
              <button onClick={() => navigate(PAGE.SETTINGS, { tab: 'providers' })} className="px-3 py-1 bg-amber-700/50 hover:bg-amber-700/70 text-white text-xs rounded-lg transition-colors">
                {t('llmBanner.goToSettings')}
              </button>
              <button onClick={() => setLlmBannerDismissed(true)} className="text-amber-500 hover:text-amber-600 text-xs">{t('dismiss')}</button>
            </div>
          </div>
        )}
        {/* Update surface ownership: the packaged desktop app has a real
            installer behind it (main-process updater), so it gets the native
            notice and never the website link. Browser / MAS builds have no
            installer and keep the legacy "new version on the website" banner. */}
        {!hasDesktopUpdater() && updateInfo && updateBannerDismissed !== updateInfo.latestVersion && (
          <div className="flex items-center justify-between px-4 py-2 bg-brand-500/10 border-b border-brand-500/30 text-brand-400 text-sm shrink-0">
            <span className={isMobile ? 'text-xs' : ''}>
              {t('update.available', { latest: updateInfo.latestVersion, current: updateInfo.currentVersion })}
            </span>
            <span className="flex items-center gap-3 shrink-0">
              <a href="https://markus.global/#download" target="_blank" rel="noopener noreferrer" className="text-xs font-medium text-brand-400 hover:text-brand-300 transition-colors">{t('update.download')}</a>
              <button onClick={() => { setUpdateBannerDismissed(updateInfo.latestVersion); localStorage.setItem('markus_update_dismissed', updateInfo.latestVersion); }} className="text-fg-tertiary hover:text-fg-secondary text-xs shrink-0">{t('dismiss')}</button>
            </span>
          </div>
        )}
        {/* Settings renders its own full-height left nav; a full-width bar above
            it covers that nav's top icons. Every other global banner here (LLM,
            LAN) excludes Settings for the same reason — follow that convention. */}
        {page !== PAGE.SETTINGS && <UpdateNotice />}
        {lanNotice && !lanNoticeDismissed && page !== PAGE.SETTINGS && (
          <div className="flex items-center justify-between px-4 py-2 bg-emerald-500/10 border-b border-emerald-500/25 text-emerald-600 dark:text-emerald-400 text-sm shrink-0">
            <span className={isMobile ? 'text-xs' : ''}>{t('lanNotice.message', { host: lanNotice.host })}</span>
            <span className="flex items-center gap-3 shrink-0">
              <button onClick={() => navigate(PAGE.SETTINGS, { tab: 'network' })} className="text-xs font-medium text-emerald-600 dark:text-emerald-400 hover:text-emerald-500 transition-colors">
                {t('lanNotice.goToSettings')}
              </button>
              <button onClick={() => { acknowledgeLanNotice(lanNotice.host); setLanNoticeDismissed(true); }} className="text-fg-tertiary hover:text-fg-secondary text-xs shrink-0">{t('dismiss')}</button>
            </span>
          </div>
        )}
        <main className={`flex-1 ${docScroll ? '' : 'overflow-hidden'} flex flex-col relative`}>
          {(Object.keys(pageElements) as PageId[]).map(id => (
            mountedPages.has(id) ? (
              <PageSlot key={id} id={id} activePage={page} docScroll={docScroll}>
                {pageElements[id]}
              </PageSlot>
            ) : null
          ))}
        </main>
      </div>

      {/* Mobile bottom nav (top-level pages only — hidden on Settings/Search and on sub-pages) */}
      {showBottomNav && (
        <BottomNav currentPage={page} onNavigate={navigate} />
      )}

      {/* Mobile drawer menu */}
      {isMobile && (
        <MobileDrawer
          authUser={currentUser}
          onNavigate={navigate}
          onLogout={() => { api.auth.logout().catch(() => {}); clearHubLocalCache(); setAuthUser(null); }}
        />
      )}

      {/* Global search modal (desktop) */}
      {!isMobile && showSearchModal && (
        <SearchModal
          onClose={() => { setShowSearchModal(false); setSearchInitialCategory(undefined); }}
          currentPage={page}
          messages={searchBridge?.messages}
          onMessageJump={page === PAGE.TEAM ? searchBridge?.onJump : undefined}
          onLocalJump={page === PAGE.TEAM ? searchBridge?.onLocalJump : undefined}
          agentName={page === PAGE.TEAM ? searchBridge?.agentName : undefined}
          searchAgentId={page === PAGE.TEAM ? searchBridge?.searchAgentId : undefined}
          sessionTitle={page === PAGE.TEAM ? searchBridge?.sessionTitle : undefined}
          initialCategory={searchInitialCategory}
        />
      )}
      {!isMobile && (
        <ShortcutsHelpModal open={showShortcutsHelp} onClose={() => setShowShortcutsHelp(false)} page={page} />
      )}

      {/* File preview — one owner at the app root, never inside a recycled
          message row (see components/filePreviewStore.ts). */}
      <FilePreviewHost />

      {/* Edit profile — available from sidebar account menu without leaving the page */}
      {showEditProfile && currentUser && (
        <EditProfileModal
          authUser={currentUser}
          onClose={() => setShowEditProfile(false)}
          onUserUpdated={(u) => setAuthUser(u)}
          onSaved={(u) => { setShowEditProfile(false); setAuthUser(u); }}
        />
      )}
    </div>
  );
}
