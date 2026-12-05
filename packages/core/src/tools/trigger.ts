import type { AgentToolHandler } from '../agent.js';
import type { SubscribeResult, Subscription, WakeCondition } from '../trigger.js';

/**
 * `rest(wakeOn)` — end the turn and be woken by the real event (C8-C).
 *
 * The tool is a *statement of intent*, not a sleep: it registers which event the agent
 * is waiting for, returns immediately, and the agent ends its turn. When that event
 * arrives the registry matches it and the agent is woken through the normal path. There
 * is no polling loop and no timer per wait — see `packages/core/src/trigger.ts` for why.
 *
 * Tool contract (deliberately machine-readable — the caller must be able to see WHAT it
 * is waiting for, unlike a plain "sleep"):
 *   { status: 'resting', subscriptionId, wakeOn, expiresAt, note }
 */
export interface TriggerToolContext {
  agentId: string;
  /** `wakeOn` optional: a wait with no condition is woken by its deadline alone. */
  rest(input: { wakeOn?: WakeCondition; note?: string; timeoutMs?: number }): SubscribeResult;
  list(): Subscription[];
  cancel(id: string): boolean;
}

function parseWakeOn(raw: unknown): WakeCondition | undefined | { error: string } {
  // 没有条件 = 只有 deadline 叫醒（`timeoutMs`，缺省 8h 窗口）。
  // 这不只是容错：loop 收尾兜底就是这种形状，agent 也应当能说「过 3 小时回来看看」
  // 而不必编一个永远不会命中的条件（历史实测：编 `mailbox-any` 导致 20/20 空转唤醒）。
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object') {
    return { error: 'wakeOn must be omitted, or an object: { kind: "mailbox-type", sourceType } or { kind: "mailbox-any" }' };
  }
  const obj = raw as Record<string, unknown>;
  const kind = obj['kind'];
  if (kind === 'mailbox-any') return { kind: 'mailbox-any' };
  if (kind === 'mailbox-type') {
    const sourceType = obj['sourceType'];
    if (typeof sourceType !== 'string' || sourceType.length === 0) {
      return { error: 'wakeOn.sourceType is required for kind="mailbox-type"' };
    }
    return { kind: 'mailbox-type', sourceType: sourceType as WakeCondition extends { kind: 'mailbox-type'; sourceType: infer T } ? T : never };
  }
  return { error: 'wakeOn.kind must be "mailbox-type" or "mailbox-any"' };
}

export function createTriggerTools(ctx: TriggerToolContext): AgentToolHandler[] {
  return [
    {
      name: 'rest',
      description:
        'Declare the external event you are waiting for, then end your turn. You will be woken by the real event — ' +
        'this does not poll, sleep or occupy a timer. Use it instead of repeatedly checking a queue. ' +
        'The wait always has a deadline wake: with `wakeOn` you come back when that signal arrives *or* at the ' +
        'deadline; without `wakeOn` you come back at the deadline only. There is no "wait forever": every wait ' +
        'expires. Calling `rest` again replaces your previous wait — you can only have one at a time.',
      inputSchema: {
        type: 'object',
        properties: {
          wakeOn: {
            type: 'object',
            description: 'Optional. The event that should wake you early; omit to be woken by the deadline alone.',
            properties: {
              kind: { type: 'string', enum: ['mailbox-type', 'mailbox-any'] },
              sourceType: {
                type: 'string',
                description: 'Mailbox item type to wait for (when kind="mailbox-type"), e.g. "human_chat", "task_status_update".',
              },
            },
            required: ['kind'],
          },
          note: { type: 'string', description: 'Why you are waiting — shown when the wait fires or expires.' },
          timeoutMs: {
            type: 'number',
            description: 'Optional lifetime in milliseconds; omit for the default window (8h). '
              + 'An unusable value (0, negative, non-finite) falls back to that default window and a value above 30 days is capped — '
              + 'a wait always has a deadline, so `rest` never fails.',
          },
        },
        required: [],
      },
      async execute(args: Record<string, unknown>): Promise<string> {
        const parsed = parseWakeOn(args['wakeOn']);
        if (parsed && 'error' in parsed) {
          return JSON.stringify({ status: 'error', error: parsed.error });
        }
        const note = typeof args['note'] === 'string' ? args['note'] : undefined;
        const timeoutMs = typeof args['timeoutMs'] === 'number' ? args['timeoutMs'] : undefined;
        let result: SubscribeResult;
        try {
          result = ctx.rest({ wakeOn: parsed, note, timeoutMs });
        } catch (err) {
          // Not a lifetime problem (those are clamped) — an unexpected failure must not be
          // reported as "resting".
          return JSON.stringify({
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          });
        }
        const sub = result.subscription;
        return JSON.stringify({
          status: 'resting',
          subscriptionId: sub.id,
          wakeOn: sub.wakeOn,
          expiresAt: new Date(sub.expiresAt).toISOString(),
          note: sub.note ?? null,
          ...(result.clamped ? { clamped: result.clamped } : {}),
          hint: 'End your turn now. You will be woken when the event arrives; nothing is polled in the meantime.',
        });
      },
    },
    {
      name: 'list_waits',
      description: 'List the events you are currently waiting for (read-only).',
      inputSchema: { type: 'object', properties: {} },
      async execute(): Promise<string> {
        return JSON.stringify({
          status: 'ok',
          waits: ctx.list().map(s => ({
            subscriptionId: s.id,
            wakeOn: s.wakeOn,
            note: s.note ?? null,
            expiresAt: new Date(s.expiresAt).toISOString(),
          })),
        });
      },
    },
    {
      name: 'cancel_wait',
      description: 'Stop waiting for a previously declared event.',
      inputSchema: {
        type: 'object',
        properties: { subscriptionId: { type: 'string' } },
        required: ['subscriptionId'],
      },
      async execute(args: Record<string, unknown>): Promise<string> {
        const id = String(args['subscriptionId'] ?? '');
        const removed = ctx.cancel(id);
        return JSON.stringify({ status: removed ? 'cancelled' : 'not_found', subscriptionId: id });
      },
    },
  ];
}
