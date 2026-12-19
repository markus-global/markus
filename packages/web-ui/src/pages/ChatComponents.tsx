import { useEffect, useRef, useState, useCallback, useMemo, memo, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { api, isAuthExpiredError, type AgentInfo } from '../api.ts';
import { MarkdownMessage } from '../components/MarkdownMessage.tsx';
import { LinkifiedText } from '../components/LinkifiedText.tsx';
import { ActivityIndicator, type ActivityStep } from '../components/ActivityIndicator.tsx';
import { TextShimmer } from '../components/TextShimmer.tsx';
import { latestThinkingPreview } from '../lib/reasoningPreview.ts';
import {
  MemoExecEntryRow,
  TaskApprovalCard, RequirementApprovalCard,
  filterCompletedStarts, streamEntryToExecEntry, formatDuration,
  parseTaskApprovalFromResult, parseRequirementApprovalFromResult,
  type ExecEntry,
  type ExecutionStreamEntryUI,
  type TaskApprovalInfo, type RequirementApprovalInfo,
} from '../components/ExecutionTimeline.tsx';
import { Avatar } from '../components/Avatar.tsx';
import { ErrorFeedbackButton } from '../components/ErrorFeedbackButton.tsx';
import { isRememberActionVisible, stripNotifyContext, storedSegmentsToMsgSegments, segmentsSignature, type ChatMsg, type MsgSegment } from './ChatHelpers.ts';
import { isErrorNoticeMessage, stripModelMarkup } from '../lib/messageMarkup.ts';
import { useEscapeDismiss } from '../hooks/useEscapeStack.ts';
export { isRememberActionVisible };

// ─── NotificationBadge ────────────────────────────────────────────────────────

export function NotificationBadge({ priority }: { priority?: string }) {
  const { t } = useTranslation(['common', 'team']);
  const isHigh = priority === 'high' || priority === 'critical';
  const priorityLabel = priority && priority !== 'normal'
    ? ` · ${t(`common:priority.${priority}`, { defaultValue: priority })}`
    : '';
  return (
    <div className={`inline-flex items-center gap-1 mt-1.5 px-2 py-0.5 rounded-full text-[10px] font-medium ${
      isHigh
        ? 'bg-amber-500/10 text-amber-500 border border-amber-500/20'
        : 'bg-brand-500/10 text-brand-400 border border-brand-500/20'
    }`}>
      <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
        <path d="M13.73 21a2 2 0 0 1-3.46 0" />
      </svg>
      <span>{t('team:notifications.badgeLabel')}{priorityLabel}</span>
    </div>
  );
}

// ─── ChatAgentLink ────────────────────────────────────────────────────────────

export function ChatAgentLink({ name, agentId, agents, onViewProfile }: {
  name: string;
  agentId?: string;
  agents: AgentInfo[];
  onViewProfile?: (agentId: string) => void;
}) {
  const { t } = useTranslation(['team', 'common']);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const agent = agentId ? agents.find(a => a.id === agentId) : agents.find(a => a.name === name);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  if (!agent) return <span>{name}</span>;

  return (
    <span ref={ref} className="relative inline-block">
      <button onClick={() => setOpen(!open)} className="text-fg-tertiary hover:text-brand-500 cursor-pointer transition-colors">
        {name}
      </button>
      {open && (
        <div className="absolute left-0 top-full mt-1.5 bg-surface-secondary border border-border-default rounded-xl shadow-2xl z-40 w-56 p-3 space-y-2">
          <div className="flex items-center gap-2">
            <Avatar name={agent.name} avatarUrl={agent.avatarUrl} size={28} bgClass="bg-brand-500/15 text-brand-600" />
            <div className="flex-1 min-w-0">
              <div className="text-xs text-fg-primary font-medium truncate">{agent.name}</div>
              <div className="text-[10px] text-fg-tertiary">{agent.role} · {agent.agentRole ?? t('page.workerRole')}</div>
            </div>
            <span className={`w-2 h-2 rounded-full shrink-0 ${
              agent.status === 'working' ? 'bg-blue-400 animate-pulse'
              : agent.status === 'error' ? 'bg-red-400'
              : 'bg-green-400'
            }`} />
          </div>
          <button
            onClick={() => { setOpen(false); onViewProfile?.(agent.id); }}
            className="w-full text-center text-[10px] text-brand-500 hover:text-brand-500 border border-border-default hover:border-gray-600 rounded-lg py-1 transition-colors"
          >
            {t('page.viewProfileArrow')}
          </button>
        </div>
      )}
    </span>
  );
}

// ─── AvatarPopover ────────────────────────────────────────────────────────────

export function AvatarPopover({ agent, anchorRect, onClose, onViewProfile }: {
  agent: AgentInfo;
  anchorRect: { top: number; left: number };
  onClose: () => void;
  onViewProfile: (agentId: string) => void;
}) {
  const { t } = useTranslation(['common', 'team']);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [onClose]);

  const statusColor = agent.status === 'idle' ? 'bg-green-400'
    : agent.status === 'working' ? 'bg-blue-400 animate-pulse'
    : agent.status === 'error' ? 'bg-red-400'
    : 'bg-gray-500';
  const statusLabel = agent.status === 'idle' ? t('common:status.online') : agent.status === 'working' ? t('common:status.working') : agent.status === 'error' ? t('common:status.error') : t('common:status.offline');

  const adjustRef = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    (ref as React.MutableRefObject<HTMLDivElement | null>).current = el;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pad = 8;
    if (rect.right > vw - pad) el.style.left = `${Math.max(pad, vw - rect.width - pad)}px`;
    if (rect.left < pad) el.style.left = `${pad}px`;
    if (rect.bottom > vh - pad) el.style.top = `${Math.max(pad, vh - rect.height - pad)}px`;
  }, []);

  return (
    <div
      ref={adjustRef}
      className="fixed z-50 w-64 max-w-[calc(100vw-1rem)] bg-surface-secondary border border-border-default rounded-xl shadow-2xl p-4 space-y-3"
      style={{ top: anchorRect.top + 40, left: anchorRect.left }}
    >
      <div className="flex items-center gap-3">
        <Avatar name={agent.name} avatarUrl={agent.avatarUrl} size={40} bgClass="bg-brand-500/15 text-brand-600" />
        <div className="flex-1 min-w-0">
          <div className="text-sm text-fg-primary font-medium truncate">{agent.name}</div>
          <div className="text-[11px] text-fg-tertiary">{agent.role}</div>
          <div className="flex items-center gap-1.5 mt-0.5">
            <span className={`w-1.5 h-1.5 rounded-full ${statusColor}`} />
            <span className="text-[10px] text-fg-secondary">{statusLabel}</span>
            {agent.agentRole && <span className="text-[10px] text-fg-tertiary">· {agent.agentRole}</span>}
          </div>
        </div>
      </div>
      <button
        onClick={() => { onClose(); onViewProfile(agent.id); }}
        className="w-full py-1.5 text-xs text-brand-500 hover:text-brand-500 border border-border-default hover:border-gray-600 rounded-lg transition-colors text-center"
      >
        {t('team:page.viewProfileArrow')}
      </button>
    </div>
  );
}

// ─── Credit error detection ───────────────────────────────────────────────────

/** Returns true if the error is a confirmed Markus Cloud AI credit/quota error. */
export function isMarkusCreditError(err: unknown): boolean {
  const raw = String(err);
  // Upstream 402 while Hub still has budget — not a user credit-exhausted state.
  if (raw.includes('MARKUS_UPSTREAM_ERROR')) return false;
  return raw.includes('CU_EXCEEDED')
    || raw.includes('CU_MONTHLY_EXCEEDED');
}

const CREDIT_MUTE_KEY = 'markus:credit-notif-muted';
let _lastCreditNotifTs = 0;

/**
 * Inject a credit-exhausted notification into the notification bell.
 * - Respects "don't remind again" (persisted in localStorage).
 * - 5-minute cooldown between notifications (desktop app stays open long).
 */
export function dispatchCreditNotification(): void {
  try { if (localStorage.getItem(CREDIT_MUTE_KEY)) return; } catch { /* */ }
  const now = Date.now();
  if (now - _lastCreditNotifTs < 5 * 60_000) return;
  _lastCreditNotifTs = now;
  window.dispatchEvent(new CustomEvent('markus:credit-exhausted'));
}

export function muteCreditNotifications(): void {
  try { localStorage.setItem(CREDIT_MUTE_KEY, '1'); } catch { /* */ }
}

export function unmuteCreditNotifications(): void {
  try { localStorage.removeItem(CREDIT_MUTE_KEY); } catch { /* */ }
}

// ─── friendlyAgentError ───────────────────────────────────────────────────────

/**
 * Is this stored text a **provider error**, or a human-readable system note?
 *
 * The two share the `⚠` prefix and the `isError` flag, but only the first is
 * worth prettifying. Re-deriving a note like "该 agent 已停止，消息未投递" through
 * friendlyAgentError would bury it inside `aiGeneric` ("⚠ AI 服务错误：…。请稍后重试") —
 * a regression in the opposite direction from the one this file fixes.
 *
 * The marker set is exactly what friendlyAgentError knows how to classify; the
 * server writes provider errors as `⚠ Error: [provider:model] …`.
 */
export function isProviderErrorText(raw: string): boolean {
  if (!raw) return false;
  if (/^\s*⚠?\s*Error:/i.test(raw)) return true;
  return /\b(?:API error|HTTP|CU_EXCEEDED|CU_MONTHLY_EXCEEDED|CU_WINDOW_EXCEEDED|MARKUS_[A-Z_]+|CONTEXT OVERFLOW)\b/.test(raw)
    || /"error"\s*:/.test(raw);
}

/**
 * Pull the human-readable message out of a provider error.
 *
 * Provider errors reach us as *nested escaped JSON* — the provider body is
 * embedded as a string inside the platform's own error object. Parsing the first
 * `{...}` run therefore usually fails, and the old fallback ("everything after
 * the last `': '`") produced a mangled tail like
 * `8c9e6090-…","type":"invalid_request_error"` — the least useful 120 chars of
 * the whole error, shown to the user as if it were the diagnosis.
 *
 * We instead pull every `"message"` occurrence out of the raw string (escaped
 * sequences included) and keep the last one, which is the innermost — i.e. the
 * provider's actual explanation.
 */
function extractErrorDetail(raw: string): string {
  const messages = [...raw.matchAll(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/g)]
    .map((m) => {
      try {
        return JSON.parse(`"${m[1]}"`) as string;
      } catch {
        return m[1];
      }
    })
    .map((s) => s.replace(/\s*\(request_id:[^)]*\)/gi, '').trim())
    .filter(Boolean);
  if (messages.length) return messages[messages.length - 1];

  // No `message` field: a bare JSON payload or a plain-text error.
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as { error?: { message?: string }; message?: string };
      const fromJson = parsed.error?.message ?? parsed.message;
      if (fromJson) return fromJson;
    } catch { /* ignore */ }
  }
  return '';
}

/**
 * The provider's HTTP status, read **structurally**.
 *
 * Never ask `raw.includes('401')`: the raw string also carries token counts and
 * request ids, and `1040163 in the messages` contains the substring `401`. That
 * exact collision is why a context-overflow (HTTP 400) was reported to the owner
 * as "认证失败" — a wrong diagnosis that sends everyone hunting for a broken API
 * key that is in fact fine.
 */
function providerStatus(raw: string): number | null {
  const word = raw.match(/\b(?:API error|HTTP|status(?: code)?)\s*:?\s*(\d{3})\b/i);
  if (word) return Number(word[1]);
  const named = raw.match(/\b(\d{3})\s+(Unauthorized|Forbidden|Too Many Requests|Bad Gateway|Service Unavailable|Conflict)\b/i);
  if (named) return Number(named[1]);
  return null;
}

export function friendlyAgentError(err: unknown, t: TFunction): string {
  const raw = String(err);

  if (raw.includes('AbortError') || raw.includes('abort'))
    return '';

  const detail = extractErrorDetail(raw);

  // All error keys live in the 'team' namespace — use explicit prefix so
  // this function works regardless of the caller's default namespace.
  const e = (key: string, opts?: Record<string, unknown>) => t(`team:errors.${key}`, opts);

  // Local session expiry FIRST. It reaches us as a 401, but it is not a
  // credential problem: the model keys may be perfectly fine. Reporting it as
  // "模型 API 认证失败" sent everyone hunting for a broken key while the real
  // fix was \"sign in again\".
  if (isAuthExpiredError(err)) return e('sessionExpired');

  // Context overflow first: it is the one error with an action the user can take
  // (compact the session), and it must never be mistaken for a credential issue.
  if (/CONTEXT OVERFLOW|maximum context length/i.test(raw)) {
    const asked = raw.match(/requested (\d+)\s*tokens/i)?.[1];
    const limit = raw.match(/maximum context length is (\d+)\s*tokens/i)?.[1];
    const fmt = (n?: string) => (n ? `${Math.round(Number(n) / 1000).toLocaleString()}k` : '—');
    return e('aiContextOverflow', { asked: fmt(asked), limit: fmt(limit) });
  }

  if (raw.includes('MARKUS_UPSTREAM_ERROR'))
    return e('aiUpstreamBillingMismatch', { detail: detail || e('defaultUpstreamBillingMismatch') });
  if (isMarkusCreditError(raw) || raw.includes('CU_EXCEEDED'))
    return e('markusCuExceeded');
  if (raw.includes('CU_WINDOW_EXCEEDED'))
    return e('markusWindowExceeded');
  if (raw.includes('MARKUS_RATE_LIMITED'))
    return e('markusRateLimited');

  if (/not available in your region/i.test(raw))
    return e('aiRegionBlocked', { model: (raw.match(/\[(?:markus|openrouter):([^\]]+)\]/i)?.[1] || '').trim() || '—' });

  // Provider Terms-of-Service access block (OpenRouter 403 "…violation of
  // provider Terms Of Service"). It is NOT a balance, key or moderation
  // problem, and retrying cannot fix it — the only real move is switching
  // model. Matching both the core marker and the vendor wording keeps stored
  // messages and BYOK providers (which never pass through the markus provider)
  // classified the same way.
  if (raw.includes('PROVIDER_TOS_BLOCKED') || /violation of provider Terms Of Service/i.test(raw))
    return e('aiProviderTosBlocked', { model: (raw.match(/\[(?:markus|openrouter):([^\]]+)\]/i)?.[1] || '').trim() || '—' });

  const status = providerStatus(raw);
  if (status === 401 || /unauthorized|invalid.?api.?key/i.test(raw))
    return e('ai401', { detail: detail || e('defaultInvalidApiKey') });
  if (status === 402)
    return e('ai402', { detail: detail || e('defaultInsufficientCredits') });
  if (status === 429 || /rate.?limit/i.test(raw))
    return e('ai429', { detail: detail || e('defaultTooManyRequests') });
  if (status === 409 || /conflict/i.test(raw))
    return e('ai409', { detail: detail || e('defaultConflict') });
  if (status === 502 || /bad.?gateway/i.test(raw))
    return e('ai502', { detail: detail || e('defaultUpstreamDown') });
  if (status === 503 || /service.?unavailable/i.test(raw))
    return e('ai503', { detail: detail || e('defaultServiceDown') });

  // Strip vendor billing URLs if anything slipped through.
  const safe = (detail || raw).replace(/https?:\/\/[^\s]*openrouter\.ai[^\s]*/gi, '').trim();
  return e('aiGeneric', { detail: (safe || raw).slice(0, 120) });
}

// ─── MessageActions ───────────────────────────────────────────────────────────

export function MessageActions({
  msg, onCopy, onRetry, onResume, onReply, onRemember, onBranch, branching,
  isCopied, isLastAgentMsg, showRemember, appendix,
}: {
  msg: ChatMsg;
  onCopy: (msg: ChatMsg) => void;
  onRetry?: (msg: ChatMsg) => void;
  onResume?: (msg: ChatMsg) => void;
  onReply?: (msg: ChatMsg) => void;
  onRemember?: (msg: ChatMsg) => void;
  /** Create a branch conversation from this (latest completed) assistant reply. */
  onBranch?: (msg: ChatMsg) => void;
  branching?: boolean;
  isCopied: boolean;
  isLastAgentMsg?: boolean;
  /** Set true only for user↔agent DM chat — never group/A2A. */
  showRemember?: boolean;
  /** Rendered as plain text right after the AI disclaimer (same hover row). */
  appendix?: React.ReactNode;
}) {
  const { t } = useTranslation(['team', 'common']);
  const isError = msg.isError || (msg.sender === 'agent' && msg.text.startsWith('⚠'));
  const isStopped = msg.isStopped;
  // Only the server's verdict counts. "This bubble has no text yet" is NOT evidence
  // that the turn produced nothing: while history is still loading, or before the
  // first delta lands, the body is legitimately empty. Deriving the verdict here is
  // what made the newest agent bubble say "no output" and then flip to the real
  // answer a moment later.
  const isEmptyReply = msg.emptyReply === true;
  const canRetry = isLastAgentMsg !== false;
  const canRemember = isRememberActionVisible(showRemember, msg.sender) && !!onRemember;
  return (
    <div className="flex items-center flex-wrap gap-0.5 mt-1">
      <button onClick={() => onCopy(msg)} className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-fg-tertiary hover:text-fg-primary hover:bg-surface-overlay/60 transition-colors" title={t('common:copy')}>
        {isCopied
          ? <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="20 6 9 17 4 12" /></svg>
          : <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" /></svg>
        }
        {isCopied ? t('common:copied') : t('common:copy')}
      </button>
      {msg.sender === 'agent' && onBranch && (
        <button
          type="button"
          onClick={() => onBranch(msg)}
          disabled={branching}
          className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-fg-tertiary hover:text-fg-primary hover:bg-surface-overlay/60 disabled:opacity-40 transition-colors"
          title={t('page.messageActions.branchTitle')}
        >
          <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="6" cy="4" r="2" />
            <circle cx="6" cy="20" r="2" />
            <circle cx="18" cy="8" r="2" />
            <path d="M6 6v12" />
            <path d="M6 14c0-2.5 2-3.5 4.5-4.5L16 8" />
          </svg>
          {branching ? t('page.messageActions.branching') : t('page.messageActions.branchTitle')}
        </button>
      )}
      {canRetry && onResume && (
        <button onClick={() => onResume(msg)} className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-green-500 hover:text-green-400 hover:bg-green-500/10 transition-colors" title={t('page.messageActions.resumeTitle')}>
          <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polygon points="5 3 19 12 5 21 5 3" /></svg>
          {t('page.messageActions.resumeTitle')}
        </button>
      )}
      {canRetry && isStopped && onRetry && (
        <button onClick={() => onRetry(msg)} className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-brand-500 hover:text-brand-500 hover:bg-brand-500/10 transition-colors" title={t('page.messageActions.reaskTitle')}>
          <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="23 4 23 10 17 10" /><path d="M20.49 15a9 9 0 11-2.12-9.36L23 10" /></svg>
          {t('page.messageActions.reaskTitle')}
        </button>
      )}
      {canRetry && (isError || isEmptyReply) && !isStopped && onRetry && (
        <button onClick={() => onRetry(msg)} className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-amber-600 hover:text-amber-600 hover:bg-amber-500/10 transition-colors" title={t('page.messageActions.retryTitle')}>
          <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="23 4 23 10 17 10" /><path d="M20.49 15a9 9 0 11-2.12-9.36L23 10" /></svg>
          {t('page.messageActions.retryTitle')}
        </button>
      )}
      {canRetry && !isError && !isEmptyReply && !isStopped && msg.sender === 'agent' && onRetry && (
        <button onClick={() => onRetry(msg)} className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-fg-tertiary hover:text-fg-primary hover:bg-surface-overlay/60 transition-colors" title={t('page.messageActions.retryTitle')}>
          <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="23 4 23 10 17 10" /><path d="M20.49 15a9 9 0 11-2.12-9.36L23 10" /></svg>
          {t('page.messageActions.retryTitle')}
        </button>
      )}
      {onReply && (
        <button onClick={() => onReply(msg)} className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-fg-tertiary hover:text-fg-primary hover:bg-surface-overlay/60 transition-colors" title={t('page.messageActions.replyTitle')}>
          <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="9 17 4 12 9 7" /><path d="M20 18v-2a4 4 0 00-4-4H4" /></svg>
          {t('page.messageActions.replyTitle')}
        </button>
      )}
      {canRemember && (
        <button
          type="button"
          onClick={() => onRemember!(msg)}
          className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-fg-tertiary hover:text-fg-primary hover:bg-surface-overlay/60 transition-colors"
          title={t('page.messageActions.rememberTitle')}
        >
          <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 2a7 7 0 00-4 12.7V19a1 1 0 001 1h6a1 1 0 001-1v-4.3A7 7 0 0012 2z" />
            <path d="M9 22h6" />
          </svg>
          {t('page.messageActions.rememberTitle')}
        </button>
      )}
      {msg.sender === 'agent' && (
        <span className="ml-1 px-1 text-[10px] leading-none text-fg-tertiary/70 select-none whitespace-nowrap">
          {t('page.messageActions.aiGeneratedDisclaimer')}
        </span>
      )}
      {msg.sender === 'agent' && appendix ? (
        <span className="ml-1 inline-flex items-center text-[10px] leading-none text-fg-tertiary/70 select-none whitespace-nowrap">{appendix}</span>
      ) : null}
    </div>
  );
}

// ─── RememberModal ────────────────────────────────────────────────────────────

export function RememberModal({
  busy,
  onConfirm,
  onCancel,
}: {
  busy?: boolean;
  onConfirm: (userNote: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation(['team', 'common']);
  const [note, setNote] = useState('');
  // W13/RI-13: modal semantics — Escape closes (topmost via shared stack), the
  // textarea autofocuses, and the container is a real dialog for assistive tech
  // (focus can no longer Tab out into the page behind the backdrop).
  useEscapeDismiss(true, onCancel);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    boxRef.current?.querySelector('textarea')?.focus();
  }, []);
  // W13/RI-13: simple focus trap — Tab cycles inside the dialog so keyboard users
  // cannot walk into the page behind the backdrop.
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const nodes = box.querySelectorAll<HTMLElement>(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      );
      const list = Array.from(nodes).filter(el => !el.hasAttribute('disabled'));
      if (list.length === 0) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    box.addEventListener('keydown', onKeyDown);
    return () => box.removeEventListener('keydown', onKeyDown);
  }, []);
  return createPortal(
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-[10050] p-4" onClick={onCancel}>
      <div
        ref={boxRef}
        role="dialog"
        aria-modal="true"
        className="bg-surface-secondary border border-border-default rounded-xl p-6 w-[400px] max-w-[calc(100vw-2rem)] shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        <h3 className="font-semibold text-base text-fg-primary">{t('page.messageActions.rememberModalTitle')}</h3>
        <p className="text-sm text-fg-secondary mt-1.5 leading-relaxed">{t('page.messageActions.rememberModalHint')}</p>
        <textarea
          value={note}
          onChange={e => setNote(e.target.value)}
          placeholder={t('page.messageActions.rememberModalPlaceholder')}
          rows={3}
          disabled={busy}
          className="mt-3 w-full px-3 py-2 text-sm bg-surface-primary border border-border-default rounded-lg outline-none focus:border-brand-500/50 resize-y min-h-[72px]"
        />
        <div className="flex justify-end gap-2 mt-4">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="px-4 py-1.5 text-sm text-fg-secondary hover:text-fg-primary rounded-lg transition-colors"
          >
            {t('page.messageActions.rememberCancel')}
          </button>
          <button
            type="button"
            onClick={() => onConfirm(note)}
            disabled={busy}
            className="px-4 py-1.5 text-sm bg-brand-600 hover:bg-brand-500 disabled:opacity-60 text-on-brand rounded-lg transition-colors"
          >
            {busy ? t('common:loading', { defaultValue: '…' }) : t('page.messageActions.rememberConfirm')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ─── sentence healing ────────────────────────────────────────────────────────
//
// 一轮回复里，正文经常被拆成多段（每个工具调用开始时就 flush 一次 textBuf，见
// org-manager/src/sse-handler.ts），而模型分步输出时也确实会出现「这句话还没写完
// 就先去调工具，下一步再接着写」。渲染层如果照原样平铺，就会出现用户看到的
// 「正文半句 → 工具行 → 剩下半句」。
//
// 这里做的是**最小改动**的愈合，刻意不做「把所有正文合成一块」：
//   • 过程行（思考 / 工具）一律保留、顺序不变 —— 用户仍能看到完整的
//     思考 → 正文 → 执行 → 思考 过程；
//   • 只有当一段正文**明显是上一句的续写**（上一段没有句末标点、本段也不是新
//     段落/新块级元素的开头）时，才把这半句接回上一段，
//     并把夹在中间的过程行整体挪到「这句话说完之后」。
// 于是：`[正文A][工具][正文B:续写]` → `[正文A+B][工具]`；
//      而 `[正文A。][工具][正文B]` 保持原样，句子之间照样看得见工具行。

/** 句末标点 —— 以它结尾的正文视为「这句话已经说完」。 */
const SENTENCE_END_RE = /[.!?。！？…:：]\s*$|["'”’)\]}】》]\s*$|\n\s*$/;
/** 新段落 / 块级元素的起始标记 —— 这类片段不该被接回上一句。 */
const NEW_BLOCK_RE = /^(?:\n|#{1,6}[ \t]|[-*+][ \t]|\d+[.)][ \t]|>|\||```|~~~|---)/;

/** B 是否只是 A 的续写（同一句话被过程行切开）。 */
export function isSentenceContinuation(a: string, b: string): boolean {
  const prev = a.replace(/\s+$/, '');
  if (!prev) return false;
  if (SENTENCE_END_RE.test(a)) return false; // A 已经说完
  if (!b.trim()) return false;
  if (NEW_BLOCK_RE.test(b)) return false; // B 是新段落
  return true;
}

/**
 * 拼接两块正文 —— **只补原文确实存在的那个空格**。
 *
 * 上一版按「拉丁字母交界就补空格」去猜，把被切开的一个词接成了 `w ith`：
 * 分段点是 token 边界，而 token 会在词中间断开（`w` + `ith`），此时两边都没有
 * 空白，正确做法是**原样相接**。真正需要补空格只有一种情况：原文本来有空白，
 * 但被 `emitText` 的 `trim()` 抹掉了 —— 那由 metadata 里的
 * `trailingSpace` / `leadingSpace` 记账，不再靠字符类型猜。
 */
export function joinProse(a: string, b: string, opts?: { spaceNeeded?: boolean }): string {
  if (/\s$/.test(a) || /^\s/.test(b)) return a + b;
  return opts?.spaceNeeded ? `${a} ${b}` : a + b;
}

export function healSentenceSplits(entries: ExecutionStreamEntryUI[]): ExecutionStreamEntryUI[] {
  const isProcess = (e: ExecutionStreamEntryUI) => e.type !== 'text' || e.metadata?.isThinking === true;
  const out: ExecutionStreamEntryUI[] = [];
  let pending: ExecutionStreamEntryUI[] = [];
  let lastText = -1;

  for (const entry of entries) {
    if (isProcess(entry)) {
      pending.push(entry);
      continue;
    }
    const prev = lastText >= 0 ? out[lastText] : undefined;
    if (
      prev
      && pending.length > 0
      && entry.metadata?.paragraphBreak !== true
      && prev.metadata?.paragraphAfter !== true
      && isSentenceContinuation(prev.content, entry.content)
    ) {
      // 只有原文这里本来有空白时才补空格（trim() 抹掉的那个）。
      prev.content = joinProse(prev.content, entry.content, {
        spaceNeeded: prev.metadata?.trailingSpace === true || entry.metadata?.leadingSpace === true,
      });
      out.push(...pending); // 过程行挪到这句话说完之后
      pending = [];
      continue;
    }
    if (pending.length > 0) {
      out.push(...pending);
      pending = [];
    }
    out.push(entry);
    lastText = out.length - 1;
  }
  if (pending.length > 0) out.push(...pending);
  return out;
}

// ─── 过程成组：思考 + 工具默认折成一行 ─────────────────────────────────────────
//
// 为什么不是「把过程行全收进气泡底部」：用户要的是**顺序不变**的完整性 ——
// 思考 → 正文 → 执行 → 思考，只是每一段过程默认折起来。所以这里只做分组，
// 不搬运、不重排：连续的思考/工具行合成一个 process 块，正文行各自成块。

export interface ProcessRunSummary {
  /** 思考行数（同一段 reasoning 已被 emitThinking 合并成一行）。 */
  thinkingCount: number;
  /** 工具调用数（tool_start 的条数，一个工具算一次）。 */
  toolCount: number;
  subagentCount: number;
  /** 仍在跑的工具名（收尾了就没有）。 */
  runningTool?: string;
  /** 最后一个、还没结束的工具仍在运行。 */
  running: boolean;
  /** 这段过程以「思考」收尾 → 折叠行显示「思考中…」。 */
  tailIsThinking: boolean;
  /** 首末 entry 的真实时间跨度；拿不到真实时间戳时为 0。 */
  elapsedMs: number;
  /**
   * 这段过程里失败了几次：`error` 行 + `tool_end` 标记 success:false 的工具。
   * 图标要用它区分「跑完了」和「跑完了但有失败」——后者不该给一个表示完成的勾。
   */
  errorCount: number;
}

/** 时间线块。`key` = entry 身份（W8/RI-11），**不是**数组下标 —— 原因见 groupProcessRuns。 */
export type ChatTimelineBlock =
  | { kind: 'text'; key: string; entry: ExecutionStreamEntryUI }
  | { kind: 'process'; key: string; entries: ExecutionStreamEntryUI[]; summary: ProcessRunSummary };

/** 过程行 = 工具/状态/错误/子智能体，以及 metadata 标记为思考的正文行。 */
export function isProcessEntry(entry: ExecutionStreamEntryUI): boolean {
  return entry.type !== 'text' || entry.metadata?.isThinking === true;
}

/** 首末 entry 的真实时间跨度；拿不到真实时间戳时为 0。过程块与顶部「已工作」行共用。 */
export function entriesElapsedMs(entries: ExecutionStreamEntryUI[]): number {
  const first = Date.parse(entries[0]?.createdAt ?? '');
  const last = Date.parse(entries[entries.length - 1]?.createdAt ?? '');
  return Number.isFinite(first) && Number.isFinite(last) && last > first ? last - first : 0;
}

export function summarizeProcessRun(entries: ExecutionStreamEntryUI[]): ProcessRunSummary {
  let thinkingCount = 0;
  let toolCount = 0;
  let subagentCount = 0;
  let pendingTool: string | null = null;
  let errorCount = 0;

  for (const e of entries) {
    if (e.type === 'text' && e.metadata?.isThinking === true) { thinkingCount++; continue; }
    if (e.type === 'tool_start') {
      toolCount++;
      pendingTool = e.content;
      continue;
    }
    if (e.type === 'tool_end') {
      // 工具失败 = 失败一次（与 streamEntryToExecEntry 的 status:'error' 同一判据）。
      if (e.metadata?.success === false) errorCount++;
      pendingTool = null;
      continue;
    }
    if (e.type === 'subagent_start') subagentCount++;
    if (e.type === 'error') errorCount++;
  }

  const elapsedMs = entriesElapsedMs(entries);

  return {
    thinkingCount,
    toolCount,
    subagentCount,
    running: pendingTool !== null,
    ...(pendingTool ? { runningTool: pendingTool } : {}),
    tailIsThinking: entries[entries.length - 1]?.type === 'text'
      && entries[entries.length - 1]?.metadata?.isThinking === true,
    elapsedMs,
    errorCount,
  };
}

/**
 * 把时间线切成「正文块」与「过程块」（后者代表一段连续的思考/工具）。
 * 空输入 → 空数组；过程块一定非空，调用方不必再判空。
 *
 * 块 key = **entry 身份**，不是数组下标（W8/RI-11）：text 块 `text_${entry.id}`、
 * process 块 `proc_${段内首条 entry id}`。下标会在 tool_end 中段插入（running→done）
 * 或 healSentenceSplits 合并正文时平移，ProcessRun 随 key 变化重挂载 —— 展开态
 * useState 丢失，用户点开过的过程行在流式中收起。entry id 锚定「段位置 + 角色」
 * （见 segmentsToStreamEntries），segments 数组流式期 append-only，身份跨重建稳定。
 * 调用方须保证 entry 带 id（各 entry 家族都带）。
 */
export function groupProcessRuns(entries: ExecutionStreamEntryUI[]): ChatTimelineBlock[] {
  const blocks: ChatTimelineBlock[] = [];
  let run: ExecutionStreamEntryUI[] = [];

  const flushRun = () => {
    if (run.length === 0) return;
    blocks.push({
      kind: 'process',
      key: `proc_${run[0]!.id}`,
      entries: run,
      summary: summarizeProcessRun(run),
    });
    run = [];
  };

  entries.forEach((entry) => {
    if (isProcessEntry(entry)) {
      run.push(entry);
      return;
    }
    flushRun();
    blocks.push({ kind: 'text', key: `text_${entry.id}`, entry });
  });
  flushRun();
  return blocks;
}

/**
 * 最后一个正文块的索引；没有正文块 → -1。**「最终结果」= 最后一个正文块。**
 *
 * 为什么是「最后一个」而不是「唯一一个」：一轮里正文会被工具切开好几段
 * （每个工具开始就 flush 一次 textBuf），中间那些是过程旁白，只有末尾那段
 * 才是真正交付给用户的结论。
 */
export function lastTextBlockIndex(blocks: ChatTimelineBlock[]): number {
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i]!.kind === 'text') return i;
  }
  return -1;
}

/**
 * 气泡里**真正渲染哪些块** —— 「一个气泡最多一行过程」的唯一执行点。
 *
 * ── 旧实现错在哪（2026-10-18 老板截图报的「一串工具调用排成一列」）──────
 *
 * `groupProcessRuns` 是按「**连续**过程段」分块的：思考→工具→思考→工具……
 * 会产出 **N 个 process 块**。而旧的 `collapsibleBlockCount` 在流式期间一律返回 0
 * （理由是「正在产出的内容不能被收走」），于是这一轮里**每一段过程都各自渲染成一行
 * 折叠行**，在气泡里排成一列 —— 102 步工具调用就是 102 段，看起来像一张列表。
 * 收尾后又有第二个分叉：若这一轮结尾没有正文（纯工具回合），`lastTextBlockIndex`
 * = -1 → 同样什么都不折，那一列就**永久留在气泡里**。
 *
 * 根因：**「折叠」被写成了一个数字偏移（prefix offset），而 offset 只能表达「前缀折叠」，
 * 表达不了「只折过程、保留正文」这种形状**。于是只能靠两个布尔特例（流式不折 /
 * 中断不折）撑着，两个特例各自又打开一个洞。
 *
 * 现在改成直接回答「渲染哪些块」，形状写在一个地方：
 *
 *   • 展开（用户点开顶部那一行） → 全部块，原样、逐段各自折叠
 *   • 中断 / 异常结束           → 全部块（不是一次正常交付，压成一行会丢上下文）
 *   • 流式中                    → **一行聚合后的过程** + 所有正文块（一段不收走）
 *   • 已完成                    → 最后一个正文块及其之后（= 最终结论）
 *
 * 流式那一支为何要「聚合」而不只是「把过程块滤掉」：滤掉就等于在工具执行期间
 * 把「正在执行 shell_execute…」这唯一的活的信号也删了；而一段一行又正是那列列表。
 * 所以把它们合成**一行**：计数是真数字（跨段合计）、状态取最后一段（还在跑就转圈）。
 */
export interface VisibleTimeline {
  blocks: ChatTimelineBlock[];
  /** 当前**隐藏**的块数（= 被顶行吸收的量）。 */
  foldedCount: number;
  /**
   * 这轮**可折**的块数 —— 与 `expanded` 无关。
   *
   * 顶行按它渲染，而不是按 `foldedCount`：展开后 `foldedCount` 就是 0，
   * 拿它当渲染条件会让顶部那一行**点一下就消失**（用户从此回不到收起态）。
   */
  foldableCount: number;
}

export function visibleTimelineBlocks(
  blocks: ChatTimelineBlock[],
  opts: { isStreaming: boolean; interrupted?: boolean; expanded?: boolean },
): VisibleTimeline {
  if (blocks.length === 0) return { blocks, foldedCount: 0, foldableCount: 0 };
  if (opts.interrupted) return { blocks, foldedCount: 0, foldableCount: 0 };

  if (opts.isStreaming) {
    // 流式中：保留时间线**原顺序**，过程块与正文块交替可见。
    //
    // 这里曾经把所有 process 块 flatMap 成一行放最上面，理由是「避免一列折叠行」
    // （2026-10-18 的截图）。那个症状的真实成因是**折叠**，不是**顺序**：
    // 每个过程块都默认收起，于是只剩一排灰标签堆在顶上，与正文的因果关系
    // （先想了什么 → 然后调了什么 → 所以说了什么）被完全压平。
    // Owner 2026-10-21 明确指出「思考和工具调用要呈现在正文与正文之间」，
    // 且「输出中」与「输出结束」应当不同 —— 所以这里不改顺序，只让流式期间可见；
    // 折叠与否交给 ProcessRun 按 isStreaming 决定。
    return { blocks, foldedCount: 0, foldableCount: 0 };
  }

  // 已完成：只留「最终结果」及其后的块（工具尾部仍然可见）。
  const idx = lastTextBlockIndex(blocks);
  const foldableCount = idx > 0 ? idx : 0;
  const collapsed = foldableCount > 0 ? blocks.slice(foldableCount) : blocks;
  const visible = opts.expanded ? blocks : collapsed;
  const foldedCount = opts.expanded ? 0 : blocks.length - collapsed.length;
  return { blocks: visible, foldedCount, foldableCount };
}

/**
 * 「已工作 N 秒 / N 分 N 秒」。秒级不写「0 分」；分钟级保留余秒 ——
 * 「2 分 13 秒」比「2 分钟」更能说明这轮到底有多重。
 *
 * 不复用 execution-utils 的 formatDuration：那个产出 `1.2s` 这种工程口径，
 * 混在正文里很突兀。
 */
export function formatWorkedFor(ms: number, t: TFunction): string {
  // A live turn starts at 0ms and a fast completed turn can round to 0s.
  // "已工作 0 秒" reads as a glitch (and contradicts a visible turn). Clamp
  // the displayed minimum to one second, matching DSH's RunningStatus /
  // TurnProcessNodeView (Math.max(1000, elapsed) before formatting).
  const total = Math.max(1, Math.floor(ms / 1000));
  // 显式写死 `common:` 前缀。这里的 `t` 由调用方传入，而调用方（AgentMessageBody）
  // 用的是 useTranslation(['team','common']) —— react-i18next 会把 t 绑到
  // namespaces[0]（即 'team'），于是 `execution.*` 这类只存在于 common 的 key
  // 会原样渲染成 "execution.workedForMinutes"。前缀让这个 helper 不依赖调用方绑了哪个 ns。
  if (total < 60) return t('common:execution.workedForSeconds', { seconds: total });
  return t('common:execution.workedForMinutes', {
    minutes: Math.floor(total / 60),
    seconds: total % 60,
  });
}

// ─── ProcessRun — 一段过程（思考 + 工具）的折叠行 ─────────────────────────────

/** 折叠行开头那个图标的两种形态。轮廓不同，缩到 12px 也能一眼分开。 */
export type ProcessRunState = 'running' | 'done';

/**
 * 折叠行的状态图标 —— 两种形状，而不只是换颜色：
 *
 *   进行中：转圈的弧线（品牌色）—— 「在动」；旋转由 4Hz tick 驱动，不额外产帧
 *   已完成：对勾（弱色）        —— 「办完了」
 *
 * **工具失败不再单独出一种图标**（老板 2026-09-23 明确要求）：agent 调工具踩坑是
 * 常态，失败后往往自己重试并继续，给它一个惊叹号等于把「正常干活」画成「出事故」。
 * 失败次数照旧写在文字里（见 summary.errorCount），信息没丢，只是不再抢焦点。
 *
 * 为什么不能只靠颜色：这行的小图标只有 14px 高，颜色差异在暗色主题下最容易被忽略，
 * 而且对色觉障碍用户等于没有区分；形状差异才是真正可辨的。
 */
export function ProcessRunIcon({ state }: { state: ProcessRunState }) {
  if (state === 'running') {
    return (
      <span className="animate-spin inline-flex">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
          <path d="M12 3a9 9 0 1 0 9 9" />
        </svg>
      </span>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 6.5 9.5 17 4 11.5" />
    </svg>
  );
}

/**
 * A bounded scroll surface for a group of process rows, adapted from DSH's
 * ChatGroupSeat (max-height: min(400px, 50vh)) and its edge-fade mask.
 *
 * A single turn can contain hundreds of tool rows. Letting them grow the
 * message bubble without bound pushes the actual answer off screen; instead
 * the opened group scrolls inside the bubble and fades at whichever edge has
 * more content. `ResizeObserver` is optional so SSR/jsdom tests still work.
 */
function ProcessScrollBody({ children, className = '' }: { children: ReactNode; className?: string }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ up: false, down: false });
  const updateEdges = useCallback(() => {
    const el = bodyRef.current;
    if (!el) return;
    const up = el.scrollTop > 2;
    const down = el.scrollHeight - el.scrollTop - el.clientHeight > 2;
    setEdges(prev => (prev.up === up && prev.down === down ? prev : { up, down }));
  }, []);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    updateEdges();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateEdges);
    observer?.observe(el);
    window.addEventListener('resize', updateEdges);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateEdges);
    };
  }, [updateEdges]);
  // Content can grow without the element resizing (streaming tool output).
  useEffect(() => { updateEdges(); });

  return (
    <div
      ref={bodyRef}
      onScroll={updateEdges}
      data-scroll-up={edges.up || undefined}
      data-scroll-down={edges.down || undefined}
      className={`chat-process-scroll ${className}`}
    >
      {children}
    </div>
  );
}

/**
 * DSH RunningStatus-like footer for the live turn. It replaces the old conic
 * ring around the whole bubble with one quiet, timer-updated line, so the
 * streaming state reads as the normal conversation rhythm rather than a
 * separate "active card" UI. The clock lives in this leaf, so its 1s interval
 * never re-renders the transcript.
 */
function StreamingElapsedStatus({ since }: { since?: string }) {
  const { t } = useTranslation('common');
  const startedAt = useMemo(() => {
    const parsed = since ? Date.parse(since) : NaN;
    return Number.isFinite(parsed) ? parsed : Date.now();
  }, [since]);
  const [elapsedMs, setElapsedMs] = useState(() => Math.max(0, Date.now() - startedAt));
  useEffect(() => {
    const tick = () => setElapsedMs(Math.max(0, Date.now() - startedAt));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  return (
    <div data-streaming-status="true" className="border-t border-border-default/50 pt-1.5">
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{t('status.working')}</span>
      <div className="flex items-center gap-1.5 text-[12px] leading-5 text-fg-tertiary">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-brand-400 animate-pulse" aria-hidden="true" />
        <TextShimmer active>{formatWorkedFor(elapsedMs, t)}</TextShimmer>
      </div>
    </div>
  );
}

/**
 * 一段「过程」默认收成一行，点开才展开这段过程里的思考/工具明细；
 * 再点其中某一条，才是那一条的详情（复用 ExecEntryRow 既有行为）。
 *
 * 为什么全程默认收起：流式时过程行会把气泡撑得很长，结束时又整块收掉，
 * 前后不像同一条消息。全程折叠后，气泡在「生成中」和「生成完」基本等高，
 * 信息一条没少 —— 想看随时点开。
 */
export function ProcessRun({
  entries,
  summary,
  isStreaming,
  isLastBlock,
  hideApprovalCards,
  reconnecting,
  onExpand,
}: {
  entries: ExecutionStreamEntryUI[];
  summary: ProcessRunSummary;
  /** 这条消息整体还在流式输出。 */
  isStreaming: boolean;
  /** 这是时间线上的最后一块 —— 只有它可能以「思考中」收尾。 */
  isLastBlock: boolean;
  hideApprovalCards?: boolean;
  /**
   * Fired the first time the row is opened. History pages ship a clipped trace,
   * so this is the signal to fetch the full one for that message.
   */
  onExpand?: () => void;
  /**
   * SSE 传输断了、正在自动接回（服务端其实还在跑）。
   * 此时**不能**收起「输出中」的活动反馈 —— 否则用户会以为这一轮已经结束，
   * 于是重发请求（而服务端还在生成，导致重复）。断线是传输层的事，不是回合的结束。
   */
  reconnecting?: boolean;
}) {
  const { t } = useTranslation('common');
  /**
   * 展开状态**只有一个写者：用户**（Owner 2026-10-22）。
   *
   * 这里曾经是 `userToggled ? open : (open || isStreaming)` —— 即流式期间
   * 过程块被 `isStreaming` 强制撑开。那等于给同一个状态配了两个写者：
   * 组件的 `open`，和从 props 派生的 `isStreaming`，结果由「谁后跑」决定。
   * 用户收起后还得用 `userToggled` 这种补丁去挡回派生写者（挡住的是症状）。
   *
   * 现在的规则：折叠框默认收起，**始终**收起；用户点一次才展开，再点收起。
   * 流式期间的「还活着」不需要靠展开表达 —— 收起态的标签本来就在转圈 +
   * 显示「正在执行 shell_execute…」（见下面的 running / liveLabel）。
   */
  const [open, setOpen] = useState(false);

  const rows = useMemo(
    () => filterCompletedStarts(
      entries.map(streamEntryToExecEntry).filter((e): e is ExecEntry => e !== null),
    ),
    [entries],
  );

  // 跑着的时候说「正在干什么」，跑完了说「干了多少」。
  // 「在跑」有两种：工具正在执行，或者这块以思考收尾 —— 后者说明 agent 此刻正在
  // 推理（流式思考中），同样该有活的反馈，否则气泡会看起来像卡住了。
  // 「在跑」有两种：工具真的还没结束（tool_start 没有配对的 tool_end），
  // 或者这块以思考收尾（流式思考中）—— 后者同样该有活的反馈。
  //
  // 判据故意不依赖「是不是最后一块」：待结束的工具无论落在哪一块，
  // 只要这轮还在流式，它就是在跑。只按位置判会让一个没收尾的工具显示成
  // 绿勾（已跑完），这是错的。位置只用来回答「思考是不是还在进行」——
  // 后面已经又出了正文，说明那段思考早就结束了。
  // 只要仍在流式输出且这是最后一块，就保持「输出中」的活动反馈。
// 这覆盖了「LLM 首 token 还没返回、气泡里暂时什么都没有」的空窗
// —— 否则用户会误以为 Agent 卡住。流结束（isStreaming=false）后自动收束。
// 断线重连中同样算「在跑」：服务端还在生成，只是我们的传输断了。
// 不这么算的话，气泡会在断线的一瞬间收起活动反馈，看起来像「答完了」——
// 用户就会重发请求，可服务端其实还在跑（重复劳动 + 重复气泡）。
const running = !!(isStreaming && (isLastBlock || summary.running)) || !!reconnecting;
  // 三个状态优先级：在跑 > 有失败 > 完成。跑着的时候先别急着报错（后面还会重试）。
  // 只有「在跑 / 跑完」两态：工具失败不再单独出一种图标（失败次数仍写在 label 里）。
  const state: ProcessRunState = running ? 'running' : 'done';
  const liveLabel = reconnecting
    ? t('execution.reconnecting')
    : (running && summary.runningTool
    ? t('execution.processRun.runningTool', {
        tool: t(`execution.tools.${summary.runningTool}`, { defaultValue: summary.runningTool }),
      })
    : null);

  const parts: string[] = [];
  if (summary.thinkingCount > 0) parts.push(t('execution.processRun.thinking'));
  if (summary.toolCount > 0) parts.push(t('execution.processRun.tools', { count: summary.toolCount }));
  if (summary.subagentCount > 0) parts.push(t('execution.processRun.subagents', { count: summary.subagentCount }));
  // 失败次数直接写进这一行 —— 收起状态下也该看得见「这段里有东西挂了」。
  // 但**不上色**：这一行的三种状态一律灰，靠形状（转圈 / 三角 / 对勾）和文字区分，
  // 颜色只留给「执行中」的品牌色。收起行是高频出现的安静元素，红色会把整条时间线
  // 染成警报墙，反而让人不再看它。
  if (summary.errorCount > 0) parts.push(t('execution.processRun.errors', { count: summary.errorCount }));
  // 只有拿到真实时间戳且确实超过 1 秒才显示耗时，避免出现「0.0s」这种噪音。
  if (summary.elapsedMs >= 1000) parts.push(formatDuration(summary.elapsedMs));

  const labelText = running
    ? (liveLabel ?? t('execution.thinkingEllipsis'))
    : (parts.join(' · ') || t('execution.processRun.label'));
  const stateLabel = t(`execution.processRun.state.${state}`);
  const thinkingPreview = useMemo(
    () => (running && !liveLabel ? latestThinkingPreview(entries) : ''),
    [running, liveLabel, entries],
  );

  return (
    <div className={`min-w-0${isStreaming ? ' chat-row-enter' : ''}`}>
      <button
        type="button"
        onClick={() => { setOpen(!open); if (!open) onExpand?.(); }}
        aria-expanded={open}
        data-process-state={state}
        title={labelText}
        className="group relative flex h-6 w-full items-center gap-1.5 rounded-sm text-left text-[13px] leading-6 text-fg-tertiary transition-colors hover:text-fg-secondary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand-400/50 cursor-pointer select-none"
      >
        {/* DSH-style disclosure leading: the state glyph is replaced by a
            chevron on hover (or while open) within the same 16px box. */}
        <span className="relative inline-flex h-4 w-4 shrink-0 items-center justify-center">
          <span
            aria-hidden="true"
            className={`inline-flex items-center justify-center transition-opacity duration-100 ${
              open ? 'opacity-0' : ''
            } group-hover:opacity-0 group-focus-visible:opacity-0 ${
              state === 'running' ? 'text-brand-400' : ''
            }`}
          >
            <ProcessRunIcon state={state} />
          </span>
          <svg
            aria-hidden="true"
            className={`absolute inset-0 m-auto h-3.5 w-3.5 transition-[opacity,transform] duration-100 ${
              open
                ? 'rotate-180 opacity-100'
                : 'opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100'
            }`}
            viewBox="0 0 20 20" fill="currentColor"
          >
            <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
          </svg>
        </span>
        <span className="sr-only">{stateLabel}</span>
        <span className="relative min-w-0 truncate">
          {running ? (
            liveLabel ? (
              <span className="activity-text-shimmer">{liveLabel}</span>
            ) : thinkingPreview ? (
              <span className="inline-flex max-w-full items-center gap-1 align-bottom">
                <span className="shrink-0">{t('execution.thinkingEllipsis')}</span>
                <span className="shrink-0 opacity-40">·</span>
                <TextShimmer active className="min-w-0 align-bottom" contentClassName="truncate">
                  {thinkingPreview}
                </TextShimmer>
              </span>
            ) : (
              <TextShimmer active>{t('execution.thinkingEllipsis')}</TextShimmer>
            )
          ) : (parts.length === 0
            ? labelText
            : parts.map((p, i) => (
                <span key={p + i}>
                  {i > 0 ? ' · ' : ''}{p}
                </span>
              )))}
        </span>
      </button>
      {open && (
        <ProcessScrollBody className="chat-row-reveal mt-1 mb-1 pl-[22px] pr-1">
          <div className="space-y-1 min-w-0">
            {rows.length > 0 ? rows.map((row, i) => (
              <MemoExecEntryRow key={i} entry={row} showTime={false} hideApprovalCards={hideApprovalCards} />
            )) : (
              <div className="py-1 text-[11px] text-fg-tertiary">{t('execution.noToolDetail')}</div>
            )}
          </div>
        </ProcessScrollBody>
      )}
    </div>
  );
}

/**
 * 「哪一个块还在流式」的唯一判据 —— 返回末块的 key（空 timeline → undefined）。
 *
 * 过程时间线有两条渲染路径：ProcessTimeline（任务日志）与 AgentMessageBody
 * （聊天气泡）。它们必须对「哪一块还在流式」给出同一个答案，否则同一份数据
 * 在两个界面上会不一致。旧代码一条用 index (`i === blocks.length - 1`)、
 * 一条用 key 比较 —— 两套判据并存就是分叉的种子（审计 W42-B）。收敛到这里。
 */
export function lastTimelineBlockKey(blocks: ChatTimelineBlock[]): string | undefined {
  return blocks.length > 0 ? blocks[blocks.length - 1]!.key : undefined;
}

// ─── ProcessTimeline — 一段执行记录按聊天气泡的形态渲染 ─────────────────────────
//
// 任何「agent 的执行历史」（任务执行日志、心跳/A2A 活动日志、mailbox 消息处理
// 日志）都用这一套：正文各自成段正常展示，连续的思考/工具折成一行 ProcessRun，
// 点开才是明细。以前这三种日志各写各的平铺渲染（FullExecutionLog 把每一行都摊开），
// 又长又密；统一到这里后，形态与 Team Chat 的气泡一致，也只剩一个实现。
//
// 为什么不在这里处理评论：评论只出现在任务日志里，且需要 agents/头像上下文，
// 由调用方在相邻的时间片段之间插入（见 Work.tsx 的 TaskLogTimeline）。
export function ProcessTimeline({
  entries,
  isStreaming,
  streamingText,
  className,
}: {
  entries: ExecutionStreamEntryUI[];
  /** 这一轮还在进行中（影响最后一个过程块的「输出中」反馈）。 */
  isStreaming: boolean;
  /** 仍在流式输出、尚未落进 entries 的正文（任务日志的 delta）。 */
  streamingText?: string;
  className?: string;
}) {
  const blocks = useMemo(() => groupProcessRuns(entries), [entries]);
  // 「哪个块还在流式」只有一个判据：末块的 key（key-based）。
  // 旧实现用 index 判据 `i === blocks.length - 1`，而同文件 AgentMessageBody
  // （气泡路径）用 key 比较 —— 同一语义两套判据并存会分叉（审计 W42-B）。
  // 判据收敛到纯函数 lastTimelineBlockKey，两条渲染路径共用同一个答案。
  const lastKey = lastTimelineBlockKey(blocks);

  return (
    <div className={`space-y-2 min-w-0 overflow-x-hidden ${className ?? ''}`}>
      {blocks.map(block => block.kind === 'text' ? (
        block.entry.content.trim() ? (
          // 流式稳定窗口（W8）：紧邻 live delta 的末段正文块还可能被
          // healSentenceSplits 合并 —— 轻管线；收尾后全管线补全。
          <MarkdownMessage key={block.key} content={block.entry.content} streaming={isStreaming && block.key === lastKey} />
        ) : null
      ) : (
        <ProcessRun
          key={block.key}
          entries={block.entries}
          summary={block.summary}
          isStreaming={isStreaming}
          isLastBlock={isStreaming && block.key === lastKey}
        />
      ))}
      {isStreaming && streamingText ? <MarkdownMessage content={streamingText} streaming /> : null}
    </div>
  );
}

// ─── segmentsToStreamEntries ──────────────────────────────────────────────────

export function segmentsToStreamEntries(segments: ChatMsg['segments'], agentId?: string, msgTime?: string): ExecutionStreamEntryUI[] {
  if (!segments) return [];
  const entries: ExecutionStreamEntryUI[] = [];
  let seq = 0;
  const aid = agentId ?? '';

  const baseMs = msgTime ? new Date(msgTime).getTime() : Date.now();
  let cursorMs = baseMs;
  const hasRealTimestamps = segments.some(s => s.createdAt);

  const getTimestamp = (seg: MsgSegment): string => {
    if (seg.createdAt) return seg.createdAt;
    if (hasRealTimestamps) return new Date(cursorMs).toISOString();
    const ts = new Date(cursorMs).toISOString();
    if (seg.type === 'tool' && seg.durationMs) {
      cursorMs += seg.durationMs;
    } else {
      cursorMs += 1000;
    }
    return ts;
  };

  let insideThink = false;
  let thinkBuf = '';
  // 身份锚（W8/RI-11）：entry id = `cseg_${锚段下标}${角色}`（t=正文 k=思考 s/e=工具起/止）。
  // 为什么不用发射计数器 seq：seq 每次重建都重排，tool_end 中段插入会把后续 id 全部
  // 平移 —— 块 key 跟着漂，ProcessRun 每次工具完成都重挂载丢展开态。segments 数组
  // 流式期 append-only（新段只落尾部），「段下标 + 角色」才是跨重建稳定的身份。
  let thinkAnchor = -1; // 当前思考段首条 segment 的下标
  let textAnchor = -1;  // 当前正文段首条 segment 的下标
  let currentSegIdx = 0;
  let textBuf = '';
  let currentSegTimestamp = '';

  const emitThinking = () => {
    const t = thinkBuf.trim();
    if (t) {
      const last = entries[entries.length - 1];
      // Merge adjacent thinking into one block so repeated reasoning segments do
      // not print multiple「思考中」headings — content stays chronological.
      if (last && last.type === 'text' && last.metadata?.isThinking) {
        last.content += (last.content ? '\n\n' : '') + t;
      } else {
        entries.push({
          id: `cseg_${thinkAnchor >= 0 ? thinkAnchor : seq}k`, sourceType: 'chat', sourceId: '', agentId: aid,
          seq: seq++, type: 'text', content: t, createdAt: currentSegTimestamp,
          metadata: { isThinking: true },
        });
      }
    }
    thinkBuf = '';
    thinkAnchor = -1;
  };

  const emitText = () => {
    const raw = textBuf;
    const t = raw.trim();
    if (t) {
      // 原始分段首尾的空白/换行是「这句话是不是被过程行从中间切开」的唯一证据，
      // 而 `trim()` 会把它抹掉。所以先记账，交给 healSentenceSplits 判断：
      //   paragraphBreak —— 原文自己就是另起一段（以空行开头）
      //   paragraphAfter —— 原文以空行收尾（这句说完了）
      //   trailingSpace / leadingSpace —— 原文这里**本来有空白**，拼接时要补回来
      // 反过来说：两个 flag 都没有 ⇒ 原文此处紧挨着，拼接绝不能凭空插空格。
      const gaps: Record<string, boolean> = {};
      if (/^\s*\n/.test(raw)) gaps.paragraphBreak = true;
      if (/\n\s*\n\s*$/.test(raw)) gaps.paragraphAfter = true;
      if (/\s$/.test(raw)) gaps.trailingSpace = true;
      if (/^\s/.test(raw)) gaps.leadingSpace = true;
      entries.push({
        id: `cseg_${textAnchor >= 0 ? textAnchor : seq}t`, sourceType: 'chat', sourceId: '', agentId: aid,
        seq: seq++, type: 'text', content: t, createdAt: currentSegTimestamp,
        ...(Object.keys(gaps).length > 0 ? { metadata: gaps } : {}),
      });
    }
    textBuf = '';
    textAnchor = -1;
  };

  // 正文入缓冲的唯一入口：首个非空 chunk 落下本段身份锚（所属 segment 下标），
  // 同段后续 chunk 不改锚 —— 一段正文无论被切成多少 delta，身份都是它的第一段。
  const feedText = (chunk: string) => {
    if (!textBuf && chunk) textAnchor = currentSegIdx;
    textBuf += chunk;
  };

  const OPEN_TAG = '<think>';
  const CLOSE_TAG = '</think>';

  const processText = (content: string) => {
    // Structured `seg.thinking` already carries reasoning — the inline tag scan
    // below is ONLY a compatibility fallback for legacy content that still
    // embeds markers. It strips the marker but never emits a second thinking
    // row (prevents duplicate「思考中」headings when the body mentions
    // "thinking"/"response" mid-sentence). Local state only — a stray unclosed
    // marker must not swallow the next segment's text.
    let pos = 0;
    let inLegacyThink = false;
    while (pos < content.length) {
      if (inLegacyThink) {
        const closeIdx = content.indexOf(CLOSE_TAG, pos);
        if (closeIdx === -1) {
          pos = content.length;
        } else {
          inLegacyThink = false;
          pos = closeIdx + CLOSE_TAG.length;
        }
      } else {
        const openIdx = content.indexOf(OPEN_TAG, pos);
        if (openIdx === -1) {
          feedText(content.slice(pos));
          pos = content.length;
        } else {
          feedText(content.slice(pos, openIdx));
          inLegacyThink = true;
          pos = openIdx + OPEN_TAG.length;
        }
      }
    }
  };

  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const seg = segments[segIdx]!;
    currentSegIdx = segIdx;
    currentSegTimestamp = getTimestamp(seg);

    if (seg.type === 'tool') {
      if (!insideThink) emitText();

      const toolStartTs = seg.createdAt && seg.durationMs
        ? new Date(new Date(seg.createdAt).getTime() - seg.durationMs).toISOString()
        : currentSegTimestamp;

      entries.push({
        id: `cseg_${currentSegIdx}s`, sourceType: 'chat', sourceId: '', agentId: aid,
        seq: seq++, type: 'tool_start', content: seg.tool,
        metadata: {
          arguments: seg.args,
          // Live spawn_* rows need nested progress while still running — tool_end
          // is not emitted until the sub-agent finishes (can be minutes).
          ...(seg.status === 'running' && seg.subagentLogs?.length ? { subagentLogs: seg.subagentLogs } : {}),
        },
        createdAt: toolStartTs,
      });
      if (seg.status !== 'running') {
        entries.push({
          id: `cseg_${currentSegIdx}e`, sourceType: 'chat', sourceId: '', agentId: aid,
          seq: seq++, type: 'tool_end', content: seg.tool,
          metadata: {
            arguments: seg.args, result: seg.result, error: seg.error, durationMs: seg.durationMs,
            success: seg.status !== 'error',
            ...(seg.subagentLogs?.length ? { subagentLogs: seg.subagentLogs } : {}),
          },
          createdAt: currentSegTimestamp,
        });
      }
    } else {
      if (seg.thinking) {
        if (!insideThink) emitText();
        if (!thinkBuf) thinkAnchor = currentSegIdx;
        thinkBuf += seg.thinking;
        emitThinking();
      }
      // notify_context is agent-internal; never surface it in the execution timeline.
      processText(stripNotifyContext(seg.content).cleaned);
    }
  }

  if (insideThink) {
    emitThinking();
  }
  // Always flush remaining plain text — even after a legacy unclosed marker,
  // the tail must not be dropped (the marker branch never feeds thinkBuf).
  emitText();
  // 最后一道：把被过程行切成两半的句子接回去（顺序、过程行都保留，见 healSentenceSplits）。
  return healSentenceSplits(entries);
}

// ─── AgentMessageBody ─────────────────────────────────────────────────────────

export const AgentMessageBody = memo(function AgentMessageBody({
  msg, isStreaming, liveActivities,
  onMentionClick,
  knownNames,
}: {
  msg: ChatMsg;
  isStreaming: boolean;
  liveActivities: ActivityStep[];
  onMentionClick?: (name: string, event: ReactMouseEvent) => void;
  knownNames?: string[];
}) {
  const { t } = useTranslation(['team', 'common']);
  const isStopped = msg.isStopped;
  // 「这条系统注释归谁渲染」只能有一个答案。以前它有两个渲染点：正文兜底
  // （MarkdownMessage，链接会开内嵌右侧栏）和气泡底部的 ended-early 注释
  // （纯 <span>，链接是死文本）—— 同一句话在用户眼里可以是可点、不可以点，
  // 点下去还能去两个不同的地方。这里先用一个判据定归属，两处都读它。
  const isErrorNotice = isErrorNoticeMessage(msg);
  // 这句系统注释的**唯一**文本：每次展示都从 provider 原文重新生成。
  // DB 里存的只有原文（`errorRaw`），所以「出错当场」与「翻页回来从历史重建」
  // 得到的是同一句话 —— 以前后者直接拿 content 当文本，于是“余额不足 + 可点链接”
  // 刷新后回退成 `CU_EXCEEDED: Credits exhausted…`，链接也没了。
  const noticeText = useMemo(() => {
    if (!isErrorNotice) return '';
    // 只有**provider 报错**才重生成；系统提示（如“agent 已停止，消息未投递”）
    // 本身就是人话，包进 aiGeneric 反而变差。
    const fromRaw = msg.errorRaw && isProviderErrorText(msg.errorRaw)
      ? friendlyAgentError(msg.errorRaw, t)
      : '';
    return (fromRaw || msg.text || '').replace(/^⚠\s*/, '');
  }, [isErrorNotice, msg.errorRaw, msg.text, t]);
  // 过程（思考/工具）默认折成一行，流式中和结束后**同一套结构** ——
  // 展开状态由每个过程块自己持有（见 ProcessRun）。
  // 这轮结束后，最终结果之前的一切还会再整体折进顶部一行
  // （见 collapsibleBlockCount），这里持的就是那一行的展开开关。
  const [showFullHistory, setShowFullHistory] = useState(false);

  // History pages ship a LEAN trace (tool results/args/thinking clipped) because
  // the full trace is ~44x the prose. The collapsed bubble renders from the lean
  // view; the first expand fetches the untouched original exactly once.
  const [detailSegments, setDetailSegments] = useState<MsgSegment[] | null>(null);
  const detailRequested = useRef(false);
  const requestDetail = useCallback(() => {
    if (!msg.needsDetail || !msg.sessionId || detailRequested.current) return;
    detailRequested.current = true;
    api.sessions.getMessageDetail(msg.sessionId, msg.id)
      .then(({ message }) => {
        const stored = message.metadata?.segments;
        if (stored?.length) setDetailSegments(storedSegmentsToMsgSegments(stored));
      })
      .catch(() => { /* keep rendering the lean view */ });
  }, [msg.needsDetail, msg.sessionId, msg.id]);

  useEffect(() => {
    if (showFullHistory) requestDetail();
  }, [showFullHistory, requestDetail]);

  const segments = detailSegments ?? msg.segments;

  // segments 重算的依赖必须是**段内容本身**，而不是「段数 + 末段长度」。
  // 旧 key 只看末段 → 中段工具 tool_end / 中段思考或 liveOutput 增长 / 中段被
  // 快照替换时都不触发重算，卡片永远停在「正在执行…」（审计 W42-B）。
  // 签名纯函数在 ChatHelpers（segmentsSignature），可独立单测；段不变时签名
  // 稳定，memo 仍然生效（不会退化成每次渲染都重算）。
  const segSignature = segmentsSignature(segments);
  const streamEntries = useMemo(
    () => segments && segments.length > 0 ? segmentsToStreamEntries(segments, msg.agentId, msg.rawCreatedAt) : [],
    [segSignature, msg.agentId, msg.rawCreatedAt], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const committed = msg.committedSegments;
  const commitSignature = segmentsSignature(committed);
  // While streaming, live `segments` (incl. thinking_delta) are the source of truth.
  // Preferring committedSegments here hid in-flight thinking after the first tool/commit.
  const fullLogEntries = useMemo(
    () => {
      if (isStreaming) return streamEntries;
      if (committed && committed.length > 0) {
        return segmentsToStreamEntries(committed, msg.agentId, msg.rawCreatedAt);
      }
      return streamEntries;
    },
    [isStreaming, commitSignature, msg.agentId, msg.rawCreatedAt, streamEntries], // eslint-disable-line react-hooks/exhaustive-deps
  );

  if (segments !== undefined && segments.length > 0) {
    // ⚠ 文本段是**系统注释的原文**，不是 agent 说的话：它统一由 noticeText 渲染。
    // 当正文会把它（连同原话里的死链）重复画一遍，而历史行里存的恰好就是这份原文。
    const isNoticeSegment = (s: MsgSegment) => s.type === 'text' && s.content.startsWith('⚠');
    const textSegments = segments.filter((s): s is Extract<MsgSegment, { type: 'text' }> => s.type === 'text' && !isNoticeSegment(s));
    // Live segments are the source of truth while streaming too. Gating this on
    // `!isStreaming` left every tool-less reply with an EMPTY bubble mid-stream
    // (the answer only appeared once the turn ended), while tool-using replies
    // looked fine because they render through FullExecutionLog instead.
    const allText = textSegments.map(s => s.content).join('');
    // W42-3：去标记正则只有 lib/messageMarkup.ts 一份（stripModelMarkup）。这里曾内联
    // 第二份正则链，而 legacyText 又是第三份——两份已经漂移（内联链多了 notify_context
    // 剥离）。同一语义不允许三处各写一遍。
    const segmentText = allText ? (stripModelMarkup(allText) || null) : null;
    // 正文只来自正文分段；正文只存在于 msg.text 的历史消息走第二兜底。
    // 不再拿「思考内容」当正文兜底：过程行现在默认折叠但**始终在**，气泡不会空，
    // 再把 reasoning 当正文渲染一遍只会让同一段内容在气泡里出现两次。
    const displayText = segmentText || (isErrorNotice ? null : (msg.text ? (stripModelMarkup(msg.text) || null) : null));
    // 时间线切成「正文块 / 过程块」：过程块（思考 + 工具）默认折成一行，
    // 顺序完全不动（思考 → 正文 → 执行 → 思考），只是每段过程收起。
    const proseEntries = isErrorNotice
      ? fullLogEntries.filter(e => !(e.type === 'text' && e.content.startsWith('⚠')))
      : fullLogEntries;
    const blocks = groupProcessRuns(proseEntries);
    // 与 ProcessTimeline 同一个判据来源：末块的 key（key-based，非下标）。
    const lastTimelineKey = lastTimelineBlockKey(blocks);
    const hasTextBlock = blocks.some(b => b.kind === 'text');
    // 「气泡里渲染哪些块」全在 `visibleTimelineBlocks` 里定（单一执行点）。
    // 关键不变式：**一个气泡最多一行过程** —— 曾经这里流式期间一块不折，
    // 于是「思考→工具→思考→工具」把气泡拉成一列折叠行（老板 2026-10-18 截图）。
    // 中断/异常结束的回合不折叠 —— 见 visibleTimelineBlocks 的说明。
    const interrupted = !!(isStopped || msg.isError);
    // 注释的落点只有一个判据：**气泡里有正文吗**。
    //   有正文 → 原因跟在正文下面一行；没正文 → 原因本身就是气泡内容。
    // 两处都读 hasTextBlock，所以同一句话永远只出现一次。
    const timeline = visibleTimelineBlocks(blocks, {
      isStreaming,
      interrupted,
      expanded: showFullHistory,
    });
    const showWorkedSummary = timeline.foldableCount > 0;
    const workedLabel = formatWorkedFor(entriesElapsedMs(fullLogEntries), t);
    // DSH opens the finished turn's process as a bounded scroll group: the
    // final answer stays below the fold and stays fully readable, while the
    // history (which can hold hundreds of tool rows) scrolls inside a cap.
    const splitHistory = showFullHistory && !isStreaming && !interrupted && timeline.foldableCount > 0;
    const historyBlocks = splitHistory ? blocks.slice(0, timeline.foldableCount) : [];
    const visibleBlocks = splitHistory ? blocks.slice(timeline.foldableCount) : timeline.blocks;

    // Collect approval cards once for the bubble footer. The timeline hides its
    // mid-row copies via hideApprovalCards so the same card is not shown twice.
    const inlineCards: Array<{ key: string } & ({ kind: 'task'; info: TaskApprovalInfo } | { kind: 'req'; info: RequirementApprovalInfo })> = [];
    for (const seg of segments) {
      if (seg.type !== 'tool') continue;
      const ta = parseTaskApprovalFromResult(seg.tool, seg.result);
      if (ta) { inlineCards.push({ key: `task-${ta.taskId}`, kind: 'task', info: ta }); continue; }
      const ra = parseRequirementApprovalFromResult(seg.tool, seg.result);
      if (ra) { inlineCards.push({ key: `req-${ra.requirementId}`, kind: 'req', info: ra }); }
    }

    const renderTimelineBlock = (block: ChatTimelineBlock) => (
      block.kind === 'text' ? (
        <MarkdownMessage
          key={block.key}
          content={block.entry.content}
          onMentionClick={onMentionClick}
          knownNames={knownNames}
          // 流式稳定窗口（W8）：与 ProcessRun 的 isLastBlock 同款身份判据 ——
          // 只有全局末块（紧邻 live delta）走轻管线，收尾后补全。
          streaming={isStreaming && block.key === lastTimelineKey}
        />
      ) : (
        <ProcessRun
          key={block.key}
          entries={block.entries}
          summary={block.summary}
          isStreaming={isStreaming}
          // 按**整条时间线**判「是不是最后一块」：过滤/切片后的下标已经不是全局位置，
          // 所以用块的 key（entry 身份：`proc_<首条 id>` / `text_<entry id>`，全局唯一）
          // 比身份，而不是比下标。判据与 ProcessTimeline 同源（lastTimelineBlockKey）。
          isLastBlock={block.key === lastTimelineKey}
          hideApprovalCards
          reconnecting={!!msg.reconnecting}
          onExpand={requestDetail}
        />
      )
    );

    return (
      <div className="space-y-2 min-h-[1em] min-w-0 overflow-x-hidden">
        {/* 按时间顺序渲染：正文块 = 正文本身；过程块 = 折叠起来的思考/工具。
            顺序完全不重排，所以「思考 → 正文 → 执行 → 思考」照样看得见。 */}
        {/* 顶部一行：这轮干了多久，点开回到完整时间线。默认收起 ——
            气泡只在「已工作 N 秒」与最终结论之间。 */}
        {showWorkedSummary && (
          <button
            type="button"
            onClick={() => setShowFullHistory(v => !v)}
            aria-expanded={showFullHistory}
            data-worked-summary="true"
            title={workedLabel}
            className="group flex w-full items-center gap-1.5 border-b border-border-default/50 pb-1.5 text-left text-[13px] leading-6 text-fg-tertiary transition-colors hover:text-fg-secondary cursor-pointer select-none"
          >
            <span className="relative min-w-0 truncate">{workedLabel}</span>
            <svg
              className={`h-3.5 w-3.5 shrink-0 transition-transform duration-100 ${showFullHistory ? 'rotate-180' : ''}`}
              viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"
            >
              <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
            </svg>
          </button>
        )}

        {splitHistory && (
          <ProcessScrollBody className="min-w-0">
            <div className="space-y-2 min-w-0">
              {historyBlocks.map(renderTimelineBlock)}
            </div>
          </ProcessScrollBody>
        )}

        {visibleBlocks.map(renderTimelineBlock)}

        {/* 刚开流、还没有任何 segment —— 别留一个空气泡。 */}
        {blocks.length === 0 && isStreaming && (
          <ActivityIndicator activities={liveActivities} isActive />
        )}

        {/* 系统注释（错误/告警）：文本由 errorRaw 重新生成，气泡里只出现一次。
            不走 Markdown —— Markdown 里的外链会开内嵌右侧栏，而「去充值」必须在
            系统浏览器里带着用户自己的登录态完成。 */}
        {!hasTextBlock && isErrorNotice && noticeText && (
          <div className="text-[13px] text-fg-tertiary leading-relaxed whitespace-pre-wrap">
            <LinkifiedText text={noticeText} />
          </div>
        )}
        {!hasTextBlock && !isErrorNotice && displayText && (
          <MarkdownMessage content={displayText} onMentionClick={onMentionClick} knownNames={knownNames} streaming={isStreaming} />
        )}

        {inlineCards.map(c => c.kind === 'task'
          ? <TaskApprovalCard key={c.key} info={c.info} />
          : <RequirementApprovalCard key={c.key} info={c.info} />
        )}

        {!isStreaming && !displayText && blocks.length === 0 && inlineCards.length === 0 && !isStopped && msg.emptyReply === true && (
          <div className="flex items-start gap-1.5 text-[13px] text-fg-tertiary leading-relaxed">
            <span>{t('page.emptyReply')}</span>
          </div>
        )}

        {/* Abnormally finished turn → a quiet annotation, never a red warning.
            The reason is a SYSTEM note (kept out of `segments`), so this still shows
            when the timeline only captured tool rows before the stream died. */}
        {!isStreaming && hasTextBlock && noticeText && (
          <div className="flex items-start gap-1.5 mt-2 text-[11px] text-fg-tertiary leading-relaxed">
            <svg
              className="w-3 h-3 mt-0.5 shrink-0" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="2" aria-hidden="true"
            >
              <circle cx="12" cy="12" r="9" />
              <path d="M12 8v4.5M12 16h.01" strokeLinecap="round" />
            </svg>
            <span className="min-w-0">
              <span className="text-fg-secondary">{t('page.endedEarly')}</span>
              <span className="mx-1">·</span>
              <span><LinkifiedText text={noticeText} /></span>
            </span>
          </div>
        )}

        {/* 错误气泡底部的一键反馈入口：把 provider 原文、模型、时间、版本带进
            反馈草稿，用户不用再把报错复制一遍。只有错误消息才渲染。 */}
        {!isStreaming && isErrorNotice && msg.text && (
          <ErrorFeedbackButton msg={msg} />
        )}

        {isStreaming && <StreamingElapsedStatus since={msg.rawCreatedAt} />}

        {isStopped && (
          <div className="flex items-center gap-1.5 mt-1.5 text-[11px] text-fg-tertiary">
            <svg className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="2" /></svg>
            <span>{t('page.stopped')}</span>
          </div>
        )}
      </div>
    );
  }

  const hasActivities = (msg.activities?.length ?? 0) > 0;
  // W42-3：与 segment 路径共用 stripModelMarkup（单一实现）。旧内联链漏了
  // notify_context 剥离——历史消息的 agent 内部注释会漏成正文。
  const legacyText = msg.text ? stripModelMarkup(msg.text) : '';
  return (
    <>
      {(isStreaming || hasActivities) && (
        <ActivityIndicator
          activities={isStreaming ? liveActivities : (msg.activities ?? [])}
          isActive={isStreaming}
          persistent={!isStreaming && hasActivities}
        />
      )}
      {legacyText
        ? (isErrorNoticeMessage(msg)
          ? <p className="text-[13px] text-fg-tertiary leading-relaxed whitespace-pre-wrap"><LinkifiedText text={noticeText || legacyText.replace(/^⚠\s*/, '')} /></p>
          : <MarkdownMessage content={stripModelMarkup(legacyText)} onMentionClick={onMentionClick} knownNames={knownNames} />)
        : null}
      {!isStreaming && !legacyText && !hasActivities && !isStopped && msg.sender === 'agent' && msg.emptyReply === true && (
        <div className="flex items-start gap-1.5 text-[13px] text-fg-tertiary leading-relaxed">
          <span>{t('page.emptyReply')}</span>
        </div>
      )}
      {isStreaming && <StreamingElapsedStatus since={msg.rawCreatedAt} />}
      {isStopped && (
        <div className="flex items-center gap-1.5 mt-1.5 text-[11px] text-fg-tertiary">
          <svg className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="2" /></svg>
          <span>{t('page.stopped')}</span>
        </div>
      )}
    </>
  );
});
