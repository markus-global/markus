import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, cleanup, waitFor, fireEvent } from '@testing-library/react';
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
});
