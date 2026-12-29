import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  DEFAULT_USAGE_SORT,
  compareUsage,
  filterUsageContributors,
  rankUsageContributors,
  readUsageSort,
  usageSummary,
  writeUsageSort,
  type UsageSortable,
} from './usageRanking.ts';

// 该 vitest 环境的全局 localStorage 只是占位对象（没有 getItem/setItem）→ 自己装一个。
const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => { store.clear(); },
});

const c = (name: string, over: Partial<UsageSortable> = {}): UsageSortable => ({
  name,
  teamName: 'Team A',
  tasksCompleted: 0,
  tokensToday: 0,
  totalTokens: 0,
  requestCount: 0,
  ...over,
});

beforeEach(() => {
  store.clear();
});

describe('usageRanking', () => {
  it('default sort is tasks7d desc → tokensToday desc → totalTokens desc → name', () => {
    const list = [
      c('烧钱王', { totalTokens: 18_000, tokensToday: 900 }),
      c('干活的', { tasksCompleted: 180, totalTokens: 990, tokensToday: 300 }),
      c('干活的B', { tasksCompleted: 9, totalTokens: 560, tokensToday: 10 }),
      c('并列1', { tasksCompleted: 5, tokensToday: 100, totalTokens: 500 }),
      c('并列2', { tasksCompleted: 5, tokensToday: 200, totalTokens: 100 }),
    ];
    const ranked = rankUsageContributors(list, DEFAULT_USAGE_SORT);
    expect(ranked.map(r => r.contributor.name)).toEqual(['干活的', '干活的B', '并列2', '并列1', '烧钱王']);
    expect(ranked.map(r => r.rank)).toEqual([1, 2, 3, 4, 5]);
  });

  it('tie-break falls back to totalTokens then name (stable order)', () => {
    const a = c('A', { tasksCompleted: 3, tokensToday: 10, totalTokens: 100 });
    const b = c('B', { tasksCompleted: 3, tokensToday: 10, totalTokens: 200 });
    expect(compareUsage(a, b, DEFAULT_USAGE_SORT)).toBeGreaterThan(0); // B before A
    const a2 = c('A', { tasksCompleted: 3, tokensToday: 10, totalTokens: 100 });
    const b2 = c('B', { tasksCompleted: 3, tokensToday: 10, totalTokens: 100 });
    expect(compareUsage(a2, b2, DEFAULT_USAGE_SORT)).toBeLessThan(0); // A before B
  });

  it('sorting by other columns still obeys the same tie-break chain', () => {
    const list = [
      c('x', { tasksCompleted: 1, tokensToday: 50, totalTokens: 10 }),
      c('y', { tasksCompleted: 9, tokensToday: 50, totalTokens: 900 }),
      c('z', { tasksCompleted: 0, tokensToday: 50, totalTokens: 500 }),
    ];
    const ranked = rankUsageContributors(list, { col: 'tokensToday', desc: true });
    expect(ranked.map(r => r.contributor.name)).toEqual(['y', 'z', 'x']);
  });

  it('filtering keeps the global rank (filter does not renumber)', () => {
    const ranked = rankUsageContributors(
      [
        c('top', { tasksCompleted: 100, teamName: 'T1' }),
        c('second', { tasksCompleted: 10, teamName: 'T2' }),
        c('third', { tasksCompleted: 5, teamName: 'T1' }),
      ],
      DEFAULT_USAGE_SORT,
    );
    const t1 = filterUsageContributors(ranked, { team: 'T1' });
    expect(t1.map(r => [r.contributor.name, r.rank])).toEqual([['top', 1], ['third', 3]]);
    const q = filterUsageContributors(ranked, { query: 'SEC' });
    expect(q.map(r => [r.contributor.name, r.rank])).toEqual([['second', 2]]);
    expect(filterUsageContributors(ranked, { query: 'T1' })).toHaveLength(2);
    expect(filterUsageContributors(ranked, { query: 'nope' })).toHaveLength(0);
  });

  it('summary sums the 7d tasks and both token windows', () => {
    expect(usageSummary([
      c('a', { tasksCompleted: 180, tokensToday: 193_300_000, totalTokens: 990_000_000 }),
      c('b', { tasksCompleted: 9, tokensToday: 1_600_000, totalTokens: 560_000_000 }),
    ])).toEqual({ agents: 2, tasks7d: 189, tokensToday: 194_900_000, tokensTotal: 1_550_000_000 });
  });

  it('persists the chosen sort and falls back on garbage', () => {
    expect(readUsageSort()).toEqual(DEFAULT_USAGE_SORT);
    writeUsageSort({ col: 'tokensToday', desc: false });
    expect(readUsageSort()).toEqual({ col: 'tokensToday', desc: false });
    localStorage.setItem('markus_usage_sort_v1', '{"col":"efficiency","desc":true}');
    expect(readUsageSort()).toEqual(DEFAULT_USAGE_SORT);
    localStorage.setItem('markus_usage_sort_v1', 'not json');
    expect(readUsageSort()).toEqual(DEFAULT_USAGE_SORT);
  });
});
