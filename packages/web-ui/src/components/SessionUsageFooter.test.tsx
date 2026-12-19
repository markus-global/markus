import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, cleanup, waitFor } from '@testing-library/react';
import {
  SessionUsageFooter, formatCacheHitPercent, formatTokensPerSecond,
} from './SessionUsageFooter.tsx';
import { TurnUsageBadge, turnTotalTokens } from './TurnUsageBadge.tsx';
import type { SessionCacheMetrics } from '../api.ts';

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
    expect(formatTokensPerSecond(268.4)).toBe('268');
    expect(formatTokensPerSecond(5.55)).toBe('5.6');
    expect(formatTokensPerSecond(0)).toBeNull();
  });

  it('turn usage badge uses totalTokens when present and sums prompt+output otherwise', () => {
    expect(turnTotalTokens(metrics())).toBe(19_300);
    expect(turnTotalTokens(metrics({ totalTokens: undefined }))).toBe(19_300);
    const { container } = render(<TurnUsageBadge metrics={metrics()} />);
    const node = container.querySelector('[data-turn-usage]') as HTMLElement;
    expect(node.dataset['turnUsage']).toBe('19300');
    expect(node.textContent).toContain('19.3k');
  });
});
