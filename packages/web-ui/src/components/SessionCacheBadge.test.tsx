/**
 * SessionCacheBadge —— 会话级前缀缓存命中率的呈现取证。
 *
 * 断言用 `data-*` 结构事实（`data-session-cache` / `data-cache-hit-rate`）+ 一处
 * 文案形状（「cache 67% · 12.3k/18.4k」是需求里点名的读法）。
 * 最要紧的一条：`cacheHitRate: null` 必须渲染成「未知」，不能是 0%。
 */
import { describe, it, expect } from 'vitest';
import React from 'react';
import { render } from '@testing-library/react';
import { SessionCacheBadge, formatCompactTokens } from './SessionCacheBadge.tsx';
import type { SessionCacheMetrics } from '../api.ts';

function metrics(over: Partial<SessionCacheMetrics> = {}): SessionCacheMetrics {
  return {
    sessionId: 'cs_test',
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
    ...over,
  };
}

describe('SessionCacheBadge', () => {
  it('把会话命中率渲染成带标签的「Cache hit 67% · input 18.4k tokens · output 900 tokens」', () => {
    const { container } = render(<SessionCacheBadge metrics={metrics()} />);
    const node = container.querySelector('[data-session-cache]') as HTMLElement;
    expect(node).toBeTruthy();
    expect(node.dataset['sessionCache']).toBe('measured');
    expect(node.dataset['cacheHitRate']).toBe('0.6684');
    expect(node.textContent).toBe('Cache hit 67% · input 18.4k tokens · output 900 tokens · context 42%');
  });

  it('没有上下文读数（旧会话 / provider 未回报）时整段省略，不画「context ?%」', () => {
    const { container } = render(<SessionCacheBadge metrics={metrics({ contextUsedPct: null })} />);
    const node = container.querySelector('[data-session-cache]') as HTMLElement;
    expect(node.textContent).toBe('Cache hit 67% · input 18.4k tokens · output 900 tokens');
    expect(node.textContent).not.toContain('context');
    expect(node.textContent).not.toContain('?');
  });

  it('没有 provider 回报的样本时是「未知」，不是 0%', () => {
    const { container } = render(
      <SessionCacheBadge metrics={metrics({ cacheHitRate: null, cacheHitSamples: 0, cacheReadTokens: 0 })} />,
    );
    const node = container.querySelector('[data-session-cache]') as HTMLElement;
    expect(node.dataset['sessionCache']).toBe('unknown');
    expect(node.dataset['cacheHitRate']).toBe('');
    expect(node.textContent).toBe('Cache hit ?');
    expect(node.textContent).not.toContain('0%');
  });

  it('未加载到读数时不渲染任何东西', () => {
    const { container } = render(<SessionCacheBadge metrics={undefined} />);
    expect(container.querySelector('[data-session-cache]')).toBeNull();
  });

  it('token 紧凑格式：千 / 百万 / 个位', () => {
    expect(formatCompactTokens(12_300)).toBe('12.3k');
    expect(formatCompactTokens(18_400)).toBe('18.4k');
    expect(formatCompactTokens(1_240_000)).toBe('1.2M');
    expect(formatCompactTokens(640)).toBe('640');
    expect(formatCompactTokens(0)).toBe('0');
  });
});
