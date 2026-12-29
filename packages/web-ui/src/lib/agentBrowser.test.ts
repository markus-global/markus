import { describe, it, expect, beforeEach } from 'vitest';
import {
  PANE_DEFAULT,
  PANE_MAX_WIDTH,
  PANE_MIN_WIDTH,
  acceptAgentBrowserInvite,
  agentKey,
  alwaysShowAgentFor,
  applyAgentBrowserOwnership,
  clampPaneSize,
  closeAgentBrowserView,
  dismissAgentBrowserInvite,
  getAgentBrowserState,
  handleAgentBrowserPageEvent,
  hydrateAgentBrowserPages,
  isAgentBrowserEvent,
  openAgentBrowserView,
  requestAgentBrowserPresentation,
  resetAgentBrowserForTests,
  setAgentBrowserPaneSize,
} from './agentBrowser.ts';

beforeEach(() => {
  resetAgentBrowserForTests();
});

describe('ownership predicate', () => {
  it('recognises agent pages by prefix and by explicit origin', () => {
    expect(isAgentBrowserEvent({ browserId: 'agent_page_1' })).toBe(true);
    expect(isAgentBrowserEvent({ browserId: 'eb_1', origin: 'ui' })).toBe(false);
    expect(isAgentBrowserEvent({ browserId: 'whatever', origin: 'agent' })).toBe(true);
    expect(isAgentBrowserEvent({ browserId: 'eb_1' })).toBe(false);
  });
});

describe('page events never touch the user panel — they fill the agent lane', () => {
  it('opened/navigated upsert the page and mark away updates unseen', () => {
    handleAgentBrowserPageEvent({ type: 'opened', browserId: 'agent_page_a', pageId: 7, url: 'https://a.test/', title: 'A' });
    expect(getAgentBrowserState().pages['agent_page_a']).toMatchObject({
      browserId: 'agent_page_a', pageId: 7, url: 'https://a.test/', title: 'A', unseen: false,
    });

    handleAgentBrowserPageEvent({ type: 'navigated', browserId: 'agent_page_a', pageId: 7, url: 'https://a.test/2', title: 'A2' });
    expect(getAgentBrowserState().pages['agent_page_a']).toMatchObject({ url: 'https://a.test/2', title: 'A2', unseen: true });
  });

  it('navigation while the user is viewing that page does not mark it unseen', () => {
    handleAgentBrowserPageEvent({ type: 'opened', browserId: 'agent_page_a', pageId: 1, url: 'https://a.test/', title: 'A' });
    openAgentBrowserView('agent_page_a');
    handleAgentBrowserPageEvent({ type: 'navigated', browserId: 'agent_page_a', pageId: 1, url: 'https://a.test/x', title: 'X' });
    expect(getAgentBrowserState().pages['agent_page_a']!.unseen).toBe(false);
  });

  it('closed removes the page and closes the viewer bound to it', () => {
    handleAgentBrowserPageEvent({ type: 'opened', browserId: 'agent_page_a', pageId: 1, url: 'https://a.test/', title: 'A' });
    openAgentBrowserView('agent_page_a');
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

describe('presentation invitations (non-blocking)', () => {
  it('present adds a page if needed and records an invite without opening the viewer', () => {
    requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 3, url: 'https://p.test/', title: 'P', reason: '来看看' });
    const s = getAgentBrowserState();
    expect(s.viewingId).toBeNull();
    expect(s.invites['agent_page_p']).toMatchObject({ browserId: 'agent_page_p', title: 'P', reason: '来看看' });
    expect(s.pages['agent_page_p']).toMatchObject({ url: 'https://p.test/' });
  });

  it('accept opens the viewer and clears the invite; dismiss leaves the page running', () => {
    requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 3, url: 'https://p.test/', title: 'P' });
    acceptAgentBrowserInvite('agent_page_p');
    expect(getAgentBrowserState().viewingId).toBe('agent_page_p');
    expect(getAgentBrowserState().invites['agent_page_p']).toBeUndefined();
    expect(getAgentBrowserState().pages['agent_page_p']).toBeDefined();

    closeAgentBrowserView();
    requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 3, url: 'https://p.test/', title: 'P' });
    dismissAgentBrowserInvite('agent_page_p');
    expect(getAgentBrowserState().invites['agent_page_p']).toBeUndefined();
    expect(getAgentBrowserState().pages['agent_page_p']).toBeDefined();
    expect(getAgentBrowserState().viewingId).toBeNull();
  });

  it('always-show remembers the agent and auto-opens later presentations', () => {
    applyAgentBrowserOwnership({ action: 'claimed', pageId: 4, agentId: 'agt_x', agentName: '研究员' });
    requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 4, url: 'https://p.test/', title: 'P' });
    alwaysShowAgentFor('agent_page_p');
    expect(getAgentBrowserState().alwaysShow).toContain('agt_x');
    expect(getAgentBrowserState().viewingId).toBe('agent_page_p');
    closeAgentBrowserView();

    requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 4, url: 'https://p.test/n', title: 'P2' });
    expect(getAgentBrowserState().invites['agent_page_p']).toBeUndefined();
    expect(getAgentBrowserState().viewingId).toBe('agent_page_p');
  });
});

describe('pane geometry', () => {
  it('defaults to the documented size and clamps out-of-range drags', () => {
    expect(getAgentBrowserState().pane).toEqual({ ...PANE_DEFAULT });
    setAgentBrowserPaneSize(10, 10);
    expect(getAgentBrowserState().pane).toEqual({ width: PANE_MIN_WIDTH, height: 240 });
    setAgentBrowserPaneSize(99999, 99999);
    expect(getAgentBrowserState().pane.width).toBe(PANE_MAX_WIDTH);
    expect(clampPaneSize(Number.NaN, 500)).toEqual({ width: PANE_MIN_WIDTH, height: 500 });
  });
});
