/**
 * SessionCacheBadge —— 一个会话的前缀缓存命中率读数（「cache 67% · 12.3k/18.4k」）。
 *
 * 数据来源是 `GET /api/sessions/:id/cache-metrics`（见 `api.ts#sessions.cacheMetrics`）。
 * 呈现规则里唯一需要坚持的一点：`cacheHitRate === null` 是「**没有测量**」，
 * 不是「0% 命中」——所以渲染成 `cache ?`，绝不画一个看起来正常的 0%。
 * 同理，`contextUsedPct === null`（旧会话 / provider 未回报）**整段省略**，
 * 不画一个没信息量的 `上下文 ?%`。
 */
import React from 'react';
import i18n from '../i18n/index.ts';
import type { SessionCacheMetrics } from '../api.ts';

/** 紧凑数字：12_300 → `12.3k`，1_200_000 → `1.2M`，< 1000 原样。 */
export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 1000) return String(Math.round(n));
  const oneDecimal = (value: number): string => {
    try {
      return new Intl.NumberFormat(i18n.language || 'en', { maximumFractionDigits: 1 }).format(value);
    } catch {
      return String(Math.round(value * 10) / 10);
    }
  };
  if (n < 1_000_000) return `${oneDecimal(n / 1000)}k`;
  return `${oneDecimal(n / 1_000_000)}M`;
}

export interface SessionCacheBadgeProps {
  metrics: SessionCacheMetrics | null | undefined;
}

export function SessionCacheBadge({ metrics }: SessionCacheBadgeProps) {
  if (!metrics) return null;
  const rate = metrics.cacheHitRate;
  const unknown = rate === null || rate === undefined;
  const pct = unknown ? null : Math.round(rate * 100);
  // 分母是 provider 感知的 prompt 侧总量（Anthropic 含 cache read/write，
  // OpenAI 兼容就是 prompt_tokens）—— badge 上显示的分子/分母与命中率同源。
  const denom = metrics.promptTokensTotal > 0 ? metrics.promptTokensTotal : metrics.inputTokens;
  const output = metrics.outputTokens ?? 0;
  const contextPct = metrics.contextUsedPct ?? null;

  return (
    <span
      data-session-cache={unknown ? 'unknown' : 'measured'}
      data-cache-hit-rate={unknown ? '' : String(rate)}
      data-cache-calls={String(metrics.llmCalls)}
      title={
        unknown
          ? i18n.t('sessionCache.unknown', '该会话还没有 provider 回报的 token 用量（未知，不是 0% 命中）')
          : i18n.t('sessionCache.measured', {
              pct,
              cacheRead: metrics.cacheReadTokens,
              denom,
              output,
              calls: metrics.llmCalls,
              defaultValue: '前缀缓存命中率 {{pct}}% · 缓存读 {{cacheRead}} / prompt 侧 {{denom}} tokens · 输出 {{output}} tokens · {{calls}} 次调用',
            })
      }
      className="inline text-[10px] leading-none tabular-nums text-fg-tertiary/70 select-none whitespace-nowrap"
    >
      {unknown
        ? i18n.t('sessionCache.badgeUnknown', '缓存命中 ?')
        : contextPct === null
          ? i18n.t('sessionCache.badgeNoContext', {
              pct,
              input: formatCompactTokens(denom),
              output: formatCompactTokens(output),
              defaultValue: '缓存命中 {{pct}}% · 输入 {{input}} tokens · 输出 {{output}} tokens',
            })
          : i18n.t('sessionCache.badge', {
              pct,
              input: formatCompactTokens(denom),
              output: formatCompactTokens(output),
              context: Math.round(contextPct),
              defaultValue: '缓存命中 {{pct}}% · 输入 {{input}} tokens · 输出 {{output}} tokens · 上下文 {{context}}%',
            })}
    </span>
  );
}
