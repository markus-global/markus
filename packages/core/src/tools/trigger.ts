import type { AgentToolHandler } from '../agent.js';
import { normalizeWakeCondition, type SubscribeResult, type Subscription, type WakeCondition } from '../trigger.js';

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
 *   { status: 'resting', subscriptionId, wakeOn, expiresAt, note, wakeOnIgnored? }
 */
export interface TriggerToolContext {
  agentId: string;
  /** `wakeOn` optional: a wait with no condition is woken by its deadline alone. */
  rest(input: { wakeOn?: WakeCondition; note?: string; timeoutMs?: number }): SubscribeResult;
  list(): Subscription[];
  cancel(id: string): boolean;
}

/**
 * `wakeOn` in, one condition (or none) out — and **never an error**.
 *
 * Two shapes mean the same thing and both are honest:
 *   · `{ sourceType: 'human_chat' }` (any object naming a non-empty sourceType) →
 *     wake me when that mailbox item type arrives, OR at the deadline;
 *   · anything else — omitted, `{}`, `{ kind: 'mailbox-any' }` (a variant this build no
 *     longer has), a non-object, a bad type → a **deadline-only** wait: nothing matches it
 *     early, the deadline wakes the agent. Reported back as `wakeOnIgnored` so the caller
 *     sees that its condition was not understood instead of believing it was.
 *
 * There is nothing to fall back to but "come back at the deadline": rejecting the call
 * would hand the failure back to the agent, which then ends its turn with **no wait at
 * all** — the silent death `rest` exists to remove. (History: forcing a fake condition
 * produced the opposite disease — a pure tautology on the event dimension woke the agent
 * for every unrelated message, 20/20 empty wakes in the loop fallback. Both failure modes
 * are why an unusable `wakeOn` downgrades to "no condition", never to "any item".)
 */
function parseWakeOn(raw: unknown): { wakeOn?: WakeCondition; ignored?: string } {
  return normalizeWakeCondition(raw);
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
              sourceType: {
                type: 'string',
                description: 'The mailbox item type that should wake you, e.g. "human_chat", "task_status_update". '
                  + 'There is no "any new message" option: a wait that matches everything states nothing.',
              },
            },
            // Deliberately NOT required — an unusable condition is downgraded to a
            // deadline-only wait (and reported), never rejected: `rest` must not fail.
            required: [],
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
        const note = typeof args['note'] === 'string' ? args['note'] : undefined;
        const timeoutMs = typeof args['timeoutMs'] === 'number' ? args['timeoutMs'] : undefined;
        let result: SubscribeResult;
        try {
          result = ctx.rest({ wakeOn: parsed.wakeOn, note, timeoutMs });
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
          // Say out loud that the requested condition was not understood: silently
          // registering a deadline-only wait reads exactly like "my condition was accepted".
          ...(parsed.ignored ? { wakeOnIgnored: parsed.ignored } : {}),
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
