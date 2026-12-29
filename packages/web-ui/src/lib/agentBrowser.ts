import { useSyncExternalStore } from 'react';

/**
 * Agent Browser Session — the UI-side registry of **agent-owned** native pages.
 *
 * Why this store exists (design: the right panel is the USER's viewer):
 *
 *  A native page created by an agent (`agent_page_*`) is an *execution
 *  resource* owned by that agent's session — not a right-panel tab. It must
 *  never open / switch / replace what the user is looking at. This store keeps
 *  those pages in a separate "Agent browser" lane; the user picks a page to
 *  *view* in a standalone, resizable pane (`AgentBrowserViewer`), and an agent
 *  can ask to be shown with the non-blocking `present_page` tool (→ invite).
 *
 *  Single writer: only the functions below mutate state. Persisted to
 *  localStorage: pane geometry + "always show this agent" preferences only
 *  (pages/invites/viewing are runtime state of this app window).
 */

export const AGENT_BROWSER_STORAGE_KEY = 'markus_agent_browser_v1';
export const AGENT_PAGE_PREFIX = 'agent_page_';

export const PANE_MIN_WIDTH = 320;
export const PANE_MAX_WIDTH = 1600;
export const PANE_MIN_HEIGHT = 240;
export const PANE_MAX_HEIGHT = 1200;
export const PANE_DEFAULT = { width: 560, height: 640 } as const;

export interface AgentBrowserPage {
  browserId: string;
  pageId?: number;
  url: string;
  title: string;
  agentId?: string;
  agentName?: string;
  updatedAt: number;
  /** Page changed while the user is looking at something else. */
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
  /** browserId the standalone viewer pane is bound to (null = pane closed). */
  viewingId: string | null;
  pane: { width: number; height: number };
  /** Agent keys whose `present_page` auto-opens the viewer (user opted in). */
  alwaysShow: string[];
  /** pageId → owner, cached so an ownership event that beats the page event is not lost. */
  owners: Record<string, { agentId?: string; agentName?: string }>;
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

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function clampPaneSize(width: number, height: number): { width: number; height: number } {
  return {
    width: clamp(width, PANE_MIN_WIDTH, PANE_MAX_WIDTH),
    height: clamp(height, PANE_MIN_HEIGHT, PANE_MAX_HEIGHT),
  };
}

function loadPersisted(): { pane: { width: number; height: number }; alwaysShow: string[] } {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(AGENT_BROWSER_STORAGE_KEY) : null;
    if (!raw) return { pane: { ...PANE_DEFAULT }, alwaysShow: [] };
    const data = JSON.parse(raw) as { pane?: { width?: number; height?: number }; alwaysShow?: unknown };
    const pane = clampPaneSize(
      typeof data.pane?.width === 'number' ? data.pane.width : PANE_DEFAULT.width,
      typeof data.pane?.height === 'number' ? data.pane.height : PANE_DEFAULT.height,
    );
    const alwaysShow = Array.isArray(data.alwaysShow) ? data.alwaysShow.filter((k): k is string => typeof k === 'string') : [];
    return { pane, alwaysShow };
  } catch {
    return { pane: { ...PANE_DEFAULT }, alwaysShow: [] };
  }
}

function freshState(): AgentBrowserState {
  const persisted = loadPersisted();
  return {
    pages: {},
    invites: {},
    viewingId: null,
    pane: persisted.pane,
    alwaysShow: persisted.alwaysShow,
    owners: {},
  };
}

let state: AgentBrowserState = freshState();
const listeners = new Set<() => void>();

function persist(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(AGENT_BROWSER_STORAGE_KEY, JSON.stringify({ pane: state.pane, alwaysShow: state.alwaysShow }));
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

/** Test helper: reset all state (and storage-derived prefs). */
export function resetAgentBrowserForTests(): void {
  state = {
    pages: {},
    invites: {},
    viewingId: null,
    pane: { ...PANE_DEFAULT },
    alwaysShow: [],
    owners: {},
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
  // invite is pending and the (now known) agent is in alwaysShow, accept it.
  const invites = { ...state.invites };
  let viewingId = state.viewingId;
  for (const inv of Object.values(invites)) {
    const page = next[inv.browserId];
    if (page && state.alwaysShow.includes(agentKey(page))) {
      delete invites[inv.browserId];
      viewingId = inv.browserId;
      next[inv.browserId] = { ...page, unseen: false };
    }
  }
  setState({ ...state, owners, pages: next, invites, viewingId });
}

/**
 * Agent called `present_page` — non-blocking invitation. Auto-opens the viewer
 * only when the user previously opted into "always show this agent".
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
    setState({ ...state, pages, viewingId: req.browserId });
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

export function acceptAgentBrowserInvite(browserId: string): void {
  const page = state.pages[browserId];
  if (!page) return;
  const invites = { ...state.invites };
  delete invites[browserId];
  setState({
    ...state,
    invites,
    viewingId: browserId,
    pages: { ...state.pages, [browserId]: { ...page, unseen: false } },
  });
}

export function dismissAgentBrowserInvite(browserId: string): void {
  if (!(browserId in state.invites)) return;
  const invites = { ...state.invites };
  delete invites[browserId];
  setState({ ...state, invites });
}

/** "Always show this agent" — remembers the agent key and accepts its invite now. */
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
    viewingId: browserId,
    pages: { ...state.pages, [browserId]: { ...page, unseen: false } },
  });
}

export function openAgentBrowserView(browserId: string): void {
  const page = state.pages[browserId];
  if (!page) return;
  const invites = { ...state.invites };
  delete invites[browserId];
  setState({
    ...state,
    invites,
    viewingId: browserId,
    pages: { ...state.pages, [browserId]: { ...page, unseen: false } },
  });
}

/** Close the viewer pane only — the agent's page keeps running. */
export function closeAgentBrowserView(): void {
  if (state.viewingId === null) return;
  setState({ ...state, viewingId: null });
}

export function setAgentBrowserPaneSize(width: number, height: number): void {
  const pane = clampPaneSize(width, height);
  if (pane.width === state.pane.width && pane.height === state.pane.height) return;
  setState({ ...state, pane });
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
  });
}
