import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SessionUsageFooter, formatCacheHitPercent, formatTokensPerSecond, formatExactTokens,
} from './SessionUsageFooter.tsx';
import { formatCompactTokens } from './SessionCacheBadge.tsx';
import { TurnUsageBadge, turnTotalTokens } from './TurnUsageBadge.tsx';
import type { SessionCacheMetrics } from '../api.ts';
import i18n from '../i18n/index.ts';

const h = vi.hoisted(() => ({ cacheMetrics: vi.fn() }));
vi.mock('../api.ts', () => ({
  api: { sessions: { cacheMetrics: (...args: unknown[]) => h.cacheMetrics(...args) } },
}));

function stubRect(el: Element, rect: { left: number; width: number; top?: number; height?: number }) {
  const top = rect.top ?? 300;
  const height = rect.height ?? 20;
  (el as HTMLElement).getBoundingClientRect = () => ({
    left: rect.left, top, right: rect.left + rect.width, bottom: top + height,
    width: rect.width, height, x: rect.left, y: top, toJSON: () => ({}),
  }) as DOMRect;
}

function mountRightPanel(left: number): HTMLDivElement {
  const panel = document.createElement('div');
  panel.setAttribute('data-right-panel', '');
  stubRect(panel, { left, width: 600, top: 0, height: 900 });
  document.body.appendChild(panel);
  return panel;
}

function metrics(over: Partial<SessionCacheMetrics> = {}): SessionCacheMetrics {
  return {
    sessionId: 'cs_1',
    llmCalls: 12,
    inputTokens: 18_400,
    outputTokens: 900,
    cacheReadTokens: 12_300,
    cacheWriteTokens: 0,
    promptTokensTotal: 18_400,
    cacheHitRate: 0.6684,
    cacheHitSamples: 12,
    lastLlmAt: '2026-12-15T10:00:00.000Z',
    contextWindow: 1_000_000,
    contextUsedPct: 42,
    turnCount: 4,
    stepCount: 12,
    durationMs: 3000,
    tokensPerSec: 300,
    totalTokens: 19_300,
    toolMs: 400,
    contextUsedTokens: 420_000,
    ...over,
  };
}

describe('session usage footer', () => {
  afterEach(() => {
    cleanup();
    h.cacheMetrics.mockReset();
  });

  it('renders turn/step, tok/s, session total, cache hit and context %', async () => {
    h.cacheMetrics.mockResolvedValue(metrics());
    const { container } = render(<SessionUsageFooter sessionId="cs_1" />);
    await waitFor(() => expect(container.querySelector('[data-session-usage-footer]')).toBeTruthy());
    const node = container.querySelector('[data-session-usage-footer]') as HTMLElement;
    expect(node.dataset['turnCount']).toBe('4');
    expect(node.dataset['stepCount']).toBe('12');
    expect(node.dataset['tokensPerSec']).toBe('300');
    expect(node.dataset['totalTokens']).toBe('19300');
    expect(node.dataset['cacheHit']).toBe('67');
    expect(node.dataset['contextPct']).toBe('42');
    expect(node.textContent).toContain('19.3k');
    expect(node.textContent).toContain('67%');
    expect(node.textContent).toContain('42%');
  });

  it('hides when there is no provider-reported usage yet, and never requests a placeholder session', () => {
    h.cacheMetrics.mockResolvedValue(metrics({ llmCalls: 0, totalTokens: 0 }));
    const a = render(<SessionUsageFooter sessionId="__new__" placeholderId="__new__" />);
    expect(h.cacheMetrics).not.toHaveBeenCalled();
    expect(a.container.querySelector('[data-session-usage-footer]')).toBeNull();
    a.unmount();
    const b = render(<SessionUsageFooter sessionId="cs_empty" />);
    expect(b.container.querySelector('[data-session-usage-footer]')).toBeNull();
  });

  it('never rounds a partial cache miss up to 100%', () => {
    expect(formatCacheHitPercent(996, 1000)).toBe('99.6');
    expect(formatCacheHitPercent(9999, 10000)).not.toBe('100');
    expect(formatCacheHitPercent(1000, 1000)).toBe('100');
    expect(formatCacheHitPercent(0, 1000)).toBe('0');
    expect(formatCacheHitPercent(0, 0)).toBeNull();
    // Per-turn dialog asks for 1 decimal (DSH screenshot: 99.9%), but must
    // still escalate precision rather than rounding a miss up to 100.
    expect(formatCacheHitPercent(996, 1000, 1)).toBe('99.6');
    expect(formatCacheHitPercent(9994, 10000, 1)).toBe('99.9');
    expect(formatCacheHitPercent(9999, 10000, 1)).toBe('99.99');
    expect(formatTokensPerSecond(268.4)).toBe('268');
    expect(formatTokensPerSecond(5.55)).toBe('5.6');
    expect(formatTokensPerSecond(0)).toBeNull();
  });

  it('localizes number grouping/decimals for non-English locales', async () => {
    const prev = i18n.language;
    await i18n.changeLanguage('de');
    try {
      expect(formatExactTokens(240_059)).toBe('240.059');
      expect(formatCacheHitPercent(996, 1000)).toBe('99,6');
      expect(formatTokensPerSecond(5.55)).toBe('5,6');
      expect(formatCompactTokens(12_300)).toBe('12,3k');
    } finally {
      await i18n.changeLanguage(prev);
    }
  });

  it('turn usage badge uses totalTokens when present and sums prompt+output otherwise', () => {
    expect(turnTotalTokens(metrics())).toBe(19_300);
    expect(turnTotalTokens(metrics({ totalTokens: undefined }))).toBe(19_300);
    const { container } = render(<TurnUsageBadge metrics={metrics()} />);
    const node = container.querySelector('[data-turn-usage]') as HTMLElement;
    expect(node.dataset['turnUsage']).toBe('19300');
    expect(node.textContent).toContain('19.3k');
  });

  it('双模型长 routes 不挤垮浮窗比例：标签列固定宽、数值列可换行（2026-12-26 报障）', () => {
    // 报障截图：一次回复用了两个模型时，routes 文本很长，`auto` 数值列把标签列
    // 挤成逐字竖排。不变量：明细列表必须是「固定标签列 + 弹性数值列」，
    // 数值列带 break-words（长内容换行而不是撑宽）。
    const routes = ['omlx-local/qwen4-35b-a3b-uncensored', 'markus/deepseek/deepseek-v4.1-flash-1017'];
    const { container } = render(<TurnUsageBadge metrics={metrics({ routes })} />);
    const trigger = container.querySelector('[data-turn-usage]') as HTMLButtonElement;
    fireEvent.click(trigger);
    const dialog = document.querySelector('[data-turn-usage-dialog]') as HTMLElement;
    expect(dialog).toBeTruthy();
    const list = dialog.querySelector('[data-turn-usage-details]') as HTMLElement;
    expect(list.className).toContain('grid-cols-[7.5rem_minmax(0,1fr)]');
    // 数值列（dd）必须可换行 —— 长 routes 不得把浮窗撑出视口。
    const dds = Array.from(list.querySelectorAll('dd'));
    expect(dds.length).toBeGreaterThan(0);
    for (const dd of dds) expect(dd.className).toContain('break-words');
    // 标签列（dt）不再带可被挤扁的弹性类。
    const dts = Array.from(list.querySelectorAll('dt'));
    expect(dts.length).toBeGreaterThan(0);
    for (const dt of dts) expect(dt.className).not.toContain('minmax');
    // 内容本身仍在（长 routes 完整渲染，只是换行）。
    expect(dialog.textContent).toContain('qwen4-35b-a3b-uncensored');
    expect(dialog.textContent).toContain('deepseek-v4.1-flash-1017');
  });

  it('opens and closes the session statistics dialog from the activity block', async () => {
    h.cacheMetrics.mockResolvedValue(metrics({ durationMs: 13_700, toolMs: 400, tokensPerSec: 149 }));
    const { container } = render(<SessionUsageFooter sessionId="cs_1" />);
    await waitFor(() => expect(container.querySelector('[data-session-stat="activity"]')).toBeTruthy());
    const trigger = container.querySelector('[data-session-stat="activity"]') as HTMLButtonElement;
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
    fireEvent.click(trigger);
    const dialog = document.querySelector('[data-session-stat-dialog="activity"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.querySelector('[data-session-stats-details]')).toBeTruthy();
    expect(dialog.textContent).toContain('4 turns 12 steps');
    expect(dialog.textContent).toContain('13.7s');
    expect(dialog.textContent).toContain('0.4s');
    expect(dialog.textContent).toContain('149 tok/s');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.querySelector('[data-session-stat-dialog]')).toBeNull();
  });

  it('shows exact token buckets in the usage dialog', async () => {
    h.cacheMetrics.mockResolvedValue(metrics());
    const { container } = render(<SessionUsageFooter sessionId="cs_1" />);
    await waitFor(() => expect(container.querySelector('[data-session-stat="usage"]')).toBeTruthy());
    fireEvent.click(container.querySelector('[data-session-stat="usage"]')!);
    const dialog = document.querySelector('[data-session-stat-dialog="usage"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.querySelector('[data-session-stats-usage]')).toBeTruthy();
    const text = dialog.textContent ?? '';
    expect(text).toContain('19,300 tokens');
    expect(text).toContain('67%');
    expect(text).toContain('6,100');   // uncached input = 18,400 - 12,300
    expect(text).toContain('12,300');  // cache read
    expect(text).toContain('900');     // output
  });

  it('shows context pressure and usage figures in the context dialog, and closes on outside pointerdown', async () => {
    h.cacheMetrics.mockResolvedValue(metrics({ contextUsedTokens: 420_000 }));
    const { container } = render(<SessionUsageFooter sessionId="cs_1" />);
    await waitFor(() => expect(container.querySelector('[data-session-stat="context"]')).toBeTruthy());
    fireEvent.click(container.querySelector('[data-session-stat="context"]')!);
    const dialog = document.querySelector('[data-session-stat-dialog="context"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.querySelector('[data-context-details]')).toBeTruthy();
    const text = dialog.textContent ?? '';
    expect(text).toContain('42%');
    expect(text).toContain('420k');
    expect(text).toContain('1M');
    expect(text).toContain('580k');
    fireEvent.pointerDown(document.body);
    expect(document.querySelector('[data-session-stat-dialog]')).toBeNull();
  });

  it('switches dialogs between pills and closes on a second click', async () => {
    h.cacheMetrics.mockResolvedValue(metrics());
    const { container } = render(<SessionUsageFooter sessionId="cs_1" />);
    await waitFor(() => expect(container.querySelector('[data-session-stat="activity"]')).toBeTruthy());
    fireEvent.click(container.querySelector('[data-session-stat="activity"]')!);
    expect(document.querySelector('[data-session-stat-dialog="activity"]')).toBeTruthy();
    fireEvent.click(container.querySelector('[data-session-stat="usage"]')!);
    expect(document.querySelector('[data-session-stat-dialog="activity"]')).toBeNull();
    expect(document.querySelector('[data-session-stat-dialog="usage"]')).toBeTruthy();
    fireEvent.click(container.querySelector('[data-session-stat="usage"]')!);
    expect(document.querySelector('[data-session-stat-dialog]')).toBeNull();
  });

  it('输入框底部统计浮窗被夹在右栏左侧：不伸进原生浏览器，也不隐藏浏览器（零黑屏）', async () => {
    h.cacheMetrics.mockResolvedValue(metrics());
    const panel = mountRightPanel(600);
    try {
      const { container } = render(<SessionUsageFooter sessionId="cs_1" />);
      await waitFor(() => expect(container.querySelector('[data-session-stat="usage"]')).toBeTruthy());
      const trigger = container.querySelector('[data-session-stat="usage"]') as HTMLButtonElement;
      // 触发器贴着聊天区右缘（锚点中心 600 会伸进右栏）→ 浮窗必须左移收敛。
      stubRect(trigger, { left: 560, width: 80 });
      fireEvent.click(trigger);
      const dialog = document.querySelector('[data-session-stat-dialog="usage"]') as HTMLElement;
      expect(dialog).toBeTruthy();
      const left = parseFloat(dialog.style.left);
      const width = parseFloat(dialog.style.width);
      expect(left).toBeGreaterThanOrEqual(8);
      expect(left + width).toBeLessThanOrEqual(600 - 8 + 0.01);
    } finally {
      panel.remove();
    }
  });

  it('消息气泡底部用量浮窗同样夹在右栏左侧（不伸进原生浏览器 / 不黑屏）', () => {
    const panel = mountRightPanel(600);
    try {
      const { container } = render(<TurnUsageBadge metrics={metrics()} />);
      const trigger = container.querySelector('[data-turn-usage]') as HTMLButtonElement;
      stubRect(trigger, { left: 540, width: 80 });
      fireEvent.click(trigger);
      const dialog = document.querySelector('[data-turn-usage-dialog]') as HTMLElement;
      expect(dialog).toBeTruthy();
      const left = parseFloat(dialog.style.left);
      const width = parseFloat(dialog.style.width);
      expect(left).toBeGreaterThanOrEqual(8);
      expect(left + width).toBeLessThanOrEqual(600 - 8 + 0.01);
    } finally {
      panel.remove();
    }
  });

  it('浮窗不靠隐藏右栏原生浏览器来露头（黑屏回归守卫）', () => {
    const self = dirname(fileURLToPath(import.meta.url));
    const footer = readFileSync(join(self, 'SessionUsageFooter.tsx'), 'utf8');
    const badge = readFileSync(join(self, 'TurnUsageBadge.tsx'), 'utf8');
    expect(footer).not.toContain('useNativeBrowserOverlay');
    expect(badge).not.toContain('useNativeBrowserOverlay');
  });

  it('Team.tsx 只在 direct 会话挂 SessionUsageFooter（群聊/私聊不得把别的会话数字带进来）', () => {
    const self = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(join(self, '../pages/Team.tsx'), 'utf8');
    expect(src.split('<SessionUsageFooter').length - 1).toBe(1);
    const idx = src.indexOf('<SessionUsageFooter');
    const before = src.slice(Math.max(0, idx - 220), idx);
    expect(before).toMatch(/chatMode === 'direct' && \(\s*$/);
  });
});
