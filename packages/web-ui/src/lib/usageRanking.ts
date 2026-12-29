/**
 * 概览「用量与排名」的排序 / 筛选 / 汇总 —— 纯函数，单测直接钉口径。
 *
 * 口径（Owner 2026-12-29）：
 *   · 「任务」= ops 的 7 天窗口（`getMetrics('7d')`），「Tokens」= 累计计数器；
 *     两者时间窗口不同，**不能相除**（旧「效率」列就是这么来的，已删）。
 *   · 默认排序 = 近 7 天任务 ↓ → 今日 Tokens ↓ → 累计 Tokens ↓ → 名字
 *     （按累计 Tokens 排 = 烧钱排行，会把 7 天干 180 个任务的智能体藏到 10 名外）。
 */

export type UsageSortCol = 'tasksCompleted' | 'tokensToday' | 'totalTokens' | 'requestCount';

export interface UsageSortState {
  col: UsageSortCol;
  desc: boolean;
}

export interface UsageSortable {
  name: string;
  teamName?: string;
  tasksCompleted: number;
  tokensToday: number;
  totalTokens: number;
  requestCount: number;
}

export const USAGE_SORT_COLS: readonly UsageSortCol[] = ['tasksCompleted', 'tokensToday', 'totalTokens', 'requestCount'];

export const DEFAULT_USAGE_SORT: UsageSortState = { col: 'tasksCompleted', desc: true };

/** 并列时的固定次序：今日 Tokens ↓ → 累计 Tokens ↓ → 名字 —— 保证同一批数据不重排。 */
function tieBreak(a: UsageSortable, b: UsageSortable): number {
  if (b.tokensToday !== a.tokensToday) return b.tokensToday - a.tokensToday;
  if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
  return a.name.localeCompare(b.name);
}

export function compareUsage(a: UsageSortable, b: UsageSortable, sort: UsageSortState): number {
  const av = a[sort.col];
  const bv = b[sort.col];
  const primary = sort.desc ? bv - av : av - bv;
  return primary !== 0 ? primary : tieBreak(a, b);
}

export interface RankedContributor<T> {
  contributor: T;
  /** 在**全量**排序里的名次（筛选不改变名次）。 */
  rank: number;
}

export function rankUsageContributors<T extends UsageSortable>(list: readonly T[], sort: UsageSortState): Array<RankedContributor<T>> {
  return [...list].sort((a, b) => compareUsage(a, b, sort)).map((contributor, i) => ({ contributor, rank: i + 1 }));
}

export function filterUsageContributors<T extends UsageSortable>(
  ranked: readonly RankedContributor<T>[],
  opts: { team?: string; query?: string },
): Array<RankedContributor<T>> {
  const q = (opts.query ?? '').trim().toLowerCase();
  return ranked.filter(r => {
    if (opts.team && (r.contributor.teamName ?? '') !== opts.team) return false;
    if (q) {
      const hay = `${r.contributor.name} ${r.contributor.teamName ?? ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export interface UsageSummary {
  agents: number;
  tasks7d: number;
  tokensToday: number;
  tokensTotal: number;
}

export function usageSummary(list: readonly UsageSortable[]): UsageSummary {
  let tasks7d = 0;
  let tokensToday = 0;
  let tokensTotal = 0;
  for (const c of list) {
    tasks7d += c.tasksCompleted;
    tokensToday += c.tokensToday;
    tokensTotal += c.totalTokens;
  }
  return { agents: list.length, tasks7d, tokensToday, tokensTotal };
}

/** 排序记忆：切走页面再回来保持上次选择（个人视图，存本地）。 */
const SORT_KEY = 'markus_usage_sort_v1';

export function readUsageSort(): UsageSortState {
  try {
    const raw = localStorage.getItem(SORT_KEY);
    if (!raw) return DEFAULT_USAGE_SORT;
    const v = JSON.parse(raw) as { col?: string; desc?: boolean };
    const col = USAGE_SORT_COLS.find(c => c === v.col);
    if (!col) return DEFAULT_USAGE_SORT;
    return { col, desc: v.desc !== false };
  } catch {
    return DEFAULT_USAGE_SORT;
  }
}

export function writeUsageSort(sort: UsageSortState): void {
  try {
    localStorage.setItem(SORT_KEY, JSON.stringify(sort));
  } catch {
    /* 隐私模式：退化为不记忆 */
  }
}
