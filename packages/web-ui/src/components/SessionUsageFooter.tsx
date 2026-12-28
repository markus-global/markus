/**
 * SessionUsageFooter — the compact stats line under the composer, modelled on
 * DSH's composer dock:
 *   `17 轮 1448 步 · 268 tok/s`   `637M tok · 缓存命中 99.6%`   `(ring) 58%`
 *
 * Data comes from the existing per-session cache-metrics endpoint (extended
 * with turn/step/duration/total fields), so there is one aggregation source
 * for both this footer and the per-message usage badge. Every value is
 * provider-reported; absent readings stay absent rather than faking 0.
 *
 * Like DSH, each of the three readings is a button that opens a trigger-
 * anchored dialog: session statistics (time/speed), token usage buckets, and
 * context occupancy. Dialogs close on Escape, outside pointerdown, or a
 * second click on their trigger.
 */
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import i18n from '../i18n/index.ts';
import { api, type SessionCacheMetrics } from '../api.ts';
import { formatCompactTokens } from './SessionCacheBadge.tsx';
import { CHAT_COLUMN } from '../lib/chatColumn.ts';
import { useNativeBrowserOverlay } from '../hooks/useNativeBrowserOverlay.ts';

function formatLocaleNumber(value: number, options?: Intl.NumberFormatOptions): string {
  try {
    return new Intl.NumberFormat(i18n.language || 'en', options).format(value);
  } catch {
    return value.toLocaleString('en-US', options);
  }
}

/** DSH-style honest percentage: never round a partial miss up to 100%. */
export function formatCacheHitPercent(
  cacheReadTokens: number,
  promptTokensTotal: number,
  decimalPlaces = 0,
): string | null {
  if (!Number.isFinite(promptTokensTotal) || promptTokensTotal <= 0) return null;
  if (!Number.isFinite(cacheReadTokens) || cacheReadTokens <= 0) return '0';
  const pct = Math.min(100, (cacheReadTokens / promptTokensTotal) * 100);
  if (pct >= 100) return '100';
  const start = Math.max(0, Math.floor(decimalPlaces));
  for (let decimals = start; decimals <= 3; decimals++) {
    const rounded = decimals === 0 ? Math.round(pct) : Number(pct.toFixed(decimals));
    if (rounded < 100) {
      if (decimals === 0) return String(rounded);
      return formatLocaleNumber(pct, {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
        useGrouping: false,
      });
    }
  }
  return formatLocaleNumber(Math.floor(pct * 1000) / 1000, {
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
    useGrouping: false,
  });
}

export function formatTokensPerSecond(tps: number | null | undefined): string | null {
  if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) return null;
  const value = tps >= 10 ? Math.round(tps) : Math.round(tps * 10) / 10;
  return formatLocaleNumber(value, { maximumFractionDigits: tps >= 10 ? 0 : 1 });
}

export function formatExactTokens(n: number): string {
  return formatLocaleNumber(Math.round(Number.isFinite(n) ? n : 0));
}

export function formatSessionDuration(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 60) {
    const v = Math.round(seconds * 10) / 10;
    return i18n.t('sessionUsage.durationSeconds', {
      s: formatLocaleNumber(v, { maximumFractionDigits: 1 }),
      defaultValue: '{{s}}s',
    });
  }
  const whole = Math.round(seconds);
  return i18n.t('sessionUsage.durationMinutes', {
    m: Math.floor(whole / 60),
    s: whole % 60,
    defaultValue: '{{m}}m {{s}}s',
  });
}

type StatDialogKind = 'activity' | 'usage' | 'context';

interface OpenDialog {
  kind: StatDialogKind;
  left: number;
  bottom: number;
}

const DIALOG_WIDTH = 300;
const DETAIL_LIST_CLASS = 'grid grid-cols-[1fr_auto] gap-x-6 gap-y-1.5 px-3.5 py-2.5 text-[11px] leading-5 text-fg-secondary';
const DETAIL_DT_CLASS = 'text-fg-tertiary';
const DETAIL_DD_CLASS = 'text-right tabular-nums text-fg-primary';

function GaugeIcon({ className = 'w-3.5 h-3.5 shrink-0' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12h4l2.5-7 5 14 2.5-7h4" />
    </svg>
  );
}

function DatabaseIcon({ className = 'w-3.5 h-3.5 shrink-0' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <ellipse cx="12" cy="5" rx="8" ry="3" />
      <path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5" />
      <path d="M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6" />
    </svg>
  );
}

function ContextRing({ pct, className = 'w-4 h-4 shrink-0 -rotate-90' }: { pct: number; className?: string }) {
  const radius = 5.5;
  const circumference = 2 * Math.PI * radius;
  return (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r={radius} fill="none" stroke="currentColor" strokeWidth="2" opacity="0.2" />
      <circle
        cx="8" cy="8" r={radius} fill="none" stroke="currentColor" strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray={`${(circumference * pct) / 100} ${circumference}`}
        className="text-brand-500"
      />
    </svg>
  );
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
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // Electron 的右栏浏览器是原生 WebContentsView，永远画在 HTML 之上——CSS
  // z-index 再高也挡不住。浮窗打开期间拿平台 overlay 锁把原生视图隐藏，
  // 关闭即释放并 resync（与模态框 / 地址栏历史菜单同一机制）。
  useNativeBrowserOverlay(dialog !== null);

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

  useEffect(() => {
    setDialog(null);
  }, [sessionId]);

  useEffect(() => {
    if (!dialog) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDialog(null);
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (rootRef.current?.contains(target) || panelRef.current?.contains(target))) return;
      setDialog(null);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [dialog]);

  const openStat = (kind: StatDialogKind, e: React.MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const width = Math.min(DIALOG_WIDTH, Math.max(200, window.innerWidth - 16));
    const left = Math.max(8, Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 8));
    // Anchor above the pill; fall back below if there is no room above.
    const above = window.innerHeight - rect.top + 8;
    const bottom = above < window.innerHeight - 80 ? above : Math.max(8, window.innerHeight - rect.bottom - 8);
    setDialog(prev => (prev?.kind === kind ? null : { kind, left, bottom }));
  };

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
  const ctxUsed = typeof metrics.contextUsedTokens === 'number'
    ? metrics.contextUsedTokens
    : (ctxWindow && ctxPct !== null ? Math.round((ctxWindow * ctxPct) / 100) : null);
  const ctxFree = ctxWindow !== null && ctxUsed !== null ? Math.max(0, ctxWindow - ctxUsed) : null;
  const llmMs = metrics.durationMs ?? 0;
  const toolMs = metrics.toolMs ?? 0;
  const hasActivityDetails = llmMs > 0 || toolMs > 0 || tps !== null;

  const turnsStepsText = i18n.t('sessionUsage.turnsSteps', { turns, steps, defaultValue: '{{turns}} 轮 {{steps}} 步' });
  const tpsText = tps ? i18n.t('sessionUsage.tokPerSec', { tps, defaultValue: '{{tps}} tok/s' }) : null;
  const totalText = i18n.t('sessionUsage.totalTok', { total: formatCompactTokens(total), defaultValue: '{{total}} tok' });
  const cacheHitText = cachePct !== null
    ? i18n.t('sessionUsage.cacheHit', { pct: cachePct, defaultValue: '缓存命中 {{pct}}%' })
    : null;
  const contextText = ctxPct !== null
    ? i18n.t('sessionUsage.context', { pct: ctxPct, defaultValue: '上下文 {{pct}}%' })
    : null;
  const activityText = [turnsStepsText, tpsText].filter(Boolean).join(' · ');
  const usageText = [totalText, cacheHitText].filter(Boolean).join(' · ');
  const activityClass = 'inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 -mx-1.5 py-0.5 enabled:hover:bg-surface-overlay/70 hover:text-fg-secondary transition-colors cursor-pointer';
  const pillClass = 'inline-flex items-center gap-1 whitespace-nowrap';

  // Computed once per render; only mounted when its trigger is clicked.
  const promptTotal = metrics.promptTokensTotal > 0 ? metrics.promptTokensTotal : metrics.inputTokens;
  const uncachedInput = Math.max(0, promptTotal - metrics.cacheReadTokens - metrics.cacheWriteTokens);

  let panelTitle = '';
  let panelTitleValue = '';
  let panelIcon: React.ReactNode = null;
  let panelBody: React.ReactNode = null;
  if (dialog?.kind === 'activity') {
    panelIcon = <GaugeIcon className="w-4 h-4 shrink-0" />;
    panelTitle = i18n.t('sessionUsage.statsDialogTitle', { defaultValue: '会话统计' });
    panelTitleValue = turnsStepsText;
    panelBody = (
      <dl className={DETAIL_LIST_CLASS} data-session-stats-details>
        {llmMs > 0 && (
          <>
            <dt className={DETAIL_DT_CLASS}>{i18n.t('sessionUsage.llmTime', { defaultValue: '模型用时' })}</dt>
            <dd className={DETAIL_DD_CLASS}>{formatSessionDuration(llmMs)}</dd>
          </>
        )}
        {toolMs > 0 && (
          <>
            <dt className={DETAIL_DT_CLASS}>{i18n.t('sessionUsage.toolTime', { defaultValue: '工具调用用时' })}</dt>
            <dd className={DETAIL_DD_CLASS}>{formatSessionDuration(toolMs)}</dd>
          </>
        )}
        {tpsText && (
          <>
            <dt className={DETAIL_DT_CLASS}>{i18n.t('sessionUsage.speed', { defaultValue: '输出速度（TPS）' })}</dt>
            <dd className={DETAIL_DD_CLASS}>{tpsText}</dd>
          </>
        )}
      </dl>
    );
  } else if (dialog?.kind === 'usage') {
    panelIcon = <DatabaseIcon className="w-4 h-4 shrink-0" />;
    panelTitle = i18n.t('sessionUsage.usageDialogTitle', { defaultValue: 'Token 用量' });
    panelTitleValue = i18n.t('sessionUsage.tokenCount', { count: formatExactTokens(total), defaultValue: '{{count}} tokens' });
    panelBody = (
      <dl className={DETAIL_LIST_CLASS} data-session-stats-usage>
        {cachePct !== null && (
          <>
            <dt className={DETAIL_DT_CLASS}>{i18n.t('sessionUsage.cacheHitLabel', { defaultValue: '缓存命中' })}</dt>
            <dd className={DETAIL_DD_CLASS}>{`${cachePct}%`}</dd>
          </>
        )}
        <dt className={DETAIL_DT_CLASS}>{i18n.t('sessionUsage.uncachedInput', { defaultValue: '未缓存输入' })}</dt>
        <dd className={DETAIL_DD_CLASS}>{formatExactTokens(uncachedInput)}</dd>
        <dt className={DETAIL_DT_CLASS}>{i18n.t('sessionUsage.cacheRead', { defaultValue: '缓存读取' })}</dt>
        <dd className={DETAIL_DD_CLASS}>{formatExactTokens(metrics.cacheReadTokens)}</dd>
        {metrics.cacheWriteTokens !== 0 && (
          <>
            <dt className={DETAIL_DT_CLASS}>{i18n.t('sessionUsage.cacheWrite', { defaultValue: '缓存写入' })}</dt>
            <dd className={DETAIL_DD_CLASS}>{formatExactTokens(metrics.cacheWriteTokens)}</dd>
          </>
        )}
        <dt className={DETAIL_DT_CLASS}>{i18n.t('sessionUsage.output', { defaultValue: '输出' })}</dt>
        <dd className={DETAIL_DD_CLASS}>{formatExactTokens(metrics.outputTokens)}</dd>
      </dl>
    );
  } else if (dialog?.kind === 'context') {
    panelIcon = <ContextRing pct={ctxPct ?? 0} className="w-4 h-4 shrink-0 -rotate-90" />;
    panelTitle = i18n.t('sessionUsage.contextUsed', { pct: ctxPct ?? 0, defaultValue: '上下文已用 {{pct}}%' });
    panelTitleValue = ctxWindow !== null && ctxUsed !== null
      ? `~${formatCompactTokens(ctxUsed)} / ${formatCompactTokens(ctxWindow)}`
      : `${ctxPct ?? 0}%`;
    panelBody = (
      <div className="px-3.5 pb-3">
        <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-surface-overlay" aria-hidden="true">
          <div className="h-full rounded-full bg-brand-500 transition-[width]" style={{ width: `${ctxPct ?? 0}%` }} />
        </div>
        <dl className="grid grid-cols-[1fr_auto] gap-x-6 gap-y-1.5 py-2.5 text-[11px] leading-5 text-fg-secondary" data-context-details>
          {ctxUsed !== null && (
            <>
              <dt className={DETAIL_DT_CLASS}>{i18n.t('sessionUsage.contextRecentPrompt', { defaultValue: '最近一次请求' })}</dt>
              <dd className={DETAIL_DD_CLASS}>{`~${formatCompactTokens(ctxUsed)}`}</dd>
            </>
          )}
          {ctxWindow !== null && (
            <>
              <dt className={DETAIL_DT_CLASS}>{i18n.t('sessionUsage.contextWindow', { defaultValue: '上下文窗口' })}</dt>
              <dd className={DETAIL_DD_CLASS}>{formatCompactTokens(ctxWindow)}</dd>
            </>
          )}
          {ctxFree !== null && (
            <>
              <dt className={DETAIL_DT_CLASS}>{i18n.t('sessionUsage.contextFree', { defaultValue: '剩余可用' })}</dt>
              <dd className={DETAIL_DD_CLASS}>{formatCompactTokens(ctxFree)}</dd>
            </>
          )}
        </dl>
      </div>
    );
  }

  return (
    <>
      <div
        ref={rootRef}
        data-session-usage-footer
        data-turn-count={turns}
        data-step-count={steps}
        data-tokens-per-sec={tps ?? ''}
        data-total-tokens={total}
        data-cache-hit={cachePct ?? ''}
        data-context-pct={ctxPct ?? ''}
        className={`mt-1.5 flex ${CHAT_COLUMN.widthClass} mx-auto flex-wrap items-center justify-center gap-x-3 gap-y-1 px-1 text-[11px] leading-5 tabular-nums text-fg-tertiary/80 select-none`}
      >
        {hasActivityDetails ? (
          <button
            type="button"
            data-session-stat="activity"
            aria-haspopup="dialog"
            aria-expanded={dialog?.kind === 'activity'}
            aria-label={activityText}
            onClick={(e) => openStat('activity', e)}
            className={activityClass}
          >
            <GaugeIcon />
            <span>{turnsStepsText}</span>
            {tps && (
              <>
                <span className="opacity-40">·</span>
                <span title={i18n.t('sessionUsage.speedTitle', {
                  defaultValue: 'Output tokens per second (total output tokens ÷ total LLM request duration)',
                })}>
                  {tpsText}
                </span>
              </>
            )}
          </button>
        ) : (
          <span className={pillClass}>
            <GaugeIcon />
            <span>{turnsStepsText}</span>
            {tps && (
              <>
                <span className="opacity-40">·</span>
                <span>{tpsText}</span>
              </>
            )}
          </span>
        )}

        {total > 0 && (
          <button
            type="button"
            data-session-stat="usage"
            aria-haspopup="dialog"
            aria-expanded={dialog?.kind === 'usage'}
            aria-label={usageText}
            onClick={(e) => openStat('usage', e)}
            className={activityClass}
          >
            <DatabaseIcon />
            <span>{totalText}</span>
            {cachePct !== null && (
              <>
                <span className="opacity-40">·</span>
                <span>{cacheHitText}</span>
              </>
            )}
          </button>
        )}

        {ctxPct !== null && (
          <button
            type="button"
            data-session-stat="context"
            aria-haspopup="dialog"
            aria-expanded={dialog?.kind === 'context'}
            aria-label={i18n.t('sessionUsage.contextTitle', {
              pct: ctxPct,
              used: formatCompactTokens(ctxUsed ?? 0),
              window: formatCompactTokens(ctxWindow ?? 0),
              defaultValue: 'Context used {{pct}}% · {{used}} / {{window}} tokens',
            })}
            onClick={(e) => openStat('context', e)}
            className={activityClass}
          >
            <ContextRing pct={ctxPct} />
            <span>{contextText}</span>
          </button>
        )}
      </div>

      {dialog && createPortal(
        <div
          ref={panelRef}
          role="dialog"
          aria-label={panelTitle}
          data-session-stat-dialog={dialog.kind}
          style={{
            position: 'fixed',
            left: dialog.left,
            bottom: dialog.bottom,
            width: Math.min(DIALOG_WIDTH, Math.max(200, window.innerWidth - 16)),
            zIndex: 80,
          }}
          className="overflow-hidden rounded-xl border border-border-default bg-surface-elevated text-fg-secondary shadow-2xl shadow-black/25"
        >
          <div className="flex items-center justify-between gap-3 px-3.5 pb-2 pt-3">
            <span className="flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-fg-primary">
              {panelIcon}
              <span className="truncate">{panelTitle}</span>
            </span>
            <span className="shrink-0 text-[11px] font-semibold tabular-nums text-fg-primary">{panelTitleValue}</span>
          </div>
          <div className="mx-3.5 h-px bg-border-default" aria-hidden="true" />
          {panelBody}
        </div>,
        document.body,
      )}
    </>
  );
}
