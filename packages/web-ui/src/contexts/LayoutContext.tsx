import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { DeliverableInfo } from '../api.ts';
import { forgetTerminalId, rememberTerminalId } from '../lib/known-terminals.ts';
import { isEphemeralAuthBrowserUrl } from '../lib/browserAuthUrl.ts';
import { isAgentBrowserId } from '../lib/agentBrowser.ts';
import { deliverableTarget, historyVisitForPanel, recordHistoryVisit } from '../lib/browserHistory.ts';

/**
 * Payload describing what the right-side panel should display.
 * Extend this union as new previewable content types are supported.
 */
export type RightPanelPayload =
  | { kind: 'deliverable'; deliverable: DeliverableInfo; sourceMessageId?: string }
  | { kind: 'file'; path: string; title?: string; sourceMessageId?: string }
  | { kind: 'url'; url: string; title?: string; browserId?: string; pageId?: number }
  | { kind: 'terminal'; terminalId: string; cwd?: string; title?: string };

export type RightPanelMode = 'browser' | 'terminal';

/** Keyboard focus zone for H/L pane navigation: L0 app rail ↔ L1 ↔ L2 (Team) ↔ content. */
export type KeyboardPane = 'l0' | 'l1' | 'content';

export interface RightPanelTab {
  id: string;
  title: string;
  payload: RightPanelPayload;
  pinned?: boolean;
}

const RIGHT_PANEL_STORAGE_KEY = 'markus_right_panel_v1';

type PersistedRightPanel = {
  mode: RightPanelMode;
  browserTabs: RightPanelTab[];
  browserActiveId: string | null;
  /** Terminal tabs restored as fresh shells (cwd/title only — no scrollback). */
  terminalTabs: Array<{ id: string; title: string; cwd?: string }>;
  terminalActiveId: string | null;
  /**
   * Panel was collapsed (tabs live in the pool's stash with empty visible state).
   * Without this, persist wrote [] and Cmd+R wiped every stashed tab.
   */
  browserCollapsed?: boolean;
  terminalCollapsed?: boolean;
};

const MAX_RIGHT_PANEL_TABS = 10;

/** After user/agent closes a native browser tab, ignore briefly-late opened/selected events. */
const browserReopenSuppressUntil = new Map<string, number>();

export function suppressBrowserTabReopen(browserId: string, ms = 3000): void {
  browserReopenSuppressUntil.set(browserId, Date.now() + ms);
}

export function isBrowserTabReopenSuppressed(browserId: string): boolean {
  const until = browserReopenSuppressUntil.get(browserId);
  if (until == null) return false;
  if (Date.now() > until) {
    browserReopenSuppressUntil.delete(browserId);
    return false;
  }
  return true;
}

export function isTerminalPayload(payload: RightPanelPayload): boolean {
  return payload.kind === 'terminal';
}

export function isBrowserPoolPayload(payload: RightPanelPayload): boolean {
  return payload.kind !== 'terminal';
}

function payloadKey(payload: RightPanelPayload): string {
  if (payload.kind === 'file') return `file:${payload.path}`;
  if (payload.kind === 'url') return `url:${payload.browserId || payload.url}`;
  if (payload.kind === 'terminal') return `terminal:${payload.terminalId}`;
  // Identity comes from the shared helper so the tab key and the visit-history
  // key can never disagree about "is this the same deliverable?".
  return `deliverable:${deliverableTarget(payload.deliverable) || 'unknown'}`;
}

function payloadTitle(payload: RightPanelPayload): string {
  if (payload.kind === 'deliverable') {
    return payload.deliverable.title || payload.deliverable.reference || 'Deliverable';
  }
  if (payload.kind === 'url') {
    return payload.title || payload.url;
  }
  if (payload.kind === 'terminal') {
    return payload.title || 'Terminal';
  }
  return payload.title || payload.path.split(/[/\\]/).pop() || payload.path;
}

function newTabId(): string {
  return `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Drop unpinned overflow (oldest-first). PURE: the evicted tabs are returned so
 * the caller decides the destroy side-effects — a transition never does I/O.
 */
function evictOverLimit(tabs: RightPanelTab[]): { tabs: RightPanelTab[]; evicted: RightPanelTab[] } {
  let next = tabs;
  const evicted: RightPanelTab[] = [];
  while (next.length > MAX_RIGHT_PANEL_TABS) {
    let idx = -1;
    for (let i = next.length - 1; i >= 0; i--) {
      if (!next[i]!.pinned) { idx = i; break; }
    }
    if (idx < 0) break;
    evicted.push(next[idx]!);
    next = next.filter((_, i) => i !== idx);
  }
  return { tabs: next, evicted };
}

function destroyBrowserIfNeeded(payload: RightPanelPayload | undefined) {
  if (payload?.kind === 'url' && payload.browserId) {
    // P1: agent-owned pages are execution resources, not panel tabs. Closing or
    // evicting a panel tab must never destroy the agent's page.
    if (isAgentBrowserId(payload.browserId)) return;
    suppressBrowserTabReopen(payload.browserId);
    void window.markusDesktop?.browser?.destroy(payload.browserId);
  }
}

function destroyTerminalIfNeeded(payload: RightPanelPayload | undefined) {
  if (payload?.kind === 'terminal' && payload.terminalId) {
    forgetTerminalId(payload.terminalId);
    void window.markusDesktop?.terminal?.destroy(payload.terminalId);
  }
}

function serializeBrowserTab(tab: RightPanelTab): RightPanelTab | null {
  const p = tab.payload;
  if (p.kind === 'terminal') return null;
  if (p.kind === 'url') {
    // Agent-owned pages are session resources: never persist them as a panel
    // tab — after a reload the native browserId is gone (the Agent browser lane
    // rehydrates from the desktop's live page list instead).
    if (isAgentBrowserId(p.browserId)) return null;
    // Never persist Magic / OAuth login tabs — stale auth.magic.link?params=
    // URLs restore as white "Not found" pages and re-trigger login loops.
    if (isEphemeralAuthBrowserUrl(p.url || '') || isEphemeralAuthBrowserUrl(p.title || '')) {
      return null;
    }
    // Drop native browserId — a fresh one is minted on restore.
    return {
      id: tab.id,
      title: tab.title,
      pinned: tab.pinned,
      payload: { kind: 'url', url: p.url || 'about:blank', title: p.title || tab.title },
    };
  }
  if (p.kind === 'file') {
    return {
      id: tab.id,
      title: tab.title,
      pinned: tab.pinned,
      payload: { kind: 'file', path: p.path, title: p.title },
    };
  }
  // deliverable — keep snapshot for reopen
  return {
    id: tab.id,
    title: tab.title,
    pinned: tab.pinned,
    payload: { kind: 'deliverable', deliverable: p.deliverable },
  };
}

function hydrateBrowserTab(tab: RightPanelTab, index = 0): RightPanelTab {
  if (tab.payload.kind === 'url') {
    const browserId = `eb_${Date.now().toString(36)}_${index.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    return {
      ...tab,
      payload: {
        kind: 'url',
        url: tab.payload.url || 'about:blank',
        title: tab.payload.title || tab.title,
        browserId,
      },
    };
  }
  return tab;
}

function loadPersistedRightPanel(): PersistedRightPanel | null {
  try {
    const raw = localStorage.getItem(RIGHT_PANEL_STORAGE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as PersistedRightPanel;
    if (!data || (data.mode !== 'browser' && data.mode !== 'terminal')) return null;
    if (!Array.isArray(data.browserTabs)) return null;
    return data;
  } catch {
    return null;
  }
}

/** What the L1/L2 rails do on a right-panel open/close transition. */
type RailsAction = 'collapse' | 'restore' | 'none';

/**
 * W1: the rails' response to a right-panel open/close transition.
 * Emitted ONLY on the transition edge — closed→open presses the rails away
 * (the panel needs the space), open→closed restores them. A rail state the
 * user set while the panel was closed is never fought behind their back, and
 * a panel that stays open across a mode switch emits nothing (LN-4).
 */
function railsForTransition(beforeOpen: boolean, afterOpen: boolean): RailsAction {
  if (beforeOpen === afterOpen) return 'none';
  return afterOpen ? 'collapse' : 'restore';
}

// ─────────────────────────────────────────────────────────────────────────────
// W2: the right panel as ONE state machine.
//
// A single state object owns the whole panel: mode, both tab pools (visible +
// stash) and fullscreen. ONE pure reducer (transitionPanel) decides every
// state change; the component only applies effects and emits rails. This kills:
//  - five parallel useState values that could disagree mid-render;
//  - the eight "*Ref" mirrors re-synced by hand during render (second sources);
//  - side effects inside useState updaters — double-invoked under StrictMode,
//    skipped when React defers the updater (LN-1/LN-2, the "Bilibili audio
//    kept playing after the tab UI was gone" bug class);
//  - restore/blank-tab logic copy-pasted across switchRightPanelMode,
//    toggleRightPanel and toggleTerminalPanel (now ONE ensurePoolOpen).
//
// Per-pool invariant: while visible (tabs.length > 0) the stash MIRRORS the
// visible set; collapsed ⇒ tabs=[] and the stash holds the last visible set.
// Closing the last tab explicitly discards both (old close semantics: the
// closed tab is gone, no restore point).
// ─────────────────────────────────────────────────────────────────────────────

interface PanelPool {
  tabs: RightPanelTab[];
  activeId: string | null;
  /** Last visible tabs while the pool is collapsed (panel hidden). */
  stashTabs: RightPanelTab[];
  stashActiveId: string | null;
}

interface RightPanelState {
  mode: RightPanelMode;
  fullscreen: boolean;
  browser: PanelPool;
  terminal: PanelPool;
}

/** Every mutation the right panel can receive — the reducer's whole input surface. */
type PanelIntent =
  | { type: 'open'; payload: RightPanelPayload }
  | { type: 'closeTab'; tabId: string }
  | { type: 'closeAll' }
  | { type: 'activate'; tabId: string }
  | { type: 'cycle'; delta: 1 | -1 }
  | { type: 'activateAt'; index: number }
  | { type: 'updateBrowser'; browserId: string; patch: { url?: string; title?: string; pageId?: number } }
  | { type: 'updateTerminal'; terminalId: string; patch: { title?: string; cwd?: string } }
  | { type: 'collapse' }
  | { type: 'toggleMode'; mode: RightPanelMode }
  | { type: 'switchMode'; mode: RightPanelMode }
  | { type: 'setMode'; mode: RightPanelMode }
  | { type: 'terminalExit'; terminalId: string }
  | { type: 'setFullscreen'; value: boolean }
  | { type: 'toggleFullscreen' };

/** Side effects a transition needs the component to apply — the reducer stays pure. */
interface PanelEffects {
  /** Native browser views to destroy (closed/evicted url tabs, exited shells). */
  destroyBrowser?: RightPanelPayload[];
  /** PTYs to forget + destroy (closed/evicted terminal tabs). */
  destroyTerminal?: RightPanelPayload[];
  /** browser.hideAll() — switching to terminal mode or collapsing browser mode. */
  hideBrowsers?: boolean;
  /** rememberTerminalId() for freshly minted shells. */
  rememberTerminal?: string[];
}

interface PanelTransition {
  next: RightPanelState;
  effects: PanelEffects;
  rails: RailsAction;
}

function emptyPool(): PanelPool {
  return { tabs: [], activeId: null, stashTabs: [], stashActiveId: null };
}

function blankBrowserTab(): RightPanelTab {
  const browserId = `eb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  return { id: newTabId(), title: 'New Tab', payload: { kind: 'url', url: 'about:blank', title: 'New Tab', browserId } };
}

function blankTerminalTab(): RightPanelTab {
  const terminalId = `term_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  return { id: newTabId(), title: 'Terminal', payload: { kind: 'terminal', terminalId, title: 'Terminal' } };
}

function poolFor(state: RightPanelState, mode: RightPanelMode): PanelPool {
  return mode === 'terminal' ? state.terminal : state.browser;
}

/** rightPanelOpen at this instant: the current mode's pool has visible tabs. */
function panelOpenIn(state: RightPanelState): boolean {
  return poolFor(state, state.mode).tabs.length > 0;
}

/** Replace one pool; `nextMode` defaults to keeping the current mode. */
function withPool(state: RightPanelState, mode: RightPanelMode, pool: PanelPool, nextMode: RightPanelMode = state.mode): RightPanelState {
  return mode === 'terminal'
    ? { ...state, mode: nextMode, terminal: pool }
    : { ...state, mode: nextMode, browser: pool };
}

/** Collapse: visible → stash (the restore point), active cleared. */
function collapsePool(pool: PanelPool): PanelPool {
  return { tabs: [], activeId: null, stashTabs: pool.tabs, stashActiveId: pool.activeId };
}

/**
 * 关掉右栏 = 折叠**两个**池。这是「关闭」的唯一实现，三条通道（右上角 ×、Cmd+L、
 * Cmd+J）共用。
 *
 * browser / terminal 是**同一块面板的两个视图**，不是两块面板。任何一条关闭路径
 * 若只折叠当前 mode 的池，另一池仍 tabs>0，而 `mode` 也被持久化 —— 刷新即被顶开。
 * 真机踩过两次（2026-12-08：先「收起面板」按钮，后两个快捷键）。
 * 已空的池只清 activeId，保住 stash（会话不丢，重开可还原）。
 */
function collapseEveryPool(state: RightPanelState): RightPanelState {
  const collapse = (pool: PanelPool): PanelPool =>
    pool.tabs.length === 0 ? { ...pool, activeId: null } : collapsePool(pool);
  return { ...state, browser: collapse(state.browser), terminal: collapse(state.terminal), fullscreen: false };
}

/**
 * Ensure a pool has a visible tab: keep as-is → restore the stash → mint a
 * blank. The ONE home of the restore-or-create logic that used to be
 * copy-pasted across three callbacks.
 */
function ensurePoolOpen(pool: PanelPool, mode: RightPanelMode): { pool: PanelPool; effects: PanelEffects } {
  if (pool.tabs.length > 0) return { pool, effects: {} };
  if (pool.stashTabs.length > 0) {
    const tabs = pool.stashTabs;
    const activeId = tabs.some(t => t.id === pool.stashActiveId) ? pool.stashActiveId! : tabs[0]!.id;
    return { pool: { tabs, activeId, stashTabs: tabs, stashActiveId: activeId }, effects: {} };
  }
  const tab = mode === 'terminal' ? blankTerminalTab() : blankBrowserTab();
  const effects: PanelEffects = tab.payload.kind === 'terminal'
    ? { rememberTerminal: [tab.payload.terminalId] }
    : {};
  return { pool: { tabs: [tab], activeId: tab.id, stashTabs: [tab], stashActiveId: tab.id }, effects };
}

/**
 * The pure reducer for the WHOLE right panel. Reads `state`, applies `intent`,
 * returns the next state plus the effects and rails the component must apply.
 * No I/O, no refs, no React — testable in isolation, and the single place any
 * panel question gets answered ("which invariant does this break?").
 */
function transitionPanel(state: RightPanelState, intent: PanelIntent): PanelTransition {
  const unchanged = (): PanelTransition => ({ next: state, effects: {}, rails: 'none' });

  switch (intent.type) {
    case 'open': {
      const payload = intent.payload;
      const key = payloadKey(payload);
      const isTerm = isTerminalPayload(payload);
      const targetMode: RightPanelMode = isTerm ? 'terminal' : 'browser';
      const beforeOpen = panelOpenIn(state);
      const effects: PanelEffects = {};
      if (isTerm) {
        effects.hideBrowsers = true;
        if (payload.kind === 'terminal') effects.rememberTerminal = [payload.terminalId];
      }
      const pool = poolFor(state, targetMode);
      // Dedupe by payload key: visible first, then stash. Re-opening a stashed
      // tab restores it to the FRONT and the new visible set becomes the stash
      // (old semantics — the rest of the stash yields to it).
      const existing = pool.tabs.find(t => payloadKey(t.payload) === key)
        ?? pool.stashTabs.find(t => payloadKey(t.payload) === key);
      let evicted: RightPanelTab[];
      let nextTabs: RightPanelTab[];
      let nextActive: string;
      if (existing && pool.tabs.some(t => t.id === existing.id)) {
        nextTabs = pool.tabs;
        nextActive = existing.id;
        evicted = [];
      } else {
        const head = existing ?? { id: newTabId(), title: payloadTitle(payload), payload };
        const result = evictOverLimit([head, ...pool.tabs]);
        nextTabs = result.tabs;
        evicted = result.evicted;
        nextActive = head.id;
      }
      for (const t of evicted) {
        if (t.payload.kind === 'url') (effects.destroyBrowser ??= []).push(t.payload);
        else if (t.payload.kind === 'terminal') (effects.destroyTerminal ??= []).push(t.payload);
      }
      const nextPool: PanelPool = { tabs: nextTabs, activeId: nextActive, stashTabs: nextTabs, stashActiveId: nextActive };
      return { next: withPool(state, targetMode, nextPool, targetMode), effects, rails: railsForTransition(beforeOpen, true) };
    }

    case 'closeTab': {
      const tabId = intent.tabId;
      // Locate the pool — browser pool checked first regardless of mode (old behaviour).
      const browserIdx = state.browser.tabs.findIndex(t => t.id === tabId);
      const mode: RightPanelMode = browserIdx >= 0 ? 'browser' : 'terminal';
      const pool = poolFor(state, mode);
      const idx = browserIdx >= 0 ? browserIdx : pool.tabs.findIndex(t => t.id === tabId);
      if (idx < 0) return unchanged();
      const closing = pool.tabs[idx]!;
      const effects: PanelEffects = {};
      if (closing.payload.kind === 'url') effects.destroyBrowser = [closing.payload];
      else if (closing.payload.kind === 'terminal') effects.destroyTerminal = [closing.payload];
      const beforeOpen = panelOpenIn(state);
      const next = pool.tabs.filter(t => t.id !== tabId);
      if (next.length === 0) {
        // Last visible tab: the pool empties completely — an explicit close
        // leaves no restore point (old semantics: stash emptied with it).
        const cleared = withPool(state, mode, emptyPool());
        const nextState: RightPanelState = state.mode === mode ? { ...cleared, fullscreen: false } : cleared;
        return { next: nextState, effects, rails: railsForTransition(beforeOpen, panelOpenIn(nextState)) };
      }
      const displayedActive = pool.tabs.some(t => t.id === pool.activeId) ? pool.activeId : pool.tabs[0]!.id;
      const nextActive = displayedActive === tabId ? next[Math.min(idx, next.length - 1)]!.id : pool.activeId;
      const nextPool: PanelPool = { tabs: next, activeId: nextActive, stashTabs: next, stashActiveId: nextActive };
      const nextState = withPool(state, mode, nextPool);
      return { next: nextState, effects, rails: railsForTransition(beforeOpen, panelOpenIn(nextState)) };
    }

    case 'closeAll': {
      const beforeOpen = panelOpenIn(state);
      const effects: PanelEffects = {};
      for (const t of state.browser.tabs) if (t.payload.kind === 'url') (effects.destroyBrowser ??= []).push(t.payload);
      for (const t of state.terminal.tabs) if (t.payload.kind === 'terminal') (effects.destroyTerminal ??= []).push(t.payload);
      const next: RightPanelState = { ...state, browser: emptyPool(), terminal: emptyPool(), fullscreen: false };
      return { next, effects, rails: railsForTransition(beforeOpen, false) };
    }

    case 'activate': {
      const pool = poolFor(state, state.mode);
      if (!pool.tabs.some(t => t.id === intent.tabId)) return unchanged();
      const nextPool: PanelPool = { ...pool, activeId: intent.tabId, stashActiveId: intent.tabId };
      return { next: withPool(state, state.mode, nextPool), effects: {}, rails: 'none' };
    }

    case 'cycle': {
      const pool = poolFor(state, state.mode);
      if (pool.tabs.length < 2) return unchanged();
      const curIdx = Math.max(0, pool.tabs.findIndex(t => t.id === pool.activeId));
      const nextIdx = (curIdx + intent.delta + pool.tabs.length) % pool.tabs.length;
      const nextId = pool.tabs[nextIdx]!.id;
      const nextPool: PanelPool = { ...pool, activeId: nextId, stashActiveId: nextId };
      return { next: withPool(state, state.mode, nextPool), effects: {}, rails: 'none' };
    }

    case 'activateAt': {
      const pool = poolFor(state, state.mode);
      const tab = pool.tabs[intent.index];
      if (!tab) return unchanged();
      const nextPool: PanelPool = { ...pool, activeId: tab.id, stashActiveId: tab.id };
      return { next: withPool(state, state.mode, nextPool), effects: {}, rails: 'none' };
    }

    case 'updateBrowser': {
      const pool = state.browser;
      let changed = false;
      const next = pool.tabs.map(t => {
        if (t.payload.kind !== 'url' || t.payload.browserId !== intent.browserId) return t;
        const url = intent.patch.url ?? t.payload.url;
        const title = intent.patch.title || t.payload.title || url;
        const pageId = intent.patch.pageId ?? t.payload.pageId;
        if (
          url === t.payload.url
          && title === (t.payload.title || t.title)
          && pageId === t.payload.pageId
          && title === t.title
        ) {
          return t;
        }
        changed = true;
        return {
          ...t,
          title,
          payload: { ...t.payload, url, title, ...(pageId != null ? { pageId } : {}) },
        };
      });
      if (!changed) return unchanged();
      return { next: withPool(state, 'browser', { ...pool, tabs: next, stashTabs: next }), effects: {}, rails: 'none' };
    }

    case 'updateTerminal': {
      const pool = state.terminal;
      let changed = false;
      const next = pool.tabs.map(t => {
        if (t.payload.kind !== 'terminal' || t.payload.terminalId !== intent.terminalId) return t;
        const title = intent.patch.title || t.payload.title || t.title;
        const cwd = intent.patch.cwd ?? t.payload.cwd;
        if (title === t.title && cwd === t.payload.cwd && title === (t.payload.title || t.title)) return t;
        changed = true;
        return { ...t, title, payload: { ...t.payload, title, ...(cwd != null ? { cwd } : {}) } };
      });
      if (!changed) return unchanged();
      return { next: withPool(state, 'terminal', { ...pool, tabs: next, stashTabs: next }), effects: {}, rails: 'none' };
    }

    case 'collapse': {
      const beforeOpen = panelOpenIn(state);
      const effects: PanelEffects = state.browser.tabs.length > 0 ? { hideBrowsers: true } : {};
      return { next: collapseEveryPool(state), effects, rails: railsForTransition(beforeOpen, false) };
    }

    case 'toggleMode': {
      const x = intent.mode;
      const beforeOpen = panelOpenIn(state);
      const currentPool = poolFor(state, state.mode);
      if (state.mode === x && currentPool.tabs.length > 0) {
        // 正在看 X → 这次按的是「关」；关的是整块面板（两个池一起），不是这一个模式。
        // 旧实现只 collapsePool(currentPool)，另一池仍活着 → 用户得按两个键才关干净。
        const effects: PanelEffects = state.browser.tabs.length > 0 ? { hideBrowsers: true } : {};
        return { next: collapseEveryPool(state), effects, rails: railsForTransition(beforeOpen, false) };
      }
      // Otherwise → switch to X and ensure a visible tab. The panel stays OPEN
      // across a mode switch → rails fire only when it was closed before (LN-4:
      // a switch is not close+open, so a user expand is not fought back).
      const ensured = ensurePoolOpen(poolFor(state, x), x);
      const effects: PanelEffects = { ...ensured.effects };
      if (x === 'terminal') effects.hideBrowsers = true;
      return { next: withPool(state, x, ensured.pool, x), effects, rails: railsForTransition(beforeOpen, true) };
    }

    case 'switchMode': {
      const x = intent.mode;
      const beforeOpen = panelOpenIn(state);
      const ensured = ensurePoolOpen(poolFor(state, x), x);
      const effects: PanelEffects = { ...ensured.effects };
      if (x === 'terminal') effects.hideBrowsers = true;
      return { next: withPool(state, x, ensured.pool, x), effects, rails: railsForTransition(beforeOpen, true) };
    }

    case 'setMode': {
      const x = intent.mode;
      if (state.mode === x) return unchanged();
      const beforeOpen = panelOpenIn(state);
      const effects: PanelEffects = {};
      if (x === 'terminal') effects.hideBrowsers = true;
      const next: RightPanelState = { ...state, mode: x };
      return { next, effects, rails: railsForTransition(beforeOpen, poolFor(next, x).tabs.length > 0) };
    }

    case 'terminalExit': {
      const pool = state.terminal;
      const idx = pool.tabs.findIndex(t => t.payload.kind === 'terminal' && t.payload.terminalId === intent.terminalId);
      if (idx < 0) {
        // Not visible any more (already closed) — just forget/destroy the PTY.
        return { next: state, effects: { destroyTerminal: [{ kind: 'terminal', terminalId: intent.terminalId }] }, rails: 'none' };
      }
      const tab = pool.tabs[idx]!;
      if (pool.tabs.length > 1) {
        // Multiple shells: close the exited tab through the SAME path as a
        // manual close — one close semantics, no second implementation.
        return transitionPanel(state, { type: 'closeTab', tabId: tab.id });
      }
      // Sole tab → swap in a fresh shell in place (keeps the tab id; old behaviour).
      const newTerminalId = `term_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const title = tab.payload.kind === 'terminal' ? (tab.payload.title || tab.title || 'Terminal') : 'Terminal';
      const cwd = tab.payload.kind === 'terminal' ? tab.payload.cwd : undefined;
      const freshTab: RightPanelTab = { id: tab.id, title, payload: { kind: 'terminal', terminalId: newTerminalId, title, cwd } };
      const beforeOpen = panelOpenIn(state);
      const nextPool: PanelPool = { tabs: [freshTab], activeId: freshTab.id, stashTabs: [freshTab], stashActiveId: freshTab.id };
      return {
        next: withPool(state, 'terminal', nextPool, 'terminal'),
        effects: { destroyTerminal: [tab.payload], rememberTerminal: [newTerminalId] },
        rails: railsForTransition(beforeOpen, true),
      };
    }

    case 'setFullscreen':
      return { next: { ...state, fullscreen: intent.value }, effects: {}, rails: 'none' };

    case 'toggleFullscreen':
      return { next: { ...state, fullscreen: !state.fullscreen }, effects: {}, rails: 'none' };
  }
}

/**
 * Initial state from the persisted snapshot. Terminal tabs restore as FRESH
 * shells (remembered cwd/title — no PTY scrollback); browserIds are re-minted;
 * ephemeral auth tabs are dropped. The rememberTerminalId side effect lives
 * HERE (initialisation, not a transition).
 */
function buildInitialRightPanelState(): RightPanelState {
  const emptyState: RightPanelState = { mode: 'browser', fullscreen: false, browser: emptyPool(), terminal: emptyPool() };
  const saved = loadPersistedRightPanel();
  if (!saved) return emptyState;

  const hydratedBrowserTabs = saved.browserTabs
    .map((t, i) => {
      try { return hydrateBrowserTab(t, i); } catch { return null; }
    })
    .filter((t): t is RightPanelTab => {
      if (!t || t.payload.kind === 'terminal') return false;
      if (t.payload.kind === 'url' && isEphemeralAuthBrowserUrl(t.payload.url || '')) return false;
      return true;
    });

  const browserActiveId = hydratedBrowserTabs.some(t => t.id === saved.browserActiveId)
    ? saved.browserActiveId
    : (hydratedBrowserTabs[0]?.id ?? null);

  // Fresh shells with remembered cwd/title (no PTY scrollback).
  const hydratedTerminalTabs: RightPanelTab[] = (saved.terminalTabs || []).map((t, i) => {
    const terminalId = `term_${Date.now().toString(36)}_${i.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    rememberTerminalId(terminalId);
    return {
      id: t.id || newTabId(),
      title: t.title || 'Terminal',
      payload: {
        kind: 'terminal' as const,
        terminalId,
        title: t.title || 'Terminal',
        cwd: t.cwd,
      },
    };
  });

  const terminalActiveId = hydratedTerminalTabs.some(t => t.id === saved.terminalActiveId)
    ? saved.terminalActiveId
    : (hydratedTerminalTabs[0]?.id ?? null);

  // Owner 2026-12-19：每次启动右侧栏**默认不显示**。上一次退出前开着的 tab 仍保留
  // 在 stash 里（Cmd+L / Cmd+J 一次即可恢复），但可见池为空 ⇒ rightPanelOpen=false、
  // rails 不被 spacePressure 压折 ⇒ 落地画面就是 L1 + 聊天区。
  // 旧实现照 `browserCollapsed`/`terminalCollapsed` 原样还原可见池 —— 上次关窗时
  // 面板开着，下次启动就顶着右栏、还把 L1 压没了。
  const browser: PanelPool = {
    tabs: [], activeId: null, stashTabs: hydratedBrowserTabs, stashActiveId: browserActiveId,
  };
  const terminal: PanelPool = {
    tabs: [], activeId: null, stashTabs: hydratedTerminalTabs, stashActiveId: terminalActiveId,
  };

  let mode: RightPanelMode = saved.mode;
  if (mode === 'terminal' && terminal.stashTabs.length === 0) mode = 'browser';
  if (mode === 'browser' && browser.stashTabs.length === 0 && terminal.stashTabs.length > 0) mode = 'terminal';

  return { mode, fullscreen: false, browser, terminal };
}

export interface LayoutContextValue {
  /**
   * Page-level L1/L2 rails (Team chat panels, Work project list) are collapsed.
   *
   * **This is NOT the L0 app rail.** The icon rail owns its own state
   * (`useResizablePanel('markus_sidebar')` in App.tsx) and has exactly one
   * writer: the Markus logo button. Coupling the two — the old behaviour, where
   * this flag was mirrored into the rail — made any keyboard-driven L1 expand
   * also expand the app rail, which the Owner explicitly does not want.
   *
   * W1: the rendered value is `spacePressure || userIntent` — the right panel
   * taking the space, or the user's explicit Cmd+B. ONE owner (this context);
   * pages consume it directly instead of mirroring it into local state.
   */
  leftCollapsed: boolean;
  setLeftCollapsed: (v: boolean) => void;
  toggleLeftCollapsed: () => void;

  /**
   * App 在这里注册 L0 图标栏的收起 setter（唯一注册点：App.tsx）。
   * `leftCollapsed` 每次 false→true 跳变（任何通道：Cmd+B、页面收起按钮、
   * 右栏空间压力）都调用它——Owner 2026-12-23：「无论通过何种方式收起侧边栏
   * 时，应该也收起主侧边栏」。L1 展开**不**调用它：L0 只认 Markus logo 那一次
   * 点击（Owner 2026-11-27 的解耦契约继续成立）。
   */
  setRailsCollapseHook: (fn: (() => void) | null) => void;

  /**
   * NOTE: the keyboard focus zone (keyboardPane / setKeyboardPane) used to live
   * here. It changes on almost every click (pointerdown → setKeyboardPane), so
   * keeping it in this value re-rendered EVERY useLayout() consumer — including
   * the whole Team page — on each pane flip (Windows rc.5 LoAF 2026-12-31:
   * pointerdown handler 0.8–1.0 s with the Team chunk on the stack). It now
   * lives in its own KeyboardPaneContext — read it with useKeyboardPane().
   */
  /** Focused page id while keyboardPane === 'l0' (may differ from the active route while browsing). */
  l0FocusPageId: string | null;
  setL0FocusPageId: (pageId: string | null) => void;

  /** Right-side content panel (preview / selection-to-agent). */
  rightPanelMode: RightPanelMode;
  setRightPanelMode: (mode: RightPanelMode) => void;
  /** Switch mode and ensure the target pool has a visible tab (restore or create). */
  switchRightPanelMode: (mode: RightPanelMode) => void;
  rightPanel: RightPanelPayload | null;
  rightPanelOpen: boolean;
  rightPanelTabs: RightPanelTab[];
  activeRightPanelTabId: string | null;
  openRightPanel: (payload: RightPanelPayload) => void;
  closeRightPanel: () => void;
  closeRightPanelTab: (tabId: string) => void;
  setActiveRightPanelTab: (tabId: string) => void;
  /** Update url/title/pageId for an embedded-browser tab (navigation sync). */
  updateRightPanelBrowserTab: (browserId: string, patch: { url?: string; title?: string; pageId?: number }) => void;
  /** Update title/cwd for an embedded-terminal tab. */
  updateRightPanelTerminalTab: (terminalId: string, patch: { title?: string; cwd?: string }) => void;
  /** Toggle browser-mode right panel (Cmd/Ctrl+L). */
  toggleRightPanel: () => void;
  /** Toggle terminal-mode right panel (Cmd/Ctrl+J). */
  toggleTerminalPanel: () => void;
  /** Collapse the panel if open; never opens / restores (unlike toggle). */
  collapseRightPanelOnly: () => void;
  /** Cycle active tab within the current mode. */
  cycleRightPanelTab: (delta: 1 | -1) => void;
  /** Activate the Nth tab (0-based) within the current mode. */
  activateRightPanelTabAt: (index: number) => void;
  /** Open a blank browser tab or shell in the current right-panel mode (Cmd/Ctrl+T). */
  openNewRightPanelTab: () => void;
  /**
   * PTY exited: close the tab when multiple terminals exist;
   * if it is the only terminal tab, replace it with a fresh shell.
   */
  handleTerminalExit: (terminalId: string) => void;

  /** Fullscreen preview: hide L1/L2 + chat, show only the right panel. */
  rightPanelFullscreen: boolean;
  setRightPanelFullscreen: (v: boolean) => void;
  toggleRightPanelFullscreen: () => void;

  /**
   * Whether the currently-active page renders a right-panel host.
   * Consumers (e.g. chat entity/file links) use this to decide between
   * opening the right panel vs. falling back to a modal.
   */
  hostAvailable: boolean;
  setHostAvailable: (v: boolean) => void;
}

const LayoutContext = createContext<LayoutContextValue | null>(null);

export function LayoutProvider({ children }: { children: React.ReactNode }) {
  // W2: ONE state object owns the whole right panel (mode, both pools,
  // fullscreen). Its single writer is `transition()` below; `panelRef` gives
  // synchronous reads between intents (React 18 does not run state updaters
  // inline — the old eight hand-mirrored "*Ref" fields were second sources
  // that could drift, and side effects inside updaters were skipped or
  // double-run; LN-1/LN-2).
  const initialPanel = useMemo(() => buildInitialRightPanelState(), []);
  const [panelState, setPanelState] = useState<RightPanelState>(initialPanel);
  const panelRef = useRef<RightPanelState>(initialPanel);

  // W1: TWO layers, ONE owner. `railsUserCollapsed` = the user's explicit
  // Cmd+B intent; `railsSpacePressure` = the right panel taking the space.
  // Rendered value = pressure || user. The old single boolean, mirrored into
  // Team/Work local state, let "panel closed" stomp a manual collapse and
  // "panel open" re-stomp an explicit user expand (LN-4/LN-7/LN-12).
  const [railsUserCollapsed, setRailsUserCollapsed] = useState(false);
  const [railsSpacePressure, setRailsSpacePressure] = useState(false);
  const leftCollapsed = railsSpacePressure || railsUserCollapsed;

  // L1 收起 ⇒ L0 联动收起（边沿触发：只在 false→true 跳变时调用一次；
  // 联动之后用户点 logo 展开 L0，不会被再次压回去）。ref 持有钩子，注册不触发重渲染。
  const railsCollapseHookRef = useRef<(() => void) | null>(null);
  const setRailsCollapseHook = useCallback((fn: (() => void) | null) => {
    railsCollapseHookRef.current = fn;
  }, []);
  const prevLeftCollapsedRef = useRef(leftCollapsed);
  useEffect(() => {
    const was = prevLeftCollapsedRef.current;
    prevLeftCollapsedRef.current = leftCollapsed;
    if (!was && leftCollapsed) railsCollapseHookRef.current?.();
  }, [leftCollapsed]);
  const [hostAvailable, setHostAvailable] = useState(false);
  // Start on L0 so JK can switch pages immediately after launch (Overview focused).
  const [keyboardPane, setKeyboardPaneState] = useState<KeyboardPane>('l0');
  const [l0FocusPageId, setL0FocusPageIdState] = useState<string | null>(null);

  const setKeyboardPane = useCallback((pane: KeyboardPane) => setKeyboardPaneState(pane), []);
  const setL0FocusPageId = useCallback((pageId: string | null) => setL0FocusPageIdState(pageId), []);

  // Pointer: (1) blur text fields when clicking outside so JK/HL resume without Escape;
  // (2) claim a keyboard pane via [data-keyboard-pane]. Clicks outside pane regions do
  // NOT clear the pane. Mark composer chrome with [data-keep-edit-focus] to keep typing.
  useEffect(() => {
    const isTextField = (el: Element | null): el is HTMLElement => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      return el.isContentEditable;
    };

    const onPointerDown = (e: PointerEvent) => {
      if (!(e.target instanceof Element)) return;

      const active = document.activeElement;
      if (isTextField(active)) {
        const insideField = active === e.target || active.contains(e.target);
        const keepEdit = !!e.target.closest('[data-keep-edit-focus]');
        const otherField = isTextField(e.target)
          || !!e.target.closest('input, textarea, select, [contenteditable="true"]');
        // Never steal focus from an embedded terminal.
        const intoXterm = !!e.target.closest('.xterm');
        if (!insideField && !keepEdit && !otherField && !intoXterm) {
          active.blur();
        }
      }

      const hit = e.target.closest('[data-keyboard-pane]');
      if (!hit) return;
      const pane = hit.getAttribute('data-keyboard-pane');
      if (pane !== 'l0' && pane !== 'l1' && pane !== 'content') return;
      setKeyboardPaneState(pane);
      if (pane === 'l0') {
        const pageEl = e.target.closest('[data-l0-page-id]');
        const pageId = pageEl?.getAttribute('data-l0-page-id');
        if (pageId) setL0FocusPageIdState(pageId);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, []);

  /**
   * The panel's single writer: reduce (pure) → commit → apply effects → emit
   * rails. panelRef.current is updated BEFORE the re-render so consecutive
   * intents inside one tick compose correctly (the old code raced this by
   * reading hand-mirrored refs that only synced during render).
   */
  const transition = useCallback((intent: PanelIntent) => {
    const { next, effects, rails } = transitionPanel(panelRef.current, intent);
    panelRef.current = next;
    setPanelState(next);
    for (const payload of effects.destroyBrowser ?? []) destroyBrowserIfNeeded(payload);
    for (const payload of effects.destroyTerminal ?? []) destroyTerminalIfNeeded(payload);
    if (effects.hideBrowsers) void window.markusDesktop?.browser?.hideAll?.({ keepAgent: true });
    for (const id of effects.rememberTerminal ?? []) rememberTerminalId(id);
    if (rails === 'collapse') setRailsSpacePressure(true);
    else if (rails === 'restore') setRailsSpacePressure(false);
  }, []);

  const setLeftCollapsed = useCallback((v: boolean) => {
    setRailsUserCollapsed(v);
    // Explicit expand clears BOTH layers (pressure included — LN-4);
    // explicit collapse only touches the user layer.
    if (!v) setRailsSpacePressure(false);
  }, []);
  const toggleLeftCollapsed = useCallback(() => {
    // Rendered-collapsed → expand and clear both layers; otherwise user-collapse.
    if (railsSpacePressure || railsUserCollapsed) {
      setRailsUserCollapsed(false);
      setRailsSpacePressure(false);
    } else {
      setRailsUserCollapsed(true);
    }
  }, [railsSpacePressure, railsUserCollapsed]);

  // Restored terminal mode or collapsed browser → keep native browser views hidden.
  useEffect(() => {
    if (initialPanel.mode === 'terminal' || initialPanel.browser.tabs.length === 0) {
      void window.markusDesktop?.browser?.hideAll?.({ keepAgent: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // W1: a panel RESTORED OPEN on mount (persisted tabs) presses the rails —
  // this replaces the mount firing of the old Team.tsx mirror effect.
  // One-shot and idempotent (StrictMode-safe).
  useEffect(() => {
    const openOnMount = initialPanel.mode === 'terminal'
      ? initialPanel.terminal.tabs.length > 0
      : initialPanel.browser.tabs.length > 0;
    if (openOnMount) setRailsSpacePressure(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Persist right-panel tabs across app restarts / Cmd+R shell reload.
  // A collapsed pool persists its STASH (visible=[] would wipe the session);
  // the JSON shape is unchanged, so old snapshots restore as-is.
  useEffect(() => {
    const browserCollapsed = panelState.browser.tabs.length === 0 && panelState.browser.stashTabs.length > 0;
    const terminalCollapsed = panelState.terminal.tabs.length === 0 && panelState.terminal.stashTabs.length > 0;
    const browserSource = browserCollapsed ? panelState.browser.stashTabs : panelState.browser.tabs;
    const terminalSource = terminalCollapsed ? panelState.terminal.stashTabs : panelState.terminal.tabs;

    const browserSerialized = browserSource
      .map(serializeBrowserTab)
      .filter((t): t is RightPanelTab => !!t);
    const terminalSerialized = terminalSource
      .filter(t => t.payload.kind === 'terminal')
      .map(t => ({
        id: t.id,
        title: t.title,
        cwd: t.payload.kind === 'terminal' ? t.payload.cwd : undefined,
      }));
    const payload: PersistedRightPanel = {
      mode: panelState.mode,
      browserTabs: browserSerialized,
      browserActiveId: browserCollapsed ? panelState.browser.stashActiveId : panelState.browser.activeId,
      terminalTabs: terminalSerialized,
      terminalActiveId: terminalCollapsed ? panelState.terminal.stashActiveId : panelState.terminal.activeId,
      browserCollapsed,
      terminalCollapsed,
    };
    try {
      localStorage.setItem(RIGHT_PANEL_STORAGE_KEY, JSON.stringify(payload));
    } catch { /* quota / private mode */ }
  }, [panelState]);

  // ── Public API: thin wrappers over transition() — stable identities ──

  const openRightPanel = useCallback((payload: RightPanelPayload) => {
    // Visit history: the single write point for file / deliverable opens — every
    // entry path in the app funnels through here (chat file links, deliverable
    // cards, entity cards, markdown links inside a preview). Recording before the
    // tab bookkeeping means re-opening an already-open target still refreshes its
    // recency (dedupe + bump happen inside recordHistoryVisit).
    const visit = historyVisitForPanel(payload);
    if (visit) recordHistoryVisit(visit);
    transition({ type: 'open', payload });
  }, [transition]);

  const closeRightPanel = useCallback(() => transition({ type: 'closeAll' }), [transition]);

  const closeRightPanelTab = useCallback((tabId: string) => transition({ type: 'closeTab', tabId }), [transition]);

  const setActiveRightPanelTab = useCallback((tabId: string) => transition({ type: 'activate', tabId }), [transition]);

  const updateRightPanelBrowserTab = useCallback(
    (browserId: string, patch: { url?: string; title?: string; pageId?: number }) =>
      transition({ type: 'updateBrowser', browserId, patch }),
    [transition],
  );

  const updateRightPanelTerminalTab = useCallback(
    (terminalId: string, patch: { title?: string; cwd?: string }) =>
      transition({ type: 'updateTerminal', terminalId, patch }),
    [transition],
  );

  const collapseRightPanelOnly = useCallback(() => transition({ type: 'collapse' }), [transition]);

  /** Toggle browser-mode right panel (Cmd/Ctrl+L). */
  const toggleRightPanel = useCallback(() => transition({ type: 'toggleMode', mode: 'browser' }), [transition]);

  /** Toggle terminal-mode right panel (Cmd/Ctrl+J). */
  const toggleTerminalPanel = useCallback(() => transition({ type: 'toggleMode', mode: 'terminal' }), [transition]);

  const setRightPanelMode = useCallback((mode: RightPanelMode) => transition({ type: 'setMode', mode }), [transition]);

  const switchRightPanelMode = useCallback((mode: RightPanelMode) => transition({ type: 'switchMode', mode }), [transition]);

  const cycleRightPanelTab = useCallback((delta: 1 | -1) => transition({ type: 'cycle', delta }), [transition]);

  const activateRightPanelTabAt = useCallback((index: number) => transition({ type: 'activateAt', index }), [transition]);

  /** Cmd/Ctrl+T — blank browser tab or new shell in the active right-panel mode. */
  const openNewRightPanelTab = useCallback(() => {
    if (panelRef.current.mode === 'terminal') {
      const terminalId = `term_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      transition({ type: 'open', payload: { kind: 'terminal', terminalId, title: 'Terminal' } });
      return;
    }
    const browserId = `eb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    transition({ type: 'open', payload: { kind: 'url', url: 'about:blank', title: 'New Tab', browserId } });
  }, [transition]);

  const handleTerminalExit = useCallback(
    (terminalId: string) => transition({ type: 'terminalExit', terminalId }),
    [transition],
  );

  const setRightPanelFullscreen = useCallback((v: boolean) => transition({ type: 'setFullscreen', value: v }), [transition]);
  const toggleRightPanelFullscreen = useCallback(() => transition({ type: 'toggleFullscreen' }), [transition]);

  // ── Derived view (single source: panelState) ──

  const activePool = panelState.mode === 'terminal' ? panelState.terminal : panelState.browser;
  const tabs = activePool.tabs;
  const activeTab = tabs.find(t => t.id === activePool.activeId) ?? tabs[0] ?? null;
  const rightPanel = activeTab?.payload ?? null;
  const rightPanelOpen = tabs.length > 0;

  const value = useMemo<LayoutContextValue>(() => ({
    leftCollapsed,
    setLeftCollapsed,
    toggleLeftCollapsed,
    setRailsCollapseHook,
    l0FocusPageId,
    setL0FocusPageId,
    rightPanelMode: panelState.mode,
    setRightPanelMode,
    switchRightPanelMode,
    rightPanel,
    rightPanelOpen,
    rightPanelTabs: tabs,
    activeRightPanelTabId: activeTab?.id ?? null,
    openRightPanel,
    closeRightPanel,
    closeRightPanelTab,
    setActiveRightPanelTab,
    updateRightPanelBrowserTab,
    updateRightPanelTerminalTab,
    toggleRightPanel,
    toggleTerminalPanel,
    collapseRightPanelOnly,
    cycleRightPanelTab,
    activateRightPanelTabAt,
    openNewRightPanelTab,
    handleTerminalExit,
    rightPanelFullscreen: panelState.fullscreen,
    setRightPanelFullscreen,
    toggleRightPanelFullscreen,
    hostAvailable,
    setHostAvailable,
  }), [
    leftCollapsed, setLeftCollapsed, toggleLeftCollapsed,
    setRailsCollapseHook,
    l0FocusPageId, setL0FocusPageId,
    panelState, rightPanel, rightPanelOpen, tabs, activeTab,
    openRightPanel, closeRightPanel, closeRightPanelTab,
    setActiveRightPanelTab, updateRightPanelBrowserTab, updateRightPanelTerminalTab,
    toggleRightPanel, toggleTerminalPanel, collapseRightPanelOnly,
    cycleRightPanelTab, activateRightPanelTabAt, openNewRightPanelTab, handleTerminalExit,
    setRightPanelMode, switchRightPanelMode,
    setRightPanelFullscreen, toggleRightPanelFullscreen, hostAvailable,
  ]);

  // The focused pane changes on almost every click, so it gets its own context:
  // a pane flip re-renders only the few readers (App, L1 rails, the page key
  // handlers) instead of every useLayout() consumer.
  const keyboardPaneValue = useMemo<KeyboardPaneContextValue>(
    () => ({ keyboardPane, setKeyboardPane }),
    [keyboardPane, setKeyboardPane],
  );

  return (
    <KeyboardPaneContext.Provider value={keyboardPaneValue}>
      <LayoutContext.Provider value={value}>{children}</LayoutContext.Provider>
    </KeyboardPaneContext.Provider>
  );
}

/** Returns the layout context, or null when rendered outside a LayoutProvider. */
export function useLayout(): LayoutContextValue | null {
  return useContext(LayoutContext);
}

export interface KeyboardPaneContextValue {
  /** Keyboard focus zone: L0 app rail ↔ page L1 ↔ L2 (when present) ↔ content. */
  keyboardPane: KeyboardPane;
  setKeyboardPane: (pane: KeyboardPane) => void;
}

/** Split out of LayoutContext — see the note on LayoutContextValue. */
const KeyboardPaneContext = createContext<KeyboardPaneContextValue | null>(null);

/** Keyboard focus zone. Null outside a LayoutProvider. */
export function useKeyboardPane(): KeyboardPaneContextValue | null {
  return useContext(KeyboardPaneContext);
}