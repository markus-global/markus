import type { AgentWaitSummary } from '../api.ts';

/**
 * R9-3 — the ONE presentation derivation for a wait.
 *
 * The user's question is "it says it is waiting — is it alive, and when will it
 * come back?". Two rules make the answer trustworthy:
 *
 *  1. **The deadline is the backend's.** `expiresAt` is echoed verbatim and only
 *     *formatted* for display (`formatWaitDeadline`). No countdown, no
 *     client-side arithmetic — a second derivation of the same deadline would
 *     drift from the record and break the "same source" contract.
 *  2. **An unbounded wait is never dressed as rest.** `unbounded` comes straight
 *     from the record; it maps to the danger tone and the explicit
 *     "无限期等待" label. The failure mode this whole requirement exists to kill
 *     is exactly "it says waiting and then silently never returns", so the UI
 *     must make that case louder, never quieter.
 */

export type AgentWaitKind = 'bounded' | 'unbounded';

export interface AgentWaitPresentation {
  /** Test-visible kind — `data-agent-wait` on the badge. */
  kind: AgentWaitKind;
  tone: 'waiting' | 'danger';
  /** i18n key under `common:` for the one-line eye-layer label. */
  labelKey: string;
  /** Absolute deadline straight from the backend (`null` when unbounded). */
  expiresAt: string | null;
  /** Local-time rendering of `expiresAt` — formatting only. */
  deadlineLabel?: string;
  /** The agent's own words, verbatim (never parsed). */
  note?: string;
  /** i18n key describing the structured condition. */
  conditionKey: string;
  /** Interpolation params for `conditionKey` (e.g. the mailbox item type). */
  conditionParams?: Record<string, unknown>;
}

const CONDITION_KEYS: Record<string, string> = {
  'mailbox-any': 'common:agentWait.conditionMailboxAny',
  'mailbox-type': 'common:agentWait.conditionMailboxType',
  'deadline-only': 'common:agentWait.conditionDeadlineOnly',
};

/** Format an absolute ISO deadline for display. Formatting only — no arithmetic. */
export function formatWaitDeadline(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(d);
}

/**
 * `null` when the agent is not waiting. Unbounded wins over any stray deadline
 * value: a record that carries no (or a corrupt) deadline must render as the
 * loud case, never as a plausible-looking time.
 */
export function waitPresentation(
  wait: AgentWaitSummary | null | undefined,
): AgentWaitPresentation | null {
  if (!wait) return null;
  const unbounded = wait.unbounded === true || wait.expiresAt === null;
  const kind = wait.condition?.kind ?? '';
  const conditionKey = CONDITION_KEYS[kind] ?? CONDITION_KEYS['deadline-only']!;
  const conditionParams: Record<string, unknown> | undefined =
    kind === 'mailbox-type' && wait.condition && 'sourceType' in wait.condition
      ? { sourceType: wait.condition.sourceType }
      : undefined;
  return {
    kind: unbounded ? 'unbounded' : 'bounded',
    tone: unbounded ? 'danger' : 'waiting',
    labelKey: unbounded ? 'common:agentWait.unbounded' : 'common:agentWait.bounded',
    expiresAt: unbounded ? null : wait.expiresAt,
    deadlineLabel: unbounded || !wait.expiresAt ? undefined : formatWaitDeadline(wait.expiresAt),
    note: wait.note,
    conditionKey,
    conditionParams,
  };
}

/**
 * The one-line eye-layer sentence ("在等什么 + 最迟什么时候回来"). Shared by the
 * badge and by any status row that renders text instead of a chip, so both read
 * from a single derivation.
 */
export function waitLabel(
  p: AgentWaitPresentation,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const what = p.note ?? t(p.conditionKey, p.conditionParams);
  if (p.kind === 'unbounded') return t('common:agentWait.unbounded', { what });
  return t('common:agentWait.bounded', { what, time: p.deadlineLabel ?? '' });
}
