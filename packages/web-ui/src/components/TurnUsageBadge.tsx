/**
 * TurnUsageBadge — compact per-turn token usage under an assistant bubble,
 * mirroring DSH's `用量 1.2M tok` pill. It is a display only; clicking the
 * existing cache badge still carries the detailed breakdown in its title.
 */
import React from 'react';
import i18n from '../i18n/index.ts';
import type { SessionCacheMetrics } from '../api.ts';
import { formatCompactTokens } from './SessionCacheBadge.tsx';

export function turnTotalTokens(m: SessionCacheMetrics): number {
  if (typeof m.totalTokens === 'number' && Number.isFinite(m.totalTokens)) return m.totalTokens;
  const prompt = typeof m.promptTokensTotal === 'number' && m.promptTokensTotal > 0
    ? m.promptTokensTotal
    : (m.inputTokens ?? 0);
  return prompt + (m.outputTokens ?? 0);
}

export function TurnUsageBadge({ metrics }: { metrics: SessionCacheMetrics | null | undefined }) {
  if (!metrics || metrics.llmCalls <= 0) return null;
  const total = turnTotalTokens(metrics);
  if (!(total > 0)) return null;
  const compact = formatCompactTokens(total);
  const prompt = metrics.promptTokensTotal > 0 ? metrics.promptTokensTotal : metrics.inputTokens;
  const title = i18n.t('sessionUsage.turnUsageTitle', {
    total,
    calls: metrics.llmCalls,
    input: prompt,
    output: metrics.outputTokens,
    cacheRead: metrics.cacheReadTokens,
    defaultValue: '本轮用量 {{total}} tokens · {{calls}} 次调用 · 输入 {{input}} · 输出 {{output}} · 缓存读 {{cacheRead}}',
  });
  return (
    <span
      data-turn-usage={total}
      title={title}
      className="inline-flex items-center gap-1 mr-1 text-[10px] leading-none tabular-nums text-fg-tertiary/80 select-none whitespace-nowrap"
    >
      <svg className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <ellipse cx="12" cy="5" rx="8" ry="3" />
        <path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5" />
        <path d="M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6" />
      </svg>
      <span>{i18n.t('sessionUsage.turnUsage', { total: compact, defaultValue: '用量 {{total}} tok' })}</span>
    </span>
  );
}
