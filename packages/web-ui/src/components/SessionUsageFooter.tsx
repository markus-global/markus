/**
 * SessionUsageFooter — the compact stats line under the composer, modelled on
 * DSH's composer dock:
 *   `17 轮 1448 步 · 268 tok/s`   `637M tok · 缓存命中 99.6%`   `(ring) 58%`
 *
 * Data comes from the existing per-session cache-metrics endpoint (extended
 * with turn/step/duration/total fields), so there is one aggregation source
 * for both this footer and the per-message usage badge. Every value is
 * provider-reported; absent readings stay absent rather than faking 0.
 */
import React, { useEffect, useState } from 'react';
import i18n from '../i18n/index.ts';
import { api, type SessionCacheMetrics } from '../api.ts';
import { formatCompactTokens } from './SessionCacheBadge.tsx';

/** DSH-style honest percentage: never round a partial miss up to 100%. */
export function formatCacheHitPercent(cacheReadTokens: number, promptTokensTotal: number): string | null {
  if (!Number.isFinite(promptTokensTotal) || promptTokensTotal <= 0) return null;
  if (!Number.isFinite(cacheReadTokens) || cacheReadTokens <= 0) return '0';
  const pct = Math.min(100, (cacheReadTokens / promptTokensTotal) * 100);
  if (pct >= 100) return '100';
  for (let decimals = 0; decimals <= 3; decimals++) {
    const text = decimals === 0 ? String(Math.round(pct)) : pct.toFixed(decimals);
    if (Number(text) < 100) return text;
  }
  return '99.999';
}

export function formatTokensPerSecond(tps: number | null | undefined): string | null {
  if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) return null;
  return tps >= 10 ? String(Math.round(tps)) : String(Math.round(tps * 10) / 10);
}

export interface SessionUsageFooterProps {
  sessionId: string | null | undefined;
  placeholderId?: string;
  /** Bump this when a turn/step settles so the footer refetches. */
  refreshKey?: string | number;
  /** Poll while a turn is in flight (the backend writes one llm_request per step). */
  busy?: boolean;
}

export function SessionUsageFooter({
  sessionId, placeholderId, refreshKey, busy,
}: SessionUsageFooterProps) {
  const [metrics, setMetrics] = useState<SessionCacheMetrics | null>(null);

  useEffect(() => {
    if (!sessionId || (placeholderId && sessionId === placeholderId)) {
      setMetrics(null);
      return;
    }
    let cancelled = false;
    const load = () => {
      api.sessions.cacheMetrics(sessionId)
        .then((m) => { if (!cancelled) setMetrics(m); })
        .catch(() => { if (!cancelled) setMetrics(null); });
    };
    load();
    const timer = busy ? setInterval(load, 2500) : null;
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [sessionId, placeholderId, refreshKey, busy]);

  if (!metrics || metrics.llmCalls <= 0) return null;
  const turns = metrics.turnCount ?? 0;
  const steps = metrics.stepCount ?? metrics.llmCalls;
  const tps = formatTokensPerSecond(metrics.tokensPerSec);
  const total = typeof metrics.totalTokens === 'number'
    ? metrics.totalTokens
    : (metrics.promptTokensTotal > 0 ? metrics.promptTokensTotal : metrics.inputTokens) + metrics.outputTokens;
  const cachePct = formatCacheHitPercent(metrics.cacheReadTokens, metrics.promptTokensTotal);
  const ctxPct = typeof metrics.contextUsedPct === 'number'
    ? Math.max(0, Math.min(100, Math.round(metrics.contextUsedPct)))
    : null;
  const ctxWindow = metrics.contextWindow ?? null;
  const ctxUsed = ctxWindow && ctxPct !== null ? Math.round((ctxWindow * ctxPct) / 100) : null;
  const radius = 5.5;
  const circumference = 2 * Math.PI * radius;

  return (
    <div
      data-session-usage-footer
      data-turn-count={turns}
      data-step-count={steps}
      data-tokens-per-sec={tps ?? ''}
      data-total-tokens={total}
      data-cache-hit={cachePct ?? ''}
      data-context-pct={ctxPct ?? ''}
      className="mt-1.5 flex max-w-3xl mx-auto flex-wrap items-center justify-center gap-x-3 gap-y-1 px-1 text-[11px] leading-5 tabular-nums text-fg-tertiary/80 select-none"
    >
      <span
        className="inline-flex items-center gap-1 whitespace-nowrap"
        title={i18n.t('sessionUsage.statsTitle', {
          turns, steps,
          defaultValue: '{{turns}} turns · {{steps}} LLM calls',
        })}
      >
        <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 12h4l2.5-7 5 14 2.5-7h4" />
        </svg>
        <span>{i18n.t('sessionUsage.turnsSteps', { turns, steps, defaultValue: '{{turns}} 轮 {{steps}} 步' })}</span>
        {tps && (
          <>
            <span className="opacity-40">·</span>
            <span title={i18n.t('sessionUsage.speedTitle', {
              defaultValue: 'Output tokens per second (total output tokens ÷ total LLM request duration)',
            })}>
              {i18n.t('sessionUsage.tokPerSec', { tps, defaultValue: '{{tps}} tok/s' })}
            </span>
          </>
        )}
      </span>

      {total > 0 && (
        <span
          className="inline-flex items-center gap-1 whitespace-nowrap"
          title={i18n.t('sessionUsage.usageTitle', {
            defaultValue: 'This session: total tokens (input + output)',
          })}
        >
          <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <ellipse cx="12" cy="5" rx="8" ry="3" />
            <path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5" />
            <path d="M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6" />
          </svg>
          <span>{i18n.t('sessionUsage.totalTok', { total: formatCompactTokens(total), defaultValue: '{{total}} tok' })}</span>
          {cachePct !== null && (
            <>
              <span className="opacity-40">·</span>
              <span>{i18n.t('sessionUsage.cacheHit', { pct: cachePct, defaultValue: '缓存命中 {{pct}}%' })}</span>
            </>
          )}
        </span>
      )}

      {ctxPct !== null && (
        <span
          className="inline-flex items-center gap-1 whitespace-nowrap"
          title={i18n.t('sessionUsage.contextTitle', {
            pct: ctxPct,
            used: formatCompactTokens(ctxUsed ?? 0),
            window: formatCompactTokens(ctxWindow ?? 0),
            defaultValue: 'Context used {{pct}}% · {{used}} / {{window}} tokens',
          })}
        >
          <svg className="w-4 h-4 shrink-0 -rotate-90" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r={radius} fill="none" stroke="currentColor" strokeWidth="2" opacity="0.2" />
            <circle
              cx="8" cy="8" r={radius} fill="none" stroke="currentColor" strokeWidth="2"
              strokeLinecap="round"
              strokeDasharray={`${(circumference * ctxPct) / 100} ${circumference}`}
              className="text-brand-500"
            />
          </svg>
          <span>{i18n.t('sessionUsage.context', { pct: ctxPct, defaultValue: '上下文 {{pct}}%' })}</span>
        </span>
      )}
    </div>
  );
}
