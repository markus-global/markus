import { describe, expect, it, vi } from 'vitest';
import {
  getPageFromHash, isKnownHashSegment, pageToHash, resolvePageId, hashPath,
  parseTeamHash, buildTeamChatHash, buildTeamDetailHash, PAGE,
} from './routes.ts';

function setHash(h: string) {
  window.location.hash = h;
}

describe('resolvePageId', () => {
  it('resolves slugs, canonical ids, and legacy aliases', () => {
    expect(resolvePageId('team')).toBe(PAGE.TEAM);
    expect(resolvePageId('chat')).toBe(PAGE.TEAM);
    expect(resolvePageId('output')).toBe(PAGE.DELIVERABLES);
    expect(resolvePageId('knowledge')).toBe(PAGE.DELIVERABLES);
    expect(resolvePageId('notifications')).toBe(PAGE.HOME);
    expect(resolvePageId('overview')).toBe(PAGE.HOME);
    expect(resolvePageId('governance')).toBe(PAGE.SETTINGS);
  });

  it('falls back to HOME for unknown segments', () => {
    expect(resolvePageId('bogus-resolve-xyz')).toBe(PAGE.HOME);
  });
});

describe('getPageFromHash', () => {
  it('reads the first segment of the hash', () => {
    setHash('#team');
    expect(getPageFromHash()).toBe(PAGE.TEAM);
    setHash('#team/d/conv-1');
    expect(getPageFromHash()).toBe(PAGE.TEAM);
    setHash('#output/dlv_x');
    expect(getPageFromHash()).toBe(PAGE.DELIVERABLES);
  });

  it('tolerates a leading slash — #/team resolves to TEAM, not HOME (LN-6 + W6)', () => {
    setHash('#/team');
    expect(getPageFromHash()).toBe(PAGE.TEAM);
    setHash('#/team/d/conv-1');
    expect(getPageFromHash()).toBe(PAGE.TEAM);
  });

  it('emits ONE console.warn per unknown segment (LN-6: a broken deep link gets a signal)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    setHash('#bogus-seg-l6');
    expect(getPageFromHash()).toBe(PAGE.HOME);
    // Second read of the same broken segment must NOT warn again.
    expect(getPageFromHash()).toBe(PAGE.HOME);
    const calls = warn.mock.calls.filter(c => String(c[0]).includes('bogus-seg-l6'));
    expect(calls).toHaveLength(1);
    warn.mockRestore();
  });

  it('does not warn for the empty hash or known segments', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    setHash('');
    expect(getPageFromHash()).toBe(PAGE.HOME);
    setHash('#team');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('isKnownHashSegment', () => {
  it('knows slugs, canonical ids and aliases; not garbage', () => {
    expect(isKnownHashSegment('team')).toBe(true);
    expect(isKnownHashSegment('chat')).toBe(true);
    expect(isKnownHashSegment('audit')).toBe(true);
    expect(isKnownHashSegment('notifications')).toBe(true);
    expect(isKnownHashSegment('nope-seg')).toBe(false);
    expect(isKnownHashSegment('')).toBe(false);
  });
});

describe('hashPath / pageToHash', () => {
  it('build address-bar slugs', () => {
    expect(pageToHash(PAGE.TEAM)).toBe('team');
    expect(hashPath(PAGE.TEAM)).toBe('#team');
    expect(hashPath(PAGE.DELIVERABLES, 'dlv_x')).toBe('#output/dlv_x');
  });
});

describe('parseTeamHash — the ONE Team sub-route parser (W6 · LN-27)', () => {
  it('classifies the three mobile layers', () => {
    expect(parseTeamHash('#team')).toEqual({ pageIsTeam: true, layer: 'roster' });
    expect(parseTeamHash('#team/t/team_1')).toEqual({ pageIsTeam: true, layer: 'team', teamId: 'team_1' });
    expect(parseTeamHash('#team/d')).toEqual({ pageIsTeam: true, layer: 'chat' });
    expect(parseTeamHash('#team/d/agt_x')).toEqual({ pageIsTeam: true, layer: 'chat', convKey: 'agt_x' });
  });

  it('decodes percent-encoded conv keys (ch:#general contains a hash)', () => {
    expect(parseTeamHash('#team/d/ch:%23general').convKey).toBe('ch:#general');
    expect(parseTeamHash('#team/d/dm:%20u_1').convKey).toBe('dm: u_1');
  });

  it('supports the legacy #chat alias exactly like #team', () => {
    expect(parseTeamHash('#chat')).toEqual({ pageIsTeam: true, layer: 'roster' });
    expect(parseTeamHash('#chat/d/agt_x').convKey).toBe('agt_x');
    expect(parseTeamHash('#chat/t/team_1').teamId).toBe('team_1');
  });

  it('tolerates a leading slash (#/team/d/x === #team/d/x)', () => {
    expect(parseTeamHash('#/team/d/agt_x').convKey).toBe('agt_x');
    expect(parseTeamHash('#/team/t/t1').teamId).toBe('t1');
  });

  it('non-team hashes are not team routes', () => {
    expect(parseTeamHash('#output').pageIsTeam).toBe(false);
    expect(parseTeamHash('#output/dlv_x')).toEqual({ pageIsTeam: false, layer: 'roster' });
    expect(parseTeamHash('').pageIsTeam).toBe(false);
  });

  it('unknown team sub-segments fall back to the roster (self-heal, never blank)', () => {
    expect(parseTeamHash('#team/zzz')).toEqual({ pageIsTeam: true, layer: 'roster' });
    expect(parseTeamHash('#team/t').layer).toBe('roster');
  });
});

describe('buildTeamChatHash / buildTeamDetailHash — round-trip', () => {
  it('build → parse is the identity for tricky conv keys', () => {
    for (const key of ['ch:#general', 'ch:group:team_1', 'dm:u_1', 'agt_x', 'custom:general']) {
      const route = parseTeamHash(buildTeamChatHash(key));
      expect(route.layer).toBe('chat');
      expect(route.convKey).toBe(key);
    }
  });

  it('build address-bar slugs', () => {
    expect(buildTeamChatHash('agt_x')).toBe('#team/d/agt_x');
    expect(buildTeamChatHash('ch:#general')).toBe('#team/d/ch:%23general');
    expect(buildTeamDetailHash('team_1')).toBe('#team/t/team_1');
  });
});