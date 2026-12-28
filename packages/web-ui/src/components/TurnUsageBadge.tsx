/**
 * TurnUsageBadge — the compact `用量 1.2M tok` trigger under an assistant
 * bubble, with DSH's click-open `本轮用量` accounting dialog. The inline
 * cache/usage sentence is intentionally gone: it made the action row noisy and
 * still omitted the per-turn routes/exact buckets. Clicking the pill reveals
 * provider/model, cache hit, uncached input, cache read/write and output.
 */
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import i18n from '../i18n/index.ts';
import type { SessionCacheMetrics } from '../api.ts';
import { formatCompactTokens } from './SessionCacheBadge.tsx';
import { formatCacheHitPercent, formatExactTokens } from './SessionUsageFooter.tsx';
import { useNativeBrowserOverlay } from '../hooks/useNativeBrowserOverlay.ts';

const DIALOG_WIDTH = 380;
// 标签列固定宽、数值列吃掉剩余空间：`auto` 数值列在「提供方 / 模型」这类长文本
// 出现时会撑到接近整行宽，把标签列挤成逐字竖排（2026-12-26 报障截图：双模型
// routes 很长时浮窗比例失调）。固定标签列后，长内容只会让数值列变宽/换行。
const DETAIL_LIST_CLASS = 'grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-4 gap-y-1.5 px-3.5 py-2.5 text-[11px] leading-5 text-fg-secondary';
const DETAIL_DT_CLASS = 'text-fg-tertiary';
const DETAIL_DD_CLASS = 'text-right tabular-nums text-fg-primary break-words';

function DatabaseIcon({ className = 'w-3 h-3 shrink-0' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <ellipse cx="12" cy="5" rx="8" ry="3" />
      <path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5" />
      <path d="M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6" />
    </svg>
  );
}

export function turnTotalTokens(m: SessionCacheMetrics): number {
  if (typeof m.totalTokens === 'number' && Number.isFinite(m.totalTokens)) return m.totalTokens;
  const prompt = typeof m.promptTokensTotal === 'number' && m.promptTokensTotal > 0
    ? m.promptTokensTotal
    : (m.inputTokens ?? 0);
  return prompt + (m.outputTokens ?? 0);
}

export function TurnUsageBadge({ metrics }: { metrics: SessionCacheMetrics | null | undefined }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ left: 8, bottom: 8 });
  const rootRef = useRef<HTMLSpanElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // 同 SessionUsageFooter：Electron 右栏的原生 WebContentsView 在 HTML 之上，
  // 浮窗开着的时候必须拿 overlay 锁把它隐藏，否则浮窗会被浏览器盖住。
  useNativeBrowserOverlay(open);

  useEffect(() => {
    if (!metrics || metrics.llmCalls <= 0) setOpen(false);
  }, [metrics]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (rootRef.current?.contains(target) || panelRef.current?.contains(target))) return;
      setOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open]);

  if (!metrics || metrics.llmCalls <= 0) return null;
  const total = turnTotalTokens(metrics);
  if (!(total > 0)) return null;

  const compact = formatCompactTokens(total);
  const triggerText = i18n.t('sessionUsage.turnUsage', { total: compact, defaultValue: '用量 {{total}} tok' });
  const dialogTitle = i18n.t('sessionUsage.turnUsageDialogTitle', { defaultValue: '本轮用量' });
  const exactTok = (n: number) => i18n.t('sessionUsage.totalTok', {
    total: formatExactTokens(n),
    defaultValue: '{{total}} tok',
  });
  const promptTotal = metrics.promptTokensTotal > 0 ? metrics.promptTokensTotal : metrics.inputTokens;
  const cacheRead = metrics.cacheReadTokens ?? 0;
  const cacheWrite = metrics.cacheWriteTokens ?? 0;
  const output = metrics.outputTokens ?? 0;
  const uncachedInput = Math.max(0, promptTotal - cacheRead - cacheWrite);
  // cacheHitRate === null is "provider reported no usable prompt samples"
  // (unknown), not 0% — hide the row instead of drawing a fabricated zero.
  const cachePct = metrics.cacheHitRate === null || metrics.cacheHitRate === undefined
    ? null
    : formatCacheHitPercent(cacheRead, promptTotal, 1);
  const routes = (metrics.routes ?? []).filter(Boolean).join(', ');

  const toggle = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (open) {
      setOpen(false);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const width = Math.min(DIALOG_WIDTH, Math.max(220, window.innerWidth - 16));
    const left = Math.max(8, Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 8));
    const above = window.innerHeight - rect.top + 8;
    const bottom = above < window.innerHeight - 80 ? above : Math.max(8, window.innerHeight - rect.bottom - 8);
    setPos({ left, bottom });
    setOpen(true);
  };

  return (
    <>
      <span ref={rootRef} className="inline-flex">
        <button
          type="button"
          data-turn-usage={total}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={triggerText}
          onClick={toggle}
          className="inline-flex items-center gap-1 mr-1 rounded px-1.5 -mx-1.5 py-0.5 text-[11px] leading-none tabular-nums text-fg-tertiary hover:text-fg-secondary hover:bg-surface-overlay/70 transition-colors select-none whitespace-nowrap"
        >
          <DatabaseIcon />
          <span>{triggerText}</span>
        </button>
      </span>

      {open && createPortal(
        <div
          ref={panelRef}
          role="dialog"
          aria-label={dialogTitle}
          data-turn-usage-dialog
          style={{
            position: 'fixed',
            left: pos.left,
            bottom: pos.bottom,
            width: Math.min(DIALOG_WIDTH, Math.max(220, window.innerWidth - 16)),
            zIndex: 80,
          }}
          className="overflow-hidden rounded-xl border border-border-default bg-surface-elevated text-fg-secondary shadow-2xl shadow-black/25"
        >
          <div className="flex items-center justify-between gap-3 px-3.5 pb-2 pt-3">
            <span className="flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-fg-primary">
              <DatabaseIcon className="w-4 h-4 shrink-0" />
              <span className="truncate">{dialogTitle}</span>
            </span>
            <span className="shrink-0 text-[11px] font-semibold tabular-nums text-fg-primary">{exactTok(total)}</span>
          </div>
          <div className="mx-3.5 h-px bg-border-default" aria-hidden="true" />
          <dl className={DETAIL_LIST_CLASS} data-turn-usage-details>
            {routes && (
              <>
                <dt className={DETAIL_DT_CLASS}>{i18n.t('sessionUsage.modelRoute', { defaultValue: '提供方 / 模型' })}</dt>
                <dd className={DETAIL_DD_CLASS}>{routes}</dd>
              </>
            )}
            {cachePct !== null && (
              <>
                <dt className={DETAIL_DT_CLASS}>{i18n.t('sessionUsage.cacheHitLabel', { defaultValue: '缓存命中' })}</dt>
                <dd className={DETAIL_DD_CLASS}>{`${cachePct}%`}</dd>
              </>
            )}
            <dt className={DETAIL_DT_CLASS}>{i18n.t('sessionUsage.uncachedInput', { defaultValue: '未缓存输入' })}</dt>
            <dd className={DETAIL_DD_CLASS}>{exactTok(uncachedInput)}</dd>
            <dt className={DETAIL_DT_CLASS}>{i18n.t('sessionUsage.cacheRead', { defaultValue: '缓存读取' })}</dt>
            <dd className={DETAIL_DD_CLASS}>{exactTok(cacheRead)}</dd>
            <dt className={DETAIL_DT_CLASS}>{i18n.t('sessionUsage.cacheWrite', { defaultValue: '缓存写入' })}</dt>
            <dd className={DETAIL_DD_CLASS}>{exactTok(cacheWrite)}</dd>
            <dt className={DETAIL_DT_CLASS}>{i18n.t('sessionUsage.output', { defaultValue: '输出' })}</dt>
            <dd className={DETAIL_DD_CLASS}>{exactTok(output)}</dd>
          </dl>
        </div>,
        document.body,
      )}
    </>
  );
}
