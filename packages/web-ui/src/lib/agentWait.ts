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
  /** Raw wake source (mailbox item type) when the record names one. */
  sourceType?: string;
}

/**
 * Owner 12-22 第二轮：「等人类对话消息？这不是废话吗」——`human_chat` 是**每个**
 * 休息中 agent 的默认订阅条件，原样打印是废话；待命面（header 状态 + MindTab
 * STANDBY 行）已经覆盖它。具名唤醒源翻成人类话，未知源回退到原始插值。
 */
export const WAIT_SOURCE_KEYS: Record<string, string> = {
  human_chat: 'common:agentWait.srcHumanChat',
  a2a_message: 'common:agentWait.srcA2aMessage',
  task_status_update: 'common:agentWait.srcTaskStatusUpdate',
  heartbeat: 'common:agentWait.srcHeartbeat',
  review_request: 'common:agentWait.srcReviewRequest',
  mention: 'common:agentWait.srcMention',
  system_event: 'common:agentWait.srcSystemEvent',
  callback_result: 'common:agentWait.srcCallbackResult',
};

/** 条件句的唯一解析器：已知源 → 人类话键；未知源 → 原始插值；无源 → 仅截止句。 */
export function waitConditionSentence(sourceType?: string): { key: string; params?: Record<string, unknown> } {
  const known = sourceType ? WAIT_SOURCE_KEYS[sourceType] : undefined;
  if (known) return { key: known };
  if (sourceType) return { key: 'common:agentWait.conditionMailboxType', params: { sourceType } };
  return { key: 'common:agentWait.conditionDeadlineOnly' };
}

/**
 * 只显示有具体意义的等待：`human_chat` + 有截止 = 默认待命 → 隐藏；
 * 其余具名源（任务状态 / 心跳 / 评审…）与仅截止等待回答「具体等什么 / 何时回来」；
 * 无限期等待无论源是什么都保持红色响亮（契约：never dress it as rest）。
 */
export function isConcreteWait(p: AgentWaitPresentation): boolean {
  if (p.kind === 'unbounded') return true;
  return p.sourceType !== 'human_chat';
}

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
  // One condition shape ⇒ one question, no lookup table: is a mailbox item type named?
  // No (null / unreadable) ⇒ the deadline-only sentence. The per-`kind` key table existed
  // only to hold the deleted catch-all, so it went with it.
  const sourceType = wait.condition?.sourceType;
  const sentence = waitConditionSentence(sourceType);
  return {
    kind: unbounded ? 'unbounded' : 'bounded',
    tone: unbounded ? 'danger' : 'waiting',
    labelKey: unbounded ? 'common:agentWait.unbounded' : 'common:agentWait.bounded',
    expiresAt: unbounded ? null : wait.expiresAt,
    deadlineLabel: unbounded || !wait.expiresAt ? undefined : formatWaitDeadline(wait.expiresAt),
    note: wait.note,
    conditionKey: sentence.key,
    conditionParams: sentence.params,
    sourceType,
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
