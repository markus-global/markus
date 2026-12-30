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
 *  **Nothing is persisted**: the registry is runtime-only and rehydrates from
 *  `browser:list-pages` after a renderer reload. There is no "always auto-open"
 *  switch — opening the panel is always the user's click (Owner 2026-12-30).
 */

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
  /** pageId → owner, cached so an ownership event that beats the page event is not lost. */
  owners: Record<string, { agentId?: string; agentName?: string }>;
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

function freshState(): AgentBrowserState {
  return {
    pages: {},
    invites: {},
    viewingId: null,
    owners: {},
  };
}

let state: AgentBrowserState = freshState();
const listeners = new Set<() => void>();

function setState(next: AgentBrowserState): void {
  state = next;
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
  state = freshState();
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
    || (patch.title !== undefined && patch.title !== prev.title);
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
    // "New activity" = the URL actually changed. A page's first load emits
    // loading/loaded for the URL we already recorded — that must not light the
    // unseen dot on a page the user has never been shown.
    const prevUrl = state.pages[browserId]?.url;
    const urlChanged = !!event.url && event.url !== prevUrl;
    setState({
      ...state,
      pages: upsertPage(state.pages, {
        browserId,
        pageId: event.pageId,
        url: event.url,
        title: event.title,
        awayUnseen: !viewing && urlChanged,
      }, state.owners),
    });
  }
}

/**
 * Replace the runtime page registry with a fresh desktop `listPages()` snapshot.
 *
 * Reconciliation, not merge: pages the snapshot no longer lists are gone (closed
 * while our renderer was reloading, or destroyed by the user in another window) —
 * keeping them would leave a ghost row in the lane that no tool can ever touch
 * again. Invites for vanished pages are dropped the same way.
 */
export function hydrateAgentBrowserPages(pages: Array<{ browserId: string; pageId?: number; url?: string; title?: string }>): void {
  const live = new Set<string>();
  for (const p of pages) if (isAgentBrowserId(p.browserId)) live.add(p.browserId);

  let next: Record<string, AgentBrowserPage> = {};
  for (const [id, page] of Object.entries(state.pages)) {
    if (live.has(id)) next[id] = page;
  }
  for (const p of pages) {
    if (!isAgentBrowserId(p.browserId)) continue;
    next = upsertPage(next, { browserId: p.browserId, pageId: p.pageId, url: p.url, title: p.title }, state.owners);
  }

  const invites: Record<string, AgentBrowserInvite> = {};
  for (const [id, inv] of Object.entries(state.invites)) {
    if (live.has(id)) invites[id] = inv;
  }

  // Skip the state update when nothing changed (hydrate runs on every mount).
  const samePages = Object.keys(next).length === Object.keys(state.pages).length
    && Object.entries(next).every(([id, p]) => {
      const prev = state.pages[id];
      return !!prev && prev.url === p.url && prev.title === p.title && prev.pageId === p.pageId && prev.unseen === p.unseen;
    });
  const sameInvites = Object.keys(invites).length === Object.keys(state.invites).length;
  if (samePages && sameInvites) return;
  setState({ ...state, pages: next, invites });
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
  setState({ ...state, owners, pages: next });
}

/**
 * Agent called `present_page` — a non-blocking invitation. It NEVER opens the
 * right panel by itself: the user clicks View (or ignores it).
 */
export function requestAgentBrowserPresentation(req: {
  browserId: string;
  pageId?: number;
  url?: string;
  title?: string;
  reason?: string;
}): void {
  if (!isAgentBrowserId(req.browserId)) return;
  const pages = upsertPage(state.pages, {
    browserId: req.browserId,
    pageId: req.pageId,
    url: req.url,
    title: req.title,
  }, state.owners);
  const page = pages[req.browserId]!;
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
