import { describe, expect, it } from 'vitest';
import { resolveConvUrlSync, type ConvSyncInput } from './teamUrlSync.ts';

/** Default input: desktop-equivalent (mobileLayer 'chat'), team page, real conv. */
const input = (over: Partial<ConvSyncInput> = {}): ConvSyncInput => ({
  pageIsTeam: true,
  mobileLayer: 'chat',
  urlConvKey: null,
  stateConvKey: 'agt_x',
  appliedFromUrl: false,
  userIntent: false,
  ...over,
});

describe('resolveConvUrlSync — W6 decision table (LN-10/LN-27)', () => {
  it('skip when the URL and the state name the same conversation', () => {
    expect(resolveConvUrlSync(input({ urlConvKey: 'agt_x', stateConvKey: 'agt_x' }))).toBe('skip');
    expect(resolveConvUrlSync(input({ urlConvKey: 'ch:#general', stateConvKey: 'ch:#general' }))).toBe('skip');
  });

  it('skip when the hash does not address the Team page', () => {
    expect(resolveConvUrlSync(input({ pageIsTeam: false, urlConvKey: null, stateConvKey: 'agt_y' }))).toBe('skip');
  });

  it('skip placeholder state — the auto-select fallback must not churn the URL', () => {
    expect(resolveConvUrlSync(input({ stateConvKey: '' }))).toBe('skip');
    expect(resolveConvUrlSync(input({ stateConvKey: '_direct' }))).toBe('skip');
    expect(resolveConvUrlSync(input({ stateConvKey: 'dm:' }))).toBe('skip');
    expect(resolveConvUrlSync(input({ stateConvKey: 'ch:' }))).toBe('skip');
  });

  it('replace (materialize, no history entry) when the chat layer shows but the URL carries no conv', () => {
    // Bare '#team' on desktop, a legacy '#team/d' bookmark, or the auto-select
    // fallback landing on a real conversation — all heal WITHOUT a new entry.
    expect(resolveConvUrlSync(input({ urlConvKey: null, stateConvKey: 'agt_x' }))).toBe('replace');
  });

  it('push (ONE history entry) when the user switched conversation', () => {
    expect(resolveConvUrlSync(input({ urlConvKey: 'agt_old', stateConvKey: 'agt_new' }))).toBe('push');
  });

  it('appliedFromUrl skips — the same-flush state is stale; the URL is already the target', () => {
    // Real-machine probe: direction-2 writing here (replace OR push) pushed the
    // STALE conv back over the Back navigation → the view bounced. Skip is the
    // only correct action; the next commit re-evaluates with caught-up state.
    expect(resolveConvUrlSync(input({
      urlConvKey: 'agt_new', stateConvKey: 'agt_old', appliedFromUrl: true,
    }))).toBe('skip');
  });

  it('mobile parent layers: only an explicit intent enters the chat layer', () => {
    // L1 roster / L2 team detail are intentional URL states — auto-select and
    // background effects must NOT drag the user into a chat.
    expect(resolveConvUrlSync(input({ mobileLayer: 'roster', urlConvKey: null, userIntent: false }))).toBe('skip');
    expect(resolveConvUrlSync(input({ mobileLayer: 'roster', urlConvKey: null, userIntent: true }))).toBe('push');
    expect(resolveConvUrlSync(input({ mobileLayer: 'team', urlConvKey: null, userIntent: false }))).toBe('skip');
    expect(resolveConvUrlSync(input({ mobileLayer: 'team', urlConvKey: null, userIntent: true }))).toBe('push');
  });
});