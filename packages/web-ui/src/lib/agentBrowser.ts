import { useSyncExternalStore } from 'react';
import type { RightPanelPayload } from '../contexts/LayoutContext.tsx';

/**
 * Agent Browser Session — the UI-side registry of **agent-owned** native pages.
 *
 * Design (2026-12-30, revised after Owner UX feedback):
 *
 *  - An agent-owned native page (`agent_page_*`) is an *execution resource* of
 *    that agent's session. Agent actions never open / switch / replace the
 *    user's right panel — they only feed this lane and (via `present_page`) a
 *    non-blocking invite.
 *  - **Viewing reuses the existing right-panel browser tab** (Owner: "应该复用
 *    之前的右侧栏浏览器"). When the user clicks 查看 / accepts an invite, we
 *    open a normal right-panel url tab bound to that agent page (owner badge from
 *    `ui:browser_ownership`); closing the tab only unbinds — the page keeps
 *    running in the agent session. There is no separate floating pane.
 *  - Context stays explicit (P3): a message only carries what the user attached
 *    via chip — the panel tab is not auto-attached.
 *
 *  State here is the agent-page registry + invites; `viewingId` is a **derived**
 *  mirror of "the right panel's active tab is an agent page" (synced by App).
 *  Persisted to localStorage: only the "always show this agent" preferences.
 */

export const AGENT_BROWSER_STORAGE_KEY = 'markus_agent_browser_v1';
export const AGENT_PAGE_PREFIX = 'agent_page_';

export interface AgentBrowserPage {
  browserId: string;
  pageId?: number;
  url: string;
  title: string;
  agentId?: string;
  agentName?: string;
  updatedAt: number;
  /** Page changed while the user is not looking at it (right-panel tab not active). */
  unseen: boolean;
}

export interface AgentBrowserInvite {
  browserId: string;
  pageId?: number;
  url: string;
  title: string;
  reason?: string;
  at: number;
}

export interface AgentBrowserState {
  pages: Record<string, AgentBrowserPage>;
  invites: Record<string, AgentBrowserInvite>;
  /**
   * browserId currently shown in the right panel (derived mirror of
   * `layout.rightPanel` when it is an agent page). Used for the "查看中" badge
   * and to suppress `unseen` on that page.
   */
  viewingId: string | null;
  /** Agent keys whose `present_page` auto-opens the right-panel tab (opt-in). */
  alwaysShow: string[];
  /** pageId → owner, cached so an ownership event that beats the page event is not lost. */
  owners: Record<string, { agentId?: string; agentName?: string }>;
  /**
   * browserId the UI layer should open as a right-panel tab now (set when an
   * "always show" agent presents a page). Consumed by `AgentBrowserInvites`.
   */
  pendingOpenId: string | null;
}

/** Stable key for "this agent" even before ownership info arrives. */
export function agentKey(page: Pick<AgentBrowserPage, 'agentId' | 'agentName'>): string {
  if (page.agentId) return page.agentId;
  if (page.agentName) return `name:${page.agentName}`;
  return 'unknown';
}

export function isAgentBrowserId(browserId: string | undefined | null): boolean {
  return !!browserId && browserId.startsWith(AGENT_PAGE_PREFIX);
}

/** Does this native page event describe an agent-owned page? */
export function isAgentBrowserEvent(event: { browserId?: string; origin?: 'agent' | 'ui' }): boolean {
  if (event.origin) return event.origin === 'agent';
  return isAgentBrowserId(event.browserId);
}

/** Payload for opening an agent page in the right-panel browser (dedupe key = browserId). */
export function agentPageToPanelPayload(page: Pick<AgentBrowserPage, 'browserId' | 'pageId' | 'url' | 'title'>): RightPanelPayload {
  return {
    kind: 'url',
    url: page.url || 'about:blank',
    title: page.title || page.url || page.browserId,
    browserId: page.browserId,
    ...(page.pageId != null ? { pageId: page.pageId } : {}),
  };
}

function loadPersisted(): { alwaysShow: string[] } {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(AGENT_BROWSER_STORAGE_KEY) : null;
    if (!raw) return { alwaysShow: [] };
    const data = JSON.parse(raw) as { alwaysShow?: unknown };
    const alwaysShow = Array.isArray(data.alwaysShow) ? data.alwaysShow.filter((k): k is string => typeof k === 'string') : [];
    return { alwaysShow };
  } catch {
    return { alwaysShow: [] };
  }
}

function freshState(): AgentBrowserState {
  const persisted = loadPersisted();
  return {
    pages: {},
    invites: {},
    viewingId: null,
    alwaysShow: persisted.alwaysShow,
    owners: {},
    pendingOpenId: null,
  };
}

let state: AgentBrowserState = freshState();
const listeners = new Set<() => void>();

function persist(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(AGENT_BROWSER_STORAGE_KEY, JSON.stringify({ alwaysShow: state.alwaysShow }));
  } catch { /* quota / private mode */ }
}

function setState(next: AgentBrowserState): void {
  state = next;
  persist();
  for (const fn of listeners) {
    try { fn(); } catch { /* listener error must not break the store */ }
  }
}

export function getAgentBrowserState(): AgentBrowserState {
  return state;
}

export function subscribeAgentBrowser(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** React binding. */
export function useAgentBrowserState(): AgentBrowserState {
  return useSyncExternalStore(subscribeAgentBrowser, getAgentBrowserState, getAgentBrowserState);
}

/** Test helper: reset all state. */
export function resetAgentBrowserForTests(): void {
  state = {
    pages: {},
    invites: {},
    viewingId: null,
    alwaysShow: [],
    owners: {},
    pendingOpenId: null,
  };
  listeners.clear();
}

function upsertPage(pages: Record<string, AgentBrowserPage>, patch: {
  browserId: string;
  pageId?: number;
  url?: string;
  title?: string;
  awayUnseen?: boolean;
}, owners?: AgentBrowserState['owners']): Record<string, AgentBrowserPage> {
  const prev = pages[patch.browserId];
  const url = patch.url || prev?.url || '';
  const title = patch.title || prev?.title || url || patch.browserId;
  const changed = !prev
    || (patch.url !== undefined && patch.url !== prev.url)
    || (patch.title !== undefined && patch.title !== prev.title && patch.title !== prev.title);
  const now = Date.now();
  const pageId = patch.pageId ?? prev?.pageId;
  const owner = pageId !== undefined ? owners?.[String(pageId)] : undefined;
  const next: AgentBrowserPage = {
    browserId: patch.browserId,
    pageId,
    url,
    title,
    agentId: prev?.agentId ?? owner?.agentId,
    agentName: prev?.agentName ?? owner?.agentName,
    updatedAt: changed ? now : (prev?.updatedAt ?? now),
    unseen: prev ? (prev.unseen || (!!patch.awayUnseen && changed)) : false,
  };
  return { ...pages, [patch.browserId]: next };
}

/**
 * Handle a native page event for an **agent-owned** page.
 * Non-agent events must be filtered by the caller (`isAgentBrowserEvent`).
 */
export function handleAgentBrowserPageEvent(event: {
  type: 'opened' | 'closed' | 'navigated' | 'selected' | 'loading' | 'loaded' | 'load-failed' | 'directory';
  browserId: string;
  pageId?: number;
  url?: string;
  title?: string;
}): void {
  if (!isAgentBrowserId(event.browserId)) return;
  const { browserId } = event;
  if (event.type === 'closed') {
    const pages = { ...state.pages };
    delete pages[browserId];
    const invites = { ...state.invites };
    delete invites[browserId];
    setState({
      ...state,
      pages,
      invites,
      viewingId: state.viewingId === browserId ? null : state.viewingId,
      pendingOpenId: state.pendingOpenId === browserId ? null : state.pendingOpenId,
    });
    return;
  }
  if (event.type === 'opened' || event.type === 'selected') {
    setState({
      ...state,
      pages: upsertPage(state.pages, {
        browserId,
        pageId: event.pageId,
        url: event.url,
        title: event.title,
        awayUnseen: false,
      }, state.owners),
    });
    return;
  }
  if (event.type === 'navigated' || event.type === 'loaded' || event.type === 'loading' || event.type === 'load-failed' || event.type === 'directory') {
    const viewing = state.viewingId === browserId;
    setState({
      ...state,
      pages: upsertPage(state.pages, {
        browserId,
        pageId: event.pageId,
        url: event.url,
        title: event.title,
        awayUnseen: !viewing,
      }, state.owners),
    });
  }
}

/** Replace runtime page registry from a fresh desktop `listPages()` snapshot. */
export function hydrateAgentBrowserPages(pages: Array<{ browserId: string; pageId?: number; url?: string; title?: string }>): void {
  let next = state.pages;
  for (const p of pages) {
    if (!isAgentBrowserId(p.browserId)) continue;
    next = upsertPage(next, { browserId: p.browserId, pageId: p.pageId, url: p.url, title: p.title }, state.owners);
  }
  if (next !== state.pages) setState({ ...state, pages: next });
}

/** Attach the owning agent (from the `ui:browser_ownership` stream) by pageId. */
export function applyAgentBrowserOwnership(event: {
  action: 'claimed' | 'released';
  pageId?: number;
  agentId?: string | null;
  agentName?: string | null;
}): void {
  if (typeof event.pageId !== 'number') return;
  const owners: AgentBrowserState['owners'] = { ...state.owners };
  if (event.action === 'released') {
    delete owners[String(event.pageId)];
  } else {
    owners[String(event.pageId)] = {
      ...owners[String(event.pageId)],
      ...(event.agentId != null ? { agentId: event.agentId } : {}),
      ...(event.agentName != null ? { agentName: event.agentName } : {}),
    };
  }
  let changed = false;
  const next: Record<string, AgentBrowserPage> = {};
  for (const [id, page] of Object.entries(state.pages)) {
    if (page.pageId !== event.pageId) { next[id] = page; continue; }
    changed = true;
    next[id] = {
      ...page,
      agentId: event.action === 'released' ? undefined : (event.agentId ?? owners[String(event.pageId)]?.agentId ?? page.agentId),
      agentName: event.action === 'released' ? undefined : (event.agentName ?? owners[String(event.pageId)]?.agentName ?? page.agentName),
    };
  }
  if (!changed) {
    setState({ ...state, owners });
    return;
  }
  // An agent name arriving may unlock "always show" for this agent: if an
  // invite is pending and the (now known) agent is in alwaysShow, queue the open.
  const invites = { ...state.invites };
  let pendingOpenId = state.pendingOpenId;
  for (const inv of Object.values(invites)) {
    const page = next[inv.browserId];
    if (page && state.alwaysShow.includes(agentKey(page))) {
      delete invites[inv.browserId];
      pendingOpenId = inv.browserId;
      next[inv.browserId] = { ...page, unseen: false };
    }
  }
  setState({ ...state, owners, pages: next, invites, pendingOpenId });
}

/**
 * Agent called `present_page` — non-blocking invitation. Auto-opens the right
 * panel tab only when the user previously opted into "always show this agent".
 */
export function requestAgentBrowserPresentation(req: {
  browserId: string;
  pageId?: number;
  url?: string;
  title?: string;
  reason?: string;
}): void {
  if (!isAgentBrowserId(req.browserId)) return;
  let pages = upsertPage(state.pages, {
    browserId: req.browserId,
    pageId: req.pageId,
    url: req.url,
    title: req.title,
  }, state.owners);
  const page = pages[req.browserId]!;
  if (state.alwaysShow.includes(agentKey(page))) {
    pages = { ...pages, [req.browserId]: { ...page, unseen: false } };
    setState({ ...state, pages, pendingOpenId: req.browserId });
    return;
  }
  setState({
    ...state,
    pages,
    invites: {
      ...state.invites,
      [req.browserId]: {
        browserId: req.browserId,
        pageId: req.pageId,
        url: page.url,
        title: page.title,
        reason: req.reason,
        at: Date.now(),
      },
    },
  });
}

/** User accepted an invite: clear the invite + unseen; the caller opens the right-panel tab. */
export function acceptAgentBrowserInvite(browserId: string): void {
  const page = state.pages[browserId];
  if (!page) return;
  const invites = { ...state.invites };
  delete invites[browserId];
  setState({
    ...state,
    invites,
    pages: { ...state.pages, [browserId]: { ...page, unseen: false } },
  });
}

export function dismissAgentBrowserInvite(browserId: string): void {
  if (!(browserId in state.invites)) return;
  const invites = { ...state.invites };
  delete invites[browserId];
  setState({ ...state, invites });
}

/** "Always show this agent" — remembers the agent key and clears this invite. */
export function alwaysShowAgentFor(browserId: string): void {
  const page = state.pages[browserId];
  if (!page) return;
  const key = agentKey(page);
  const alwaysShow = state.alwaysShow.includes(key) ? state.alwaysShow : [...state.alwaysShow, key];
  const invites = { ...state.invites };
  delete invites[browserId];
  setState({
    ...state,
    alwaysShow,
    invites,
    pages: { ...state.pages, [browserId]: { ...page, unseen: false } },
  });
}

/** Mark a page seen (lane "查看" click). */
export function markAgentBrowserSeen(browserId: string): void {
  const page = state.pages[browserId];
  if (!page || (!page.unseen && !(browserId in state.invites))) return;
  const invites = { ...state.invites };
  delete invites[browserId];
  setState({
    ...state,
    invites,
    pages: page.unseen ? { ...state.pages, [browserId]: { ...page, unseen: false } } : state.pages,
  });
}

/**
 * Derived mirror of "the right panel is currently showing this agent page".
 * App syncs it from `layout.rightPanel`; `null` when the panel shows anything
 * else (or is closed).
 */
export function syncAgentBrowserViewing(browserId: string | null): void {
  if (state.viewingId === browserId) {
    if (browserId) markAgentBrowserSeen(browserId);
    return;
  }
  const page = browserId ? state.pages[browserId] : undefined;
  setState({
    ...state,
    viewingId: browserId,
    pages: page && page.unseen ? { ...state.pages, [browserId!]: { ...page, unseen: false } } : state.pages,
  });
}

/** Read & clear the "open this agent page in the right panel now" request. */
export function consumeAgentBrowserPendingOpen(): string | null {
  const id = state.pendingOpenId;
  if (id !== null) setState({ ...state, pendingOpenId: null });
  return id;
}

/** After an explicit "end page" destroy call, drop it locally (also on `closed`). */
export function forgetAgentBrowserPage(browserId: string): void {
  if (!(browserId in state.pages)) return;
  const pages = { ...state.pages };
  delete pages[browserId];
  const invites = { ...state.invites };
  delete invites[browserId];
  setState({
    ...state,
    pages,
    invites,
    viewingId: state.viewingId === browserId ? null : state.viewingId,
    pendingOpenId: state.pendingOpenId === browserId ? null : state.pendingOpenId,
  });
}
