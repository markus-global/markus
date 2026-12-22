/**
 * Single source of truth for all page IDs, hash aliases, icons, and nav structure.
 * Every navigation-related constant lives here so renames only touch one file.
 */

// ── Canonical page IDs ──────────────────────────────────────────────────────

export const PAGE = {
  HOME: 'home',
  TEAM: 'team',
  WORK: 'work',
  STORE: 'store',
  BUILDER: 'builder',
  DELIVERABLES: 'deliverables',
  SETTINGS: 'settings',
  SEARCH: 'search',
  /** C9-E · 只读事实审计轨迹（owner/admin 深链，不在导航里出现） */
  AUDIT: 'audit',
} as const;

export type PageId = (typeof PAGE)[keyof typeof PAGE];

const ALL_PAGE_IDS = new Set<string>(Object.values(PAGE));

// ── Hash aliases (old/alternative names → canonical) ────────────────────────

const HASH_ALIASES: Record<string, PageId> = {
  dashboard: PAGE.HOME,
  chat: PAGE.TEAM,
  projects: PAGE.WORK,
  usage: PAGE.HOME,
  reports: PAGE.HOME,
  prompts: PAGE.BUILDER,
  templates: PAGE.STORE,
  agents: PAGE.STORE,
  skills: PAGE.STORE,
  teams: PAGE.STORE,
  knowledge: PAGE.DELIVERABLES,
  governance: PAGE.SETTINGS,
  // 通知页已删除（Owner 2026-11-02：一个数字在概览、一份历史在弹窗）。
  // 旧书签与桌端深链仍能用 —— 落到现在拥有这些事实的页面。必须在这里解析，
  // 否则 'notifications' 会走 ALL_PAGE_IDS 失败后兜底到 HOME 之外的分支。
  notifications: PAGE.HOME,
  // C9-E：`#/audit/facts` 的首页段就是 `audit`（第二段 `facts` 是页面内的 tab）。
  // 不在这里注册导航 —— 它是管理员的深链，不是一栏。
};

/**
 * URL slug shown in the address bar for each page. Decoupled from the internal
 * PageId so the hash matches the visible tab name (e.g. 资产/Assets → `#assets`)
 * without renaming the ids used throughout the code. The old ids still resolve
 * (see resolvePageId) so existing bookmarks / deep links keep working.
 */
const PAGE_HASH: Record<PageId, string> = {
  [PAGE.HOME]: 'overview',
  [PAGE.TEAM]: 'team',
  [PAGE.WORK]: 'tasks',
  [PAGE.STORE]: 'explore',
  [PAGE.BUILDER]: 'assets',
  [PAGE.DELIVERABLES]: 'output',
  [PAGE.SETTINGS]: 'settings',
  [PAGE.SEARCH]: 'search',
  [PAGE.AUDIT]: 'audit',
};

const HASH_TO_PAGE: Record<string, PageId> = Object.fromEntries(
  Object.entries(PAGE_HASH).map(([id, slug]) => [slug, id as PageId]),
) as Record<string, PageId>;

/** The address-bar slug for a page (matches the visible tab name). */
export function pageToHash(page: PageId): string {
  return PAGE_HASH[page] ?? page;
}

/** Resolve any hash segment (slug, canonical id, or legacy alias) to a PageId. */
export function resolvePageId(raw: string): PageId {
  if (HASH_TO_PAGE[raw]) return HASH_TO_PAGE[raw];
  if (ALL_PAGE_IDS.has(raw)) return raw as PageId;
  return HASH_ALIASES[raw] ?? PAGE.HOME;
}

/** True when a hash segment is a known slug, canonical id, or legacy alias. */
export function isKnownHashSegment(raw: string): boolean {
  return !!HASH_TO_PAGE[raw] || ALL_PAGE_IDS.has(raw) || !!HASH_ALIASES[raw];
}

/**
 * Unknown segments already signalled — ONE console.warn per broken deep link,
 * not one per read (getPageFromHash runs on every hashchange / page switch).
 * LN-6: a mistyped bookmark used to be indistinguishable from the plain home
 * page; now it leaves a signal.
 */
const _warnedUnknownSegments = new Set<string>();

/** Read the current page from window.location.hash. */
export function getPageFromHash(): PageId {
  // LN-6 + W6: tolerate a leading slash ('#/team/d/x'). The old
  // `slice(1).split('/')[0]` turned '#/team' into '' and silently resolved to
  // HOME — a deep link that looks right in the address bar yet lands on the
  // wrong page with no signal at all.
  const raw = window.location.hash.replace(/^#/, '').replace(/^\//, '').split('/')[0] ?? '';
  const page = resolvePageId(raw);
  if (raw !== '' && !isKnownHashSegment(raw) && !_warnedUnknownSegments.has(raw)) {
    _warnedUnknownSegments.add(raw);
    console.warn(`[routes] unknown hash segment "${raw}" — falling back to "${page}"`);
  }
  return page;
}

/** Build a hash path like `#tasks/projectId`, using the address-bar slug. */
export function hashPath(page: PageId, sub?: string): string {
  const slug = pageToHash(page);
  return sub ? `#${slug}/${sub}` : `#${slug}`;
}

// ── Team sub-route parsing (W6 · LN-10/LN-27) ─────────────────────────────

/**
 * The Team page is a three-layer machine:
 *   L1 roster      `#team`
 *   L2 team detail `#team/t/<teamId>`
 *   L3 chat        `#team/d/<convKey>`   ← W6: the conversation is IN the URL
 *
 * This is the ONE parser for its hash. Team.tsx used to inline `startsWith` /
 * regex matches, and the L3 chat layer carried no conversation id at all —
 * the selected conversation lived only in React state + `markus_nav_*`
 * localStorage (URL dual source of truth, LN-10/LN-27).
 *
 * Parsing rules (all guarded in routes.test.ts):
 *  - a leading slash is tolerated (`#/team/d/x` === `#team/d/x`);
 *  - the legacy `#chat` alias resolves like `#team` (see HASH_ALIASES);
 *  - the convKey segment is percent-encoded (`ch:#general` → `ch:%23general`);
 *  - unknown sub-segments fall back to the roster (self-heal, never blank).
 */
export type TeamHashLayer = 'roster' | 'team' | 'chat';

export interface TeamHashRoute {
  /** True when the first hash segment addresses the Team page. */
  pageIsTeam: boolean;
  layer: TeamHashLayer;
  /** L2 only. */
  teamId?: string;
  /** L3 only — decoded; undefined for a legacy bare `#team/d`. */
  convKey?: string;
}

export function parseTeamHash(hash: string): TeamHashRoute {
  const raw = hash.replace(/^#/, '').replace(/^\//, '');
  const segs = raw.split('/');
  const first = segs[0] ?? '';
  const isTeam = first === pageToHash(PAGE.TEAM) || first === 'chat'; // 'chat' = legacy alias
  if (!isTeam) return { pageIsTeam: false, layer: 'roster' };
  if (segs[1] === 't' && segs[2]) {
    return { pageIsTeam: true, layer: 'team', teamId: decodeURIComponent(segs[2]) };
  }
  if (segs[1] === 'd') {
    return { pageIsTeam: true, layer: 'chat', convKey: segs[2] ? decodeURIComponent(segs[2]) : undefined };
  }
  return { pageIsTeam: true, layer: 'roster' };
}

/** L3 chat hash for a conversation — `#team/d/<encodeURIComponent(convKey)>`.
 *  ':' stays literal (readable address bar); decodeURIComponent on the parse
 *  side accepts both forms. */
function encodeHashSegment(value: string): string {
  return encodeURIComponent(value).replace(/%3A/g, ':');
}

export function buildTeamChatHash(convKey: string): string {
  return `#${pageToHash(PAGE.TEAM)}/d/${encodeHashSegment(convKey)}`;
}

/** L2 team-detail hash — `#team/t/<encodeHashSegment(teamId)>`. */
export function buildTeamDetailHash(teamId: string): string {
  return `#${pageToHash(PAGE.TEAM)}/t/${encodeHashSegment(teamId)}`;
}

// ── Work page sub-route parsing (UX review 2026-12-21 · P0-2) ──────────────
//
// The Tasks page used to keep the open task/requirement only in React state:
// the hash stayed `#tasks`, so refresh lost the selection, links could not be
// shared, and Back left the page. Team chat already puts its selection in the
// URL (`#team/d/<convKey>`) — this makes the Tasks page speak the same dialect.
//
// Parsing rules (mirrors parseTeamHash):
//  - `#tasks/t/<taskId>` opens a task detail; `#tasks/r/<reqId>` a requirement;
//  - `#tasks/<projectId>` (bare segment) keeps the legacy project meaning;
//  - a leading slash is tolerated; unknown sub-segments fall back to the page.
//
// Build rules: the project scope is ALWAYS the bare segment (existing
// bookmarks / deep links keep working); the open item is appended as a
// `t/`|`r/` sub-segment. `replaceState` is used when opening an item so a
// click does not pile up history entries; Back/forward still walks them.

export type WorkHashLayer = 'board' | 'project' | 'item';

export interface WorkHashRoute {
  /** True when the first hash segment addresses the Work (Tasks) page. */
  pageIsWork: boolean;
  /** Project scope when the page is Work (undefined = All projects). */
  projectId?: string;
  layer: WorkHashLayer;
  /** `item` layer only. */
  itemKind?: 'task' | 'requirement';
  itemId?: string;
}

export function parseWorkHash(hash: string): WorkHashRoute {
  const raw = hash.replace(/^#/, '').replace(/^\//, '');
  const segs = raw.split('/');
  const first = segs[0] ?? '';
  const isWork = first === pageToHash(PAGE.WORK) || first === PAGE.WORK || first === 'projects'; // 'projects' = legacy alias
  if (!isWork) return { pageIsWork: false, layer: 'board' };
  const second = segs[1];
  if (!second) return { pageIsWork: true, layer: 'board' };
  if ((second === 't' || second === 'r') && segs[2]) {
    return {
      pageIsWork: true,
      projectId: segs[3] ? decodeURIComponent(segs[3]) : undefined,
      layer: 'item',
      itemKind: second === 't' ? 'task' : 'requirement',
      itemId: decodeURIComponent(segs[2]),
    };
  }
  return { pageIsWork: true, projectId: decodeURIComponent(second), layer: 'project' };
}

/** Task-detail hash — `#tasks/t/<taskId>/<projectId?>`. */
export function buildWorkTaskHash(taskId: string, projectId?: string): string {
  const slug = pageToHash(PAGE.WORK);
  return `#${slug}/t/${encodeHashSegment(taskId)}${projectId ? `/${encodeHashSegment(projectId)}` : ''}`;
}

/** Requirement-detail hash — `#tasks/r/<reqId>/<projectId?>`. */
export function buildWorkReqHash(reqId: string, projectId?: string): string {
  const slug = pageToHash(PAGE.WORK);
  return `#${slug}/r/${encodeHashSegment(reqId)}${projectId ? `/${encodeHashSegment(projectId)}` : ''}`;
}

// ── Mobile page consolidation ───────────────────────────────────────────────

export const MOBILE_REDIRECTS: Partial<Record<PageId, PageId>> = {
  // On mobile the Store is folded into the Assets page (MobileBuilderTabs), which
  // hosts the builder plus the Discover/Agents/Teams/Skills/Installed tabs.
  [PAGE.STORE]: PAGE.BUILDER,
};

// ── SVG icon paths (shared by Sidebar + BottomNav) ──────────────────────────

export const PAGE_ICONS: Record<string, string> = {
  // 概览 Overview → dashboard grid
  [PAGE.HOME]:         'M4 3h5a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z M15 3h5a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z M15 12h5a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1z M4 16h5a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z',
  // 任务 Tasks → clipboard checklist
  [PAGE.WORK]:         'M9 2h6a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2 M12 11h4 M12 16h4 M8 11h.01 M8 16h.01',
  // 团队 Team → two conversation bubbles (agents talking to each other)
  [PAGE.TEAM]:         'M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1',
  // 产出 Output → delivered package (box)
  [PAGE.DELIVERABLES]: 'm7.5 4.27 9 5.15 M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8Z M3.3 7 12 12l8.7-5 M12 22V12',
  // 资产 Assets → stacked layers (collection of agents/teams/skills)
  [PAGE.BUILDER]:      'm12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12 M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17',
  // 探索 Explore → compass (discover the marketplace)
  [PAGE.STORE]:        'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z M16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88Z',
  [PAGE.SETTINGS]:      'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
};

// ── Desktop sidebar structure ───────────────────────────────────────────────

export const SIDEBAR_SECTIONS = [
  { key: 'workspace', label: 'WORKSPACE' },
  { key: 'build',     label: 'BUILD' },
  { key: 'system',    label: 'SYSTEM' },
] as const;

export const SIDEBAR_NAV: Array<{ id: PageId; label: string; section: string }> = [
  { id: PAGE.HOME,         label: 'Overview',     section: 'workspace' },
  { id: PAGE.TEAM,         label: 'Team',         section: 'workspace' },
  { id: PAGE.WORK,         label: 'Tasks',        section: 'workspace' },
  { id: PAGE.DELIVERABLES, label: 'Output',       section: 'workspace' },
  { id: PAGE.BUILDER,      label: 'Builder',      section: 'build' },
  { id: PAGE.STORE,        label: 'Store',        section: 'build' },
  { id: PAGE.SETTINGS,     label: 'Settings',     section: 'system' },
];

/**
 * Page titles for `document.title` (UX review 2026-12-21 · P2-10).
 *
 * The document title used to be frozen at the app default, so every open tab
 * read the same and browser history entries were indistinguishable.
 * Consumers: `App.useEffect` composes `<title> · <page>` from this table.
 * The values are the SAME strings the sidebar shows (`nav:<pageId>`), so the
 * title cannot drift from the visible navigation vocabulary.
 */
export const PAGE_TITLES: Readonly<Record<PageId, string>> = {
  [PAGE.HOME]: 'home',
  [PAGE.TEAM]: 'team',
  [PAGE.WORK]: 'work',
  [PAGE.STORE]: 'store',
  [PAGE.BUILDER]: 'builder',
  [PAGE.DELIVERABLES]: 'deliverables',
  [PAGE.SETTINGS]: 'settings',
  [PAGE.SEARCH]: 'search',
  [PAGE.AUDIT]: 'audit',
};

/** Pages that expose an L1 pane for H/L keyboard navigation with the app rail. */
export const PAGES_WITH_L1: ReadonlySet<PageId> = new Set([
  PAGE.TEAM,
  PAGE.WORK,
  PAGE.DELIVERABLES,
  PAGE.STORE,
  PAGE.SETTINGS,
]);

/**
 * Sidebar entries that participate in L0 j/k focus — the rail itself, in rail order.
 */
export const L0_NAV_PAGES: PageId[] = SIDEBAR_NAV.map(i => i.id);

// ── Mobile bottom nav structure ─────────────────────────────────────────────

export type MobileTabId = PageId;

export const MOBILE_TABS: Array<{ id: MobileTabId; label: string; group: PageId[] }> = [
  { id: PAGE.HOME,          label: 'Overview',      group: [PAGE.HOME] },
  { id: PAGE.TEAM,          label: 'Team',          group: [PAGE.TEAM] },
  { id: PAGE.WORK,          label: 'Tasks',         group: [PAGE.WORK] },
  { id: PAGE.DELIVERABLES,  label: 'Output',        group: [PAGE.DELIVERABLES] },
];
