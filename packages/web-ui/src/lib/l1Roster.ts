/**
 * L1 roster — single derivation (W7 / LN-23 + LN-24, 2026-12-06 review).
 *
 * Before W7 the flat keyboard roster (`l1NavItems` in ChatTeamSidebar) was
 * rebuilt independently of the render tree, and the agent-DM section kept its
 * own third order map. Two order lists drift: selecting a team member (via L2,
 * a deep link or a notification) left `findIndex` at -1 and the j/k cursor
 * jumped back to the top of the list.
 *
 * This module is the ONLY place that derives:
 *   1. the group-chat split (byTeam / unmatched / custom / dmChannels),
 *   2. the canonical agent order (ungrouped first, then per team in teams
 *      order) — shared by the roster AND the agent-DM channel ordering so the
 *      DM order never jitters with team expansion state,
 *   3. the flat L1 roster in visual order (j/k, scrollIntoView and the render
 *      tree all consume it), and
 *   4. the j/k cursor resolution for the current selection.
 *
 * Roster membership of team members follows the team's EXPANSION state
 * (`expandedTeams`): an expanded team's members are listed right after its
 * team row (they are rendered as nested rows); a collapsed team's members are
 * absent — the cursor then anchors on the team row instead (see
 * `resolveRosterCursor`).
 *
 * LN-24: the sidebar UI prefs (team expansion + agent-DM section) persist as
 * ONE object under `markus_team_sidebar_ui`, alongside the existing width /
 * L2-visibility persistence — no more per-feature ad-hoc strategies.
 */

// ── Types ───────────────────────────────────────────────────────────────────

export type L1RosterItem =
  | { kind: 'dm'; id: string; userId: string }
  | { kind: 'channel'; id: string; channelKey: string }
  | { kind: 'agent'; id: string; agentId: string; teamId?: string }
  | { kind: 'team'; id: string; teamId: string };

export type L1RosterAgentItem = Extract<L1RosterItem, { kind: 'agent' }>;

/** Structural minimums — AgentInfo / TeamInfo / the groupChats prop satisfy these. */
export interface L1RosterAgent { id: string; teamId?: string | null }
export interface L1RosterTeam { id: string; name?: string }
export interface L1RosterGroupChat {
  id: string;
  name: string;
  type: string;
  channelKey: string;
  memberCount?: number;
  teamId?: string;
}
export interface L1RosterHuman { id: string }

export interface L1RosterInput {
  authUserId?: string | null;
  humans?: L1RosterHuman[];
  agents: L1RosterAgent[];
  teams: L1RosterTeam[];
  groupChats: L1RosterGroupChat[];
  /** Teams whose member rows are visible (nested right after the team row). */
  expandedTeams?: ReadonlySet<string>;
  /** Whether the agent-DM section is expanded (its channels join the roster). */
  dmSectionExpanded?: boolean;
}

export interface GroupChatSplit {
  byTeam: Map<string, L1RosterGroupChat[]>;
  unmatched: L1RosterGroupChat[];
  custom: L1RosterGroupChat[];
  dmChannels: L1RosterGroupChat[];
}

export interface RosterCursorSelection {
  chatMode: 'dm' | 'direct' | 'channel';
  selectedAgent: string;
  activeChannel: string;
  activeDmUserId: string;
  selectedTeamId?: string | null;
  authUserId?: string | null;
}

// ── Group-chat split (moved verbatim from ChatTeamSidebar) ─────────────────

/**
 * Bucket group chats the way the L1 render tree sections them. Precedence:
 * `dm:a2a:` prefix wins over everything; then `custom` type; then an explicit
 * `teamId`; then a name-matching heuristic against the team list; else
 * unmatched. The heuristic exists because legacy group chats predate teamId.
 */
export function splitGroupChats(
  groupChats: L1RosterGroupChat[],
  teams: L1RosterTeam[],
): GroupChatSplit {
  const byTeam = new Map<string, L1RosterGroupChat[]>();
  const unmatched: L1RosterGroupChat[] = [];
  const custom: L1RosterGroupChat[] = [];
  const dmChannels: L1RosterGroupChat[] = [];
  for (const gc of groupChats) {
    if (gc.channelKey.startsWith('dm:a2a:')) {
      dmChannels.push(gc);
    } else if (gc.type === 'custom') {
      custom.push(gc);
    } else if (gc.teamId) {
      const list = byTeam.get(gc.teamId) ?? [];
      list.push(gc);
      byTeam.set(gc.teamId, list);
    } else {
      const team = teams.find(t =>
        gc.name.toLowerCase().includes((t.name ?? '').toLowerCase())
        || (t.name ?? '').toLowerCase().includes(gc.name.toLowerCase()));
      if (team) {
        const list = byTeam.get(team.id) ?? [];
        list.push(gc);
        byTeam.set(team.id, list);
      } else {
        unmatched.push(gc);
      }
    }
  }
  return { byTeam, unmatched, custom, dmChannels };
}

// ── Canonical agent order (shared by roster + DM ordering) ──────────────────

/**
 * The ONE agent order: ungrouped members first (input order), then each
 * team's members in `teams` order. An agent whose teamId no longer resolves
 * counts as ungrouped (same rule as the sidebar's agentsByTeam bucketing).
 * `deriveL1Roster` emits agents in this order; `orderDmChannels` uses the
 * positions as sort keys — one derivation, two consumers.
 */
function canonicalAgentOrder(agents: L1RosterAgent[], teams: L1RosterTeam[]): Map<string, number> {
  const teamIds = new Set(teams.map(t => t.id));
  const grouped = new Map<string, L1RosterAgent[]>();
  const order = new Map<string, number>();
  let idx = 0;
  for (const a of agents) {
    if (a.teamId && teamIds.has(a.teamId)) {
      const list = grouped.get(a.teamId) ?? [];
      list.push(a);
      grouped.set(a.teamId, list);
    } else {
      order.set(a.id, idx++);
    }
  }
  for (const tm of teams) {
    for (const a of grouped.get(tm.id) ?? []) order.set(a.id, idx++);
  }
  return order;
}

// ── Agent-DM channel ordering ───────────────────────────────────────────────

/**
 * Deterministic order for `dm:a2a:<idA>:<idB>` channels.
 *
 * Sort key = the positions of the two participants in the canonical agent
 * order (earlier participant first, then earlier second participant). Why not
 * by "initiator": A↔B and B↔A are the same conversation (channelKey is
 * normalized by sorted id), so only the EARLIER endpoint in L1 keeps
 * "secretary's DMs" stably at the top regardless of direction. Participants
 * unknown to the roster sort last; full ties break on channelKey so the order
 * never jitters between renders.
 */
export function orderDmChannels<T extends L1RosterGroupChat>(
  channels: T[],
  agents: L1RosterAgent[],
  teams: L1RosterTeam[],
): T[] {
  const order = canonicalAgentOrder(agents, teams);
  const UNKNOWN = Number.MAX_SAFE_INTEGER;
  const laneIndices = (channelKey: string): number[] => {
    const parts = channelKey.split(':');
    if (parts.length < 4) return [];
    return [parts[2], parts[3]].map(p => order.get(p) ?? UNKNOWN).sort((a, b) => a - b);
  };
  return [...channels].sort((x, y) => {
    const ix = laneIndices(x.channelKey);
    const iy = laneIndices(y.channelKey);
    const x0 = ix[0] ?? UNKNOWN, x1 = ix[1] ?? UNKNOWN;
    const y0 = iy[0] ?? UNKNOWN, y1 = iy[1] ?? UNKNOWN;
    if (x0 !== y0) return x0 - y0;
    if (x1 !== y1) return x1 - y1;
    return x.channelKey.localeCompare(y.channelKey);
  });
}

// ── The flat roster ─────────────────────────────────────────────────────────

const channelItem = (gc: L1RosterGroupChat): L1RosterItem =>
  ({ kind: 'channel', id: `channel:${gc.channelKey}`, channelKey: gc.channelKey });

/**
 * The flat L1 roster in VISUAL order — the single list that rendering order,
 * j/k navigation, scrollIntoView and the DM ordering all derive from:
 *
 *   1. People: my-notes row first, then the other humans (render order of the
 *      People section).
 *   2. Custom group chats, then unmatched group chats (render order).
 *   3. Top-level agents: ungrouped members — or the full agent list only when
 *      there are no teams at all (legacy flat fallback).
 *   4. Each team as a row; an EXPANDED team's members follow its row, tagged
 *      with `teamId` (nested render rows). Collapsed teams contribute only
 *      their row.
 *   5. Agent-DM channels, only while the DM section is expanded, in
 *      `orderDmChannels` order.
 */
export function deriveL1Roster(input: L1RosterInput): L1RosterItem[] {
  const {
    authUserId, humans = [], agents, teams, groupChats,
    expandedTeams, dmSectionExpanded,
  } = input;
  const items: L1RosterItem[] = [];

  const split = splitGroupChats(groupChats, teams);

  // 1. People section — authUser first, then other humans (deduped).
  if (authUserId) items.push({ kind: 'dm', id: `dm:${authUserId}`, userId: authUserId });
  for (const h of humans) {
    if (h.id === authUserId) continue;
    items.push({ kind: 'dm', id: `dm:${h.id}`, userId: h.id });
  }

  // 2. Custom group chats, then unmatched.
  for (const gc of split.custom) items.push(channelItem(gc));
  for (const gc of split.unmatched) items.push(channelItem(gc));

  // 3. Top-level agents: ungrouped members, or the flat fallback when there
  //    are no teams at all. (Kept verbatim from the pre-W7 roster rule.)
  const teamIds = new Set(teams.map(t => t.id));
  const ungrouped = agents.filter(a => !(a.teamId && teamIds.has(a.teamId)));
  const agentSource = ungrouped.length > 0 ? ungrouped : (teams.length === 0 ? agents : []);
  for (const a of agentSource) {
    items.push({ kind: 'agent', id: `agent:${a.id}`, agentId: a.id });
  }

  // 4. Team rows; expanded teams contribute their members inline (LN-23).
  for (const tm of teams) {
    items.push({ kind: 'team', id: `team:${tm.id}`, teamId: tm.id });
    if (expandedTeams?.has(tm.id)) {
      for (const a of agents) {
        if (a.teamId === tm.id) {
          items.push({ kind: 'agent', id: `agent:${a.id}`, agentId: a.id, teamId: tm.id });
        }
      }
    }
  }

  // 5. Agent-DM channels (section expanded only), canonical order.
  if (dmSectionExpanded) {
    for (const gc of orderDmChannels(split.dmChannels, agents, teams)) {
      items.push(channelItem(gc));
    }
  }

  return items;
}

/** Nested agent rows of one expanded team, in roster order. */
export function rosterTeamAgents(roster: L1RosterItem[], teamId: string): L1RosterAgentItem[] {
  return roster.filter((it): it is L1RosterAgentItem => it.kind === 'agent' && it.teamId === teamId);
}

/** Team rows in roster order — the render tree iterates THESE, not `teams`. */
export function rosterTeams(roster: L1RosterItem[]): Extract<L1RosterItem, { kind: 'team' }>[] {
  return roster.filter((it): it is Extract<L1RosterItem, { kind: 'team' }> => it.kind === 'team');
}

// ── j/k cursor resolution ───────────────────────────────────────────────────

/**
 * Index of the roster row the j/k cursor should start from for the current
 * selection, or -1 when nothing matches.
 *
 * `direct` mode: exact match on the selected agent; when the agent is NOT in
 * the roster (member of a collapsed team, selected via L2 / deep link /
 * notification) the cursor anchors on that agent's team row instead of
 * jumping to the top — the LN-23 regression. `channel` mode keeps the
 * pre-existing team-row fallback for synthetic team channels
 * (`group:<teamId>` rows have no roster entry of their own).
 */
export function resolveRosterCursor(roster: L1RosterItem[], sel: RosterCursorSelection): number {
  if (sel.chatMode === 'dm') {
    const uid = sel.activeDmUserId || sel.authUserId || '';
    if (!uid) return -1;
    return roster.findIndex(it => it.kind === 'dm' && it.userId === uid);
  }
  if (sel.chatMode === 'direct') {
    const exact = roster.findIndex(it => it.kind === 'agent' && it.agentId === sel.selectedAgent);
    if (exact >= 0) return exact;
    if (sel.selectedTeamId) {
      return roster.findIndex(it => it.kind === 'team' && it.teamId === sel.selectedTeamId);
    }
    return -1;
  }
  const exact = roster.findIndex(it => it.kind === 'channel' && it.channelKey === sel.activeChannel);
  if (exact >= 0) return exact;
  if (sel.selectedTeamId) {
    return roster.findIndex(it => it.kind === 'team' && it.teamId === sel.selectedTeamId);
  }
  return -1;
}

// ── Sidebar UI prefs (LN-24) ────────────────────────────────────────────────

export interface SidebarUiPrefs {
  expandedTeams: string[];
  dmSectionExpanded: boolean;
}

export const SIDEBAR_UI_STORAGE_KEY = 'markus_team_sidebar_ui';

const DEFAULT_PREFS: SidebarUiPrefs = { expandedTeams: [], dmSectionExpanded: false };

/** Best-effort read: missing/corrupt/partial payloads fall back to defaults. */
export function loadSidebarUiPrefs(): SidebarUiPrefs {
  try {
    const raw = globalThis.localStorage?.getItem(SIDEBAR_UI_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<SidebarUiPrefs> | null;
    return {
      expandedTeams: Array.isArray(parsed?.expandedTeams)
        ? parsed.expandedTeams.filter((x): x is string => typeof x === 'string')
        : [],
      dmSectionExpanded: parsed?.dmSectionExpanded === true,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

/** Best-effort write: storage blocked/full never breaks the sidebar. */
export function saveSidebarUiPrefs(prefs: SidebarUiPrefs): void {
  try {
    globalThis.localStorage?.setItem(SIDEBAR_UI_STORAGE_KEY, JSON.stringify({
      expandedTeams: prefs.expandedTeams,
      dmSectionExpanded: prefs.dmSectionExpanded,
    }));
  } catch { /* best-effort */ }
}