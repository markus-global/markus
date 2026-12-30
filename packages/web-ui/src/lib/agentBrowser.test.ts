import { describe, it, expect, beforeEach } from 'vitest';
import {
  AGENT_PAGE_PREFIX,
  acceptAgentBrowserInvite,
  agentKey,
  agentPageToPanelPayload,
  alwaysShowAgentFor,
  applyAgentBrowserOwnership,
  consumeAgentBrowserPendingOpen,
  dismissAgentBrowserInvite,
  getAgentBrowserState,
  handleAgentBrowserPageEvent,
  hydrateAgentBrowserPages,
  isAgentBrowserEvent,
  markAgentBrowserSeen,
  requestAgentBrowserPresentation,
  resetAgentBrowserForTests,
  syncAgentBrowserViewing,
} from './agentBrowser.ts';

beforeEach(() => {
  resetAgentBrowserForTests();
});

describe('ownership predicate', () => {
  it('AGENT_PAGE_PREFIX literal is pinned (desktop embedded-browser-layout.ts asserts the same one)', () => {
    // 两处独立定义（desktop embedded-browser-layout.ts / web-ui lib/agentBrowser.ts，无共享导出）：
    // 任一边改字面量，两边测试至少一边红。
    expect(AGENT_PAGE_PREFIX).toBe('agent_page_');
  });

  it('recognises agent pages by prefix and by explicit origin', () => {
    expect(isAgentBrowserEvent({ browserId: 'agent_page_1' })).toBe(true);
    expect(isAgentBrowserEvent({ browserId: 'eb_1', origin: 'ui' })).toBe(false);
    expect(isAgentBrowserEvent({ browserId: 'whatever', origin: 'agent' })).toBe(true);
    expect(isAgentBrowserEvent({ browserId: 'eb_1' })).toBe(false);
  });
});

describe('page events fill the agent lane (never the right panel)', () => {
  it('opened/navigated upsert the page and mark away updates unseen', () => {
    handleAgentBrowserPageEvent({ type: 'opened', browserId: 'agent_page_a', pageId: 7, url: 'https://a.test/', title: 'A' });
    expect(getAgentBrowserState().pages['agent_page_a']).toMatchObject({
      browserId: 'agent_page_a', pageId: 7, url: 'https://a.test/', title: 'A', unseen: false,
    });

    handleAgentBrowserPageEvent({ type: 'navigated', browserId: 'agent_page_a', pageId: 7, url: 'https://a.test/2', title: 'A2' });
    expect(getAgentBrowserState().pages['agent_page_a']).toMatchObject({ url: 'https://a.test/2', title: 'A2', unseen: true });
  });

  it('navigation while the right panel is viewing that page does not mark it unseen', () => {
    handleAgentBrowserPageEvent({ type: 'opened', browserId: 'agent_page_a', pageId: 1, url: 'https://a.test/', title: 'A' });
    syncAgentBrowserViewing('agent_page_a');
    expect(getAgentBrowserState().viewingId).toBe('agent_page_a');
    handleAgentBrowserPageEvent({ type: 'navigated', browserId: 'agent_page_a', pageId: 1, url: 'https://a.test/x', title: 'X' });
    expect(getAgentBrowserState().pages['agent_page_a']!.unseen).toBe(false);
  });

  it('closed removes the page and clears viewingId bound to it', () => {
    handleAgentBrowserPageEvent({ type: 'opened', browserId: 'agent_page_a', pageId: 1, url: 'https://a.test/', title: 'A' });
    syncAgentBrowserViewing('agent_page_a');
    handleAgentBrowserPageEvent({ type: 'closed', browserId: 'agent_page_a', pageId: 1 });
    expect(getAgentBrowserState().pages['agent_page_a']).toBeUndefined();
    expect(getAgentBrowserState().viewingId).toBeNull();
  });

  it('ignores non-agent ids (defence: a `eb_*` page cannot enter the lane)', () => {
    handleAgentBrowserPageEvent({ type: 'opened', browserId: 'eb_1', pageId: 2, url: 'https://u.test/', title: 'U' });
    expect(Object.keys(getAgentBrowserState().pages)).toEqual([]);
  });

  it('hydrate and ownership fill the registry without clobbering existing entries', () => {
    handleAgentBrowserPageEvent({ type: 'opened', browserId: 'agent_page_a', pageId: 7, url: 'https://a.test/', title: 'A' });
    hydrateAgentBrowserPages([
      { browserId: 'agent_page_a', pageId: 7, url: 'https://a.test/', title: 'A' },
      { browserId: 'agent_page_b', pageId: 8, url: 'https://b.test/', title: 'B' },
      { browserId: 'eb_9', pageId: 9, url: 'https://user.test/', title: 'U' },
    ]);
    expect(Object.keys(getAgentBrowserState().pages).sort()).toEqual(['agent_page_a', 'agent_page_b']);

    applyAgentBrowserOwnership({ action: 'claimed', pageId: 8, agentId: 'agt_x', agentName: '研究员' });
    expect(getAgentBrowserState().pages['agent_page_b']).toMatchObject({ agentId: 'agt_x', agentName: '研究员' });
    expect(agentKey(getAgentBrowserState().pages['agent_page_b']!)).toBe('agt_x');

    applyAgentBrowserOwnership({ action: 'released', pageId: 8 });
    expect(getAgentBrowserState().pages['agent_page_b']!.agentId).toBeUndefined();
  });
});

describe('presentation invitations (non-blocking, view reuses the right panel)', () => {
  it('present adds a page if needed and records an invite without a pending open', () => {
    requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 3, url: 'https://p.test/', title: 'P', reason: '来看看' });
    const s = getAgentBrowserState();
    expect(s.pendingOpenId).toBeNull();
    expect(s.viewingId).toBeNull();
    expect(s.invites['agent_page_p']).toMatchObject({ browserId: 'agent_page_p', title: 'P', reason: '来看看' });
    expect(s.pages['agent_page_p']).toMatchObject({ url: 'https://p.test/' });
  });

  it('accept clears the invite + unseen; dismiss leaves the page running', () => {
    requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 3, url: 'https://p.test/', title: 'P' });
    acceptAgentBrowserInvite('agent_page_p');
    expect(getAgentBrowserState().invites['agent_page_p']).toBeUndefined();
    expect(getAgentBrowserState().pages['agent_page_p']).toBeDefined();
    expect(getAgentBrowserState().pages['agent_page_p']!.unseen).toBe(false);

    requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 3, url: 'https://p.test/', title: 'P' });
    dismissAgentBrowserInvite('agent_page_p');
    expect(getAgentBrowserState().invites['agent_page_p']).toBeUndefined();
    expect(getAgentBrowserState().pages['agent_page_p']).toBeDefined();
  });

  it('always-show remembers the agent and queues the next presentation for auto-open', () => {
    applyAgentBrowserOwnership({ action: 'claimed', pageId: 4, agentId: 'agt_x', agentName: '研究员' });
    requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 4, url: 'https://p.test/', title: 'P' });
    alwaysShowAgentFor('agent_page_p');
    expect(getAgentBrowserState().alwaysShow).toContain('agt_x');
    expect(getAgentBrowserState().pendingOpenId).toBeNull();

    requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 4, url: 'https://p.test/n', title: 'P2' });
    expect(getAgentBrowserState().invites['agent_page_p']).toBeUndefined();
    expect(getAgentBrowserState().pendingOpenId).toBe('agent_page_p');
    expect(consumeAgentBrowserPendingOpen()).toBe('agent_page_p');
    expect(getAgentBrowserState().pendingOpenId).toBeNull();
  });

  it('markSeen clears unseen + invite without touching page state', () => {
    handleAgentBrowserPageEvent({ type: 'opened', browserId: 'agent_page_a', pageId: 1, url: 'https://a.test/', title: 'A' });
    handleAgentBrowserPageEvent({ type: 'navigated', browserId: 'agent_page_a', pageId: 1, url: 'https://a.test/2', title: 'A2' });
    expect(getAgentBrowserState().pages['agent_page_a']!.unseen).toBe(true);
    markAgentBrowserSeen('agent_page_a');
    expect(getAgentBrowserState().pages['agent_page_a']!.unseen).toBe(false);
    expect(getAgentBrowserState().pages['agent_page_a']).toBeDefined();
  });
});

describe('right-panel tab payload', () => {
  it('builds a url payload keyed by browserId (same dedupe key the panel uses)', () => {
    const payload = agentPageToPanelPayload({
      browserId: 'agent_page_a', pageId: 7, url: 'https://a.test/x', title: 'A',
    });
    expect(payload).toEqual({
      kind: 'url', url: 'https://a.test/x', title: 'A', browserId: 'agent_page_a', pageId: 7,
    });
  });
});
