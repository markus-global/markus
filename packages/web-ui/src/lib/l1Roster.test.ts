import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deriveL1Roster,
  loadSidebarUiPrefs,
  orderDmChannels,
  resolveRosterCursor,
  rosterTeamAgents,
  rosterTeams,
  saveSidebarUiPrefs,
  SIDEBAR_UI_STORAGE_KEY,
  splitGroupChats,
  type L1RosterAgent,
  type L1RosterGroupChat,
  type L1RosterHuman,
  type L1RosterItem,
  type L1RosterTeam,
} from './l1Roster.ts';

/** Minimal localStorage shim — mirrors browserHistory.test.ts. */
function installLocalStorage() {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
  });
  return store;
}

// ── Fixtures ────────────────────────────────────────────────────────────────
// Canonical agent order (ungrouped first, then per team in teams order):
//   a_ug1=0, a_ug2=1 (stale teamId → ungrouped bucket), a_t1x=2, a_t1y=3, a_t2x=4
const AGENTS: L1RosterAgent[] = [
  { id: 'a_ug1' },
  { id: 'a_t1x', teamId: 'team_1' },
  { id: 'a_ug2', teamId: 'team_gone' },
  { id: 'a_t1y', teamId: 'team_1' },
  { id: 'a_t2x', teamId: 'team_2' },
];
const TEAMS: L1RosterTeam[] = [
  { id: 'team_1', name: 'Platform' },
  { id: 'team_2', name: 'Growth' },
];
const HUMANS: L1RosterHuman[] = [{ id: 'u_alice' }, { id: 'u_bob' }];
const GROUP_CHATS: L1RosterGroupChat[] = [
  { id: 'gc_design', name: 'Design Guild', type: 'custom', channelKey: 'ch:design' },
  { id: 'gc_team1', name: 'Platform Sync', type: 'team', channelKey: 'group:team_1', teamId: 'team_1' },
  // No teamId but the name matches team_2 → name heuristic routes it to byTeam.
  { id: 'gc_growth', name: 'Growth Guild', type: 'team', channelKey: 'ch:growth' },
  { id: 'gc_loose', name: 'Nowhere Club', type: 'team', channelKey: 'ch:loose' },
  // Input order is dm1 BEFORE dm2; canonical positions say dm2 [0,1] < dm1 [2,4].
  { id: 'gc_dm1', name: 'DM: t1x/t2x', type: 'dm', channelKey: 'dm:a2a:a_t1x:a_t2x' },
  { id: 'gc_dm2', name: 'DM: ug1/ug2', type: 'dm', channelKey: 'dm:a2a:a_ug1:a_ug2' },
];

const ids = (roster: ReturnType<typeof deriveL1Roster>) => roster.map(it => it.id);

describe('splitGroupChats', () => {
  it('routes dm:a2a: channels to the dm bucket even when typed custom (prefix wins)', () => {
    const split = splitGroupChats(
      [{ id: 'x', name: 'DM', type: 'custom', channelKey: 'dm:a2a:a:b' }], TEAMS,
    );
    expect(split.dmChannels.map(gc => gc.id)).toEqual(['x']);
    expect(split.custom).toEqual([]);
  });

  it('routes custom-typed channels to the custom bucket', () => {
    const split = splitGroupChats(GROUP_CHATS, TEAMS);
    expect(split.custom.map(gc => gc.id)).toEqual(['gc_design']);
  });

  it('routes teamId channels to their team bucket', () => {
    const split = splitGroupChats(GROUP_CHATS, TEAMS);
    expect(split.byTeam.get('team_1')?.map(gc => gc.id)).toEqual(['gc_team1']);
  });

  it('falls back to name matching for teamId-less channels', () => {
    const split = splitGroupChats(GROUP_CHATS, TEAMS);
    expect(split.byTeam.get('team_2')?.map(gc => gc.id)).toEqual(['gc_growth']);
  });

  it('routes name-unmatched channels to unmatched', () => {
    const split = splitGroupChats(GROUP_CHATS, TEAMS);
    expect(split.unmatched.map(gc => gc.id)).toEqual(['gc_loose']);
  });
});

describe('deriveL1Roster — visual order', () => {
  it('emits the full L1 order: my-dm → humans → custom → unmatched → ungrouped agents → teams', () => {
    const roster = deriveL1Roster({
      authUserId: 'u_alice', humans: HUMANS, agents: AGENTS, teams: TEAMS, groupChats: GROUP_CHATS,
    });
    expect(ids(roster)).toEqual([
      'dm:u_alice', 'dm:u_bob',
      'channel:ch:design',
      'channel:ch:loose',
      'agent:a_ug1', 'agent:a_ug2',
      'team:team_1', 'team:team_2',
    ]);
  });

  it('puts the authUser dm row first and never duplicates it in the humans pass', () => {
    const roster = deriveL1Roster({
      authUserId: 'u_alice', humans: HUMANS, agents: [], teams: [], groupChats: [],
    });
    expect(ids(roster)).toEqual(['dm:u_alice', 'dm:u_bob']);
  });

  it('lists only ungrouped agents at top level when any exist (team agents stay nested)', () => {
    const roster = deriveL1Roster({
      agents: AGENTS, teams: TEAMS, groupChats: [], expandedTeams: new Set(['team_1']),
    });
    const topAgents = roster.filter((it): it is Extract<L1RosterItem, { kind: 'agent' }> => it.kind === 'agent' && it.teamId === undefined);
    expect(topAgents.map(it => it.agentId)).toEqual(['a_ug1', 'a_ug2']);
  });

  it('lists no top-level agents when teams exist but nothing is ungrouped', () => {
    const roster = deriveL1Roster({
      agents: [{ id: 'a_t1x', teamId: 'team_1' }], teams: TEAMS, groupChats: [],
    });
    expect(roster.filter(it => it.kind === 'agent')).toEqual([]);
  });

  it('falls back to the full agent list when there are no teams', () => {
    const roster = deriveL1Roster({
      agents: [{ id: 'a_x' }, { id: 'a_y', teamId: 'team_gone' }], teams: [], groupChats: [],
    });
    expect(roster.filter(it => it.kind === 'agent').map(it => it.agentId)).toEqual(['a_x', 'a_y']);
  });
});

describe('deriveL1Roster — team expansion (LN-23)', () => {
  it('nests an expanded team\'s agents directly after its team row, tagged with teamId, in roster order', () => {
    const roster = deriveL1Roster({
      agents: AGENTS, teams: TEAMS, groupChats: [], expandedTeams: new Set(['team_1']),
    });
    expect(ids(roster)).toEqual([
      'agent:a_ug1', 'agent:a_ug2',
      'team:team_1', 'agent:a_t1x', 'agent:a_t1y',
      'team:team_2',
    ]);
    const nested = roster.filter((it): it is Extract<L1RosterItem, { kind: 'agent' }> => it.kind === 'agent' && it.teamId === 'team_1');
    expect(nested.map(it => it.agentId)).toEqual(['a_t1x', 'a_t1y']);
  });

  it('omits collapsed teams\' agents from the roster', () => {
    const roster = deriveL1Roster({ agents: AGENTS, teams: TEAMS, groupChats: [] });
    expect(roster.filter(it => it.kind === 'agent' && it.teamId !== undefined)).toEqual([]);
  });

  it('exposes nested agents through rosterTeamAgents in roster order', () => {
    const roster = deriveL1Roster({
      agents: AGENTS, teams: TEAMS, groupChats: [], expandedTeams: new Set(['team_2', 'team_1']),
    });
    expect(rosterTeamAgents(roster, 'team_1').map(it => it.agentId)).toEqual(['a_t1x', 'a_t1y']);
    expect(rosterTeamAgents(roster, 'team_2').map(it => it.agentId)).toEqual(['a_t2x']);
    expect(rosterTeamAgents(roster, 'team_gone')).toEqual([]);
  });

  it('exposes team rows through rosterTeams in roster order', () => {
    const roster = deriveL1Roster({ agents: AGENTS, teams: TEAMS, groupChats: [] });
    expect(rosterTeams(roster).map(it => it.teamId)).toEqual(['team_1', 'team_2']);
  });
});

describe('deriveL1Roster — agent DM section', () => {
  it('includes agent DM channels only when the section is expanded', () => {
    const base = { agents: AGENTS, teams: TEAMS, groupChats: GROUP_CHATS };
    const collapsed = deriveL1Roster(base);
    expect(collapsed.filter(it => it.kind === 'channel' && it.channelKey.startsWith('dm:a2a:'))).toEqual([]);
    const expanded = deriveL1Roster({ ...base, dmSectionExpanded: true });
    expect(expanded.filter((it): it is Extract<L1RosterItem, { kind: 'channel' }> => it.kind === 'channel' && it.channelKey.startsWith('dm:a2a:')).map(it => it.channelKey))
      .toEqual(['dm:a2a:a_ug1:a_ug2', 'dm:a2a:a_t1x:a_t2x']);
  });
});

describe('orderDmChannels', () => {
  it('sorts by canonical agent positions, not input order', () => {
    const dms = GROUP_CHATS.filter(gc => gc.channelKey.startsWith('dm:a2a:'));
    const ordered = orderDmChannels(dms, AGENTS, TEAMS);
    expect(ordered.map(gc => gc.channelKey)).toEqual(['dm:a2a:a_ug1:a_ug2', 'dm:a2a:a_t1x:a_t2x']);
  });

  it('puts channels with unknown participants last', () => {
    const dms: L1RosterGroupChat[] = [
      { id: 'x', name: 'X', type: 'dm', channelKey: 'dm:a2a:a_ghost1:a_ghost2' },
      { id: 'y', name: 'Y', type: 'dm', channelKey: 'dm:a2a:a_ug1:a_ghost3' },
    ];
    const ordered = orderDmChannels(dms, AGENTS, TEAMS);
    expect(ordered.map(gc => gc.id)).toEqual(['y', 'x']);
  });

  it('breaks full ties by channelKey so the order never jitters', () => {
    const dms: L1RosterGroupChat[] = [
      { id: 'b', name: 'B', type: 'dm', channelKey: 'dm:a2a:zz:yy' },
      { id: 'a', name: 'A', type: 'dm', channelKey: 'dm:a2a:aa:bb' },
    ];
    const ordered = orderDmChannels(dms, AGENTS, TEAMS);
    expect(ordered.map(gc => gc.channelKey)).toEqual(['dm:a2a:aa:bb', 'dm:a2a:zz:yy']);
  });
});

describe('resolveRosterCursor', () => {
  const baseSelection = {
    selectedAgent: '', activeChannel: '', activeDmUserId: '',
    selectedTeamId: null, authUserId: 'u_alice',
  };
  const roster = deriveL1Roster({
    authUserId: 'u_alice', humans: HUMANS, agents: AGENTS, teams: TEAMS, groupChats: GROUP_CHATS,
    expandedTeams: new Set(['team_1']), dmSectionExpanded: true,
  });

  it('dm mode: finds the active human, falling back to the authUser', () => {
    expect(resolveRosterCursor(roster, { ...baseSelection, chatMode: 'dm', activeDmUserId: 'u_bob' }))
      .toBe(ids(roster).indexOf('dm:u_bob'));
    expect(resolveRosterCursor(roster, { ...baseSelection, chatMode: 'dm', activeDmUserId: '' }))
      .toBe(ids(roster).indexOf('dm:u_alice'));
    expect(resolveRosterCursor(roster, { ...baseSelection, chatMode: 'dm', activeDmUserId: '', authUserId: null }))
      .toBe(-1);
  });

  it('direct mode: anchors exactly on a listed agent (incl. nested team agents)', () => {
    expect(resolveRosterCursor(roster, { ...baseSelection, chatMode: 'direct', selectedAgent: 'a_t1x' }))
      .toBe(ids(roster).indexOf('agent:a_t1x'));
  });

  it('direct mode: falls back to the agent\'s team row when the agent is not listed (collapsed team)', () => {
    // a_t2x belongs to team_2, which is collapsed → its row is absent from the roster.
    expect(resolveRosterCursor(roster, {
      ...baseSelection, chatMode: 'direct', selectedAgent: 'a_t2x', selectedTeamId: 'team_2',
    })).toBe(ids(roster).indexOf('team:team_2'));
  });

  it('channel mode: anchors exactly on a listed channel', () => {
    expect(resolveRosterCursor(roster, { ...baseSelection, chatMode: 'channel', activeChannel: 'ch:design' }))
      .toBe(ids(roster).indexOf('channel:ch:design'));
  });

  it('channel mode: falls back to the selected team row for team channels (existing semantics)', () => {
    expect(resolveRosterCursor(roster, {
      ...baseSelection, chatMode: 'channel', activeChannel: 'group:team_2', selectedTeamId: 'team_2',
    })).toBe(ids(roster).indexOf('team:team_2'));
  });

  it('returns -1 when nothing matches', () => {
    expect(resolveRosterCursor(roster, { ...baseSelection, chatMode: 'direct', selectedAgent: 'a_ghost' }))
      .toBe(-1);
  });
});

describe('sidebar UI prefs (LN-24)', () => {
  beforeEach(() => { installLocalStorage(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('round-trips expandedTeams and dmSectionExpanded through the storage key', () => {
    saveSidebarUiPrefs({ expandedTeams: ['team_1'], dmSectionExpanded: true });
    expect(loadSidebarUiPrefs()).toEqual({ expandedTeams: ['team_1'], dmSectionExpanded: true });
    expect(localStorage.getItem(SIDEBAR_UI_STORAGE_KEY)).toBe(JSON.stringify({ expandedTeams: ['team_1'], dmSectionExpanded: true }));
  });

  it('returns defaults when the key is missing or corrupt', () => {
    expect(loadSidebarUiPrefs()).toEqual({ expandedTeams: [], dmSectionExpanded: false });
    localStorage.setItem(SIDEBAR_UI_STORAGE_KEY, '{not json');
    expect(loadSidebarUiPrefs()).toEqual({ expandedTeams: [], dmSectionExpanded: false });
    localStorage.setItem(SIDEBAR_UI_STORAGE_KEY, JSON.stringify({ expandedTeams: 'nope', dmSectionExpanded: 'yes' }));
    expect(loadSidebarUiPrefs()).toEqual({ expandedTeams: [], dmSectionExpanded: false });
  });
});