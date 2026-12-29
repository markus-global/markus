/**
 * 概览「智能体排名」的渲染守卫（Owner 2026-12-29）：
 *   · 默认排序 = 近 7 天任务 ↓ —— 干活的排第一，不是烧钱王（旧默认按累计 Tokens）
 *   · 表头写口径（tasks7d / tokensToday / tokensTotal），跨窗口的「效率」列不再存在
 *   · 可搜索 + 按团队筛选；筛选不改变名次；show-all 跟随筛选后的数量
 *   · 排序写 localStorage；表头有 aria-sort
 *   · 移动端卡片行（data-usage-card）与桌面表格行（data-usage-row）同源同序
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ContributorRankings, type Contributor } from './OverviewUsage.tsx';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  const t = (key: string) => key;
  return { ...actual, useTranslation: () => ({ t }) };
});

// 该 vitest 环境的全局 localStorage 只是占位对象（没有 getItem/setItem）→ 自己装一个。
const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => { store.clear(); },
});

const mk = (id: string, over: Partial<Contributor> = {}): Contributor => ({
  id,
  name: `name-${id}`,
  type: 'agent',
  role: 'role',
  teamName: 'Team A',
  status: 'idle',
  tasksCompleted: 0,
  tasksFailed: 0,
  cuUsed: 0,
  cuUsedToday: 0,
  totalTokens: 0,
  tokensToday: 0,
  requestCount: 0,
  toolCalls: 0,
  healthScore: 0,
  provider: 'markus',
  ...over,
});

const contributors: Contributor[] = [
  mk('rich', { name: '烧钱的', totalTokens: 18_000_000_000, tokensToday: 90_000_000 }),
  mk('worker', { name: '干活的', tasksCompleted: 180, totalTokens: 990_000_000, tokensToday: 193_000_000, teamName: 'Team B' }),
  mk('worker2', { name: '干活的B', tasksCompleted: 9, totalTokens: 560_000_000, tokensToday: 1_600_000, teamName: 'Team C' }),
  ...Array.from({ length: 9 }, (_, i) => mk(`z${i}`, { name: `filler-${i}`, tokensToday: 10 })),
];

function openCard() {
  const utils = render(<ContributorRankings contributors={contributors} />);
  fireEvent.click(utils.container.querySelector('button[aria-expanded]')!);
  return utils;
}

beforeEach(() => {
  cleanup();
  store.clear();
});

describe('ContributorRankings', () => {
  it('defaults to 7-day tasks first: the worker outranks the big token spender', () => {
    const { container } = openCard();
    const rows = [...container.querySelectorAll('[data-usage-row]')].map(r => r.getAttribute('data-usage-row'));
    expect(rows[0]).toBe('worker');
    expect(rows[1]).toBe('worker2');
    expect(rows.indexOf('rich')).toBeGreaterThan(1);
  });

  it('shows the documented windows and no longer has the cross-window efficiency column', () => {
    const { container } = openCard();
    expect(container.textContent).toContain('usage.agents.tasks7d');
    expect(container.textContent).toContain('usage.agents.tokensToday');
    expect(container.textContent).toContain('usage.agents.tokensTotal');
    expect(container.textContent).not.toContain('usage.agents.efficiency');
    // 筛选控件在位
    expect(screen.getByPlaceholderText('usage.agents.searchPlaceholder')).toBeTruthy();
  });

  it('search + team filter narrow the list while keeping the global rank', () => {
    const { container } = openCard();
    const input = screen.getByPlaceholderText('usage.agents.searchPlaceholder');
    fireEvent.change(input, { target: { value: '干活的B' } });
    expect([...container.querySelectorAll('[data-usage-row]')].map(r => r.getAttribute('data-usage-row'))).toEqual(['worker2']);
    // 名次仍是全量里的第 2 名
    expect(container.querySelector('[data-usage-row="worker2"] td')!.textContent).toBe('2');

    fireEvent.change(input, { target: { value: '' } });
    const select = container.querySelector('select')!;
    fireEvent.change(select, { target: { value: 'Team B' } });
    expect([...container.querySelectorAll('[data-usage-row]')].map(r => r.getAttribute('data-usage-row'))).toEqual(['worker']);

    fireEvent.change(select, { target: { value: '' } });
    fireEvent.change(input, { target: { value: '不存在的' } });
    expect(container.textContent).toContain('usage.agents.noMatch');
  });

  it('collapses at 10 rows and the show-all button follows the filtered count', () => {
    const { container } = openCard();
    expect(container.querySelectorAll('[data-usage-row]').length).toBe(10);
    expect(container.textContent).toContain('usage.agents.showAll');
    fireEvent.click(screen.getByText('usage.agents.showAll'));
    expect(container.querySelectorAll('[data-usage-row]').length).toBe(12);
  });

  it('sorting writes localStorage and sets aria-sort', () => {
    const { container } = openCard();
    const tasksTh = container.querySelector('[data-usage-sort="tasksCompleted"]')!;
    expect(tasksTh.getAttribute('aria-sort')).toBe('descending');
    fireEvent.click(container.querySelector('[data-usage-sort="tokensToday"]')!);
    expect(container.querySelector('[data-usage-sort="tokensToday"]')!.getAttribute('aria-sort')).toBe('descending');
    expect(JSON.parse(localStorage.getItem('markus_usage_sort_v1')!)).toEqual({ col: 'tokensToday', desc: true });
    // 按今日 tokens：干活的(193M) 仍然在烧钱的(90M) 之前，但第 1 名换成 worker
    const rows = [...container.querySelectorAll('[data-usage-row]')].map(r => r.getAttribute('data-usage-row'));
    expect(rows[0]).toBe('worker');
    expect(rows[1]).toBe('rich');
  });

  it('renders the mobile card list with the same order as the table', () => {
    const { container } = openCard();
    const cards = [...container.querySelectorAll('[data-usage-card]')].map(c => c.getAttribute('data-usage-card'));
    const rows = [...container.querySelectorAll('[data-usage-row]')].map(c => c.getAttribute('data-usage-row'));
    expect(cards).toEqual(rows);
    expect(cards[0]).toBe('worker');
    // 卡片里同时给出三项口径
    const card = container.querySelector('[data-usage-card="worker"]')!;
    expect(card.textContent).toContain('usage.agents.tasks7d');
    expect(card.textContent).toContain('usage.agents.tokensToday');
    expect(card.textContent).toContain('usage.agents.tokensTotal');
    expect(card.textContent).toContain('180');
  });

  it('team sits under the agent name; there is no separate team column', () => {
    const { container } = openCard();
    const heads = [...container.querySelectorAll('thead th')].map(th => th.textContent.replace(/\s+/g, ' ').trim());
    expect(heads.some(h => h.includes('usage.agents.team'))).toBe(false);
    const row = container.querySelector('[data-usage-row="worker"]')!;
    // 第 2 列（智能体）里名字下面就是团队
    expect(row.querySelectorAll('td')[1]!.textContent).toContain('Team B');
    expect(row.querySelectorAll('td')[1]!.textContent).toContain('干活的');
    // 移动端卡片同一行也是团队
    expect(container.querySelector('[data-usage-card="worker"]')!.textContent).toContain('Team B');
  });

  it('mixed providers badge is short with the full explanation in title', () => {
    const { container } = render(
      <ContributorRankings contributors={[mk('a', { provider: 'deepseek' }), mk('b', { provider: 'markus' })]} />,
    );
    const badge = screen.getByText('usage.agents.mixedProvidersShort');
    expect(badge.getAttribute('title')).toBe('usage.agents.mixedProviders');
    expect(container.textContent).toContain('usage.agents.mixedProvidersShort');
  });
});
