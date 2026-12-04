/**
 * Triggers and subscriptions (C8-C) — "wait for an event without polling".
 *
 * Why this module exists
 * ---------------------------------------------------------------------------
 * Before this, an agent that had nothing to do until *something happened* had two bad
 * options: keep a periodic clock running (poll — the heartbeat's second timer, and the
 * queue noise this cut removes) or block on an empty mailbox with no record of what it
 * was actually waiting for. Neither states the condition, so nothing can tell whether
 * the agent is idle on purpose or stuck.
 *
 * A subscription is that missing statement: **"wake me when this arrives"**, written
 * down once, matched synchronously by the event that arrives, and swept by the existing
 * clock when it expires. Three rules keep it honest:
 *
 *  1. **No timer per subscription.** Matching is a pure predicate over an event that
 *     already exists (`mailbox:new-item`). Expiry is swept by the agent's single clock
 *     source — never by a `setTimeout` per subscription.
 *  2. **The event is the wake, not a proxy for it.** We do not invent a poll interval,
 *     a "check every N ms" flag, or a second queue. If the event does not exist, the
 *     subscription does not fire.
 *  3. **One registry per agent, one writer.** `subscribe` adds, `dispatch` matches and
 *     consumes (`once`), `sweepExpired` drops. No other code mutates a subscription.
 *  4. **A wait always has a deadline.** `Subscription.expiresAt` is a finite number —
 *     "never expires" is not representable, and `expiresAt = ttl > 0 ? … : null` used to
 *     offer exactly that (R9-1). The deadline is validated in `subscribe`, the single
 *     construction entry; expiry is judged in `sweepExpired` only, never in `dispatch`.
 */
import type { MailboxItemType } from '@markus/shared';

/**
 * What an agent is waiting for.
 *
 * Deliberately small: this is the minimum that can be matched without asking the
 * platform to interpret content (R4 — the platform must not decide what an agent's
 * message means). More condition kinds get added only when a real caller needs one.
 */
export type WakeCondition =
  | { kind: 'mailbox-type'; sourceType: MailboxItemType }
  | { kind: 'mailbox-any' };

/** An event the registry can be matched against. Today the only source is the mailbox. */
export interface TriggerEvent {
  type: 'mailbox:new-item';
  agentId: string;
  sourceType: MailboxItemType;
  itemId: string;
}

export interface Subscription {
  id: string;
  agentId: string;
  /**
   * What this wait is matched against. **Optional** — omitting it does not remove the
   * wake, only the early one: the deadline (`expiresAt`) still delivers a turn.
   * 缺省 = 只等到期：不匹配任何条目，deadline 本身就是唤醒原因。
   */
  wakeOn?: WakeCondition;
  note?: string;
  createdAt: number;
  /**
   * Absolute epoch ms. **Always a finite number** (R9-1): an unbounded wait would let an
   * agent promise "I am waiting" and never come back, so the type does not offer it. The
   * deadline is one of the wake causes — with `wakeOn` it is the fallback, without it the
   * only one.
   */
  expiresAt: number;
  /** Default true: a subscription is a one-shot wait unless the caller asks otherwise. */
  once: boolean;
  /** Last time it matched. For `once` subscriptions the entry is removed on match, so
   *  this is only observable on repeating ones. */
  firedAt?: number;
}

export interface SubscribeInput {
  agentId: string;
  /**
   * Omit for a deadline-only wait: nothing matches it, and the deadline itself is the
   * wake (see `Subscription.wakeOn`). Every wait has at least one wake cause.
   */
  wakeOn?: WakeCondition;
  note?: string;
  now?: number;
  /**
   * Lifetime in ms. Omit for {@link SUBSCRIPTION_DEFAULT_TTL_MS}. When present it must be
   * a finite number greater than 0 — there is no "sleep forever" value any more (R9-1).
   */
  timeoutMs?: number;
  once?: boolean;
}

/** What the single construction entry produced: the live wait and what it replaced. */
export interface SubscribeResult {
  subscription: Subscription;
  /**
   * Waits this declaration replaced. A `rest` is a statement of *current* intent, so a new
   * one supersedes the previous wait of the same agent (at most one entry today). Reported
   * rather than dropped silently so the caller can log it.
   */
  superseded: Subscription[];
}

/**
 * A wait that could never be woken was requested (no usable deadline). Thrown at
 * construction — the caller must not get a subscription it can never come back from.
 */
export class InvalidWaitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidWaitError';
  }
}

/** Default lifetime of a wait: long enough for a human-scale follow-up, short enough to
 *  never accumulate. Expiry is reported, not silently swallowed. */
export const SUBSCRIPTION_DEFAULT_TTL_MS = 6 * 3600_000;

let seq = 0;

function nextId(): string {
  seq += 1;
  return `sub_${Date.now().toString(36)}_${seq}`;
}

/**
 * Pure predicate: does this event satisfy that condition?
 * Kept pure so the matching rule is unit-testable without a registry, a bus or timers.
 */
export function matchesWakeCondition(cond: WakeCondition, event: TriggerEvent): boolean {
  if (event.type !== 'mailbox:new-item') return false;
  switch (cond.kind) {
    case 'mailbox-any':
      return true;
    case 'mailbox-type':
      return event.sourceType === cond.sourceType;
    default:
      return false;
  }
}

export class TriggerRegistry {
  private readonly subs = new Map<string, Subscription>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * The ONE construction entry. Validates the deadline here so no caller can create a wait
   * that never comes back, and replaces the agent's previous wait (one wait per agent).
   *
   * Throws {@link InvalidWaitError} for a non-positive / non-finite lifetime instead of
   * clamping: silently substituting a window would let the platform rewrite what the agent
   * asked for, and the agent would never learn the rule.
   */
  subscribe(input: SubscribeInput): SubscribeResult {
    const at = input.now ?? this.now();
    const ttl = input.timeoutMs ?? SUBSCRIPTION_DEFAULT_TTL_MS;
    if (!Number.isFinite(ttl) || ttl <= 0) {
      throw new InvalidWaitError(
        `timeoutMs must be a finite number greater than 0 (got ${String(input.timeoutMs)}) — `
        + 'a wait always has a deadline. Omit timeoutMs to use the default window.',
      );
    }

    // One wait per agent: the newest statement of intent replaces the old one. Without this
    // an agent could register a storm of waits in one turn (measured: 5 in 11s) and only one
    // of them could ever be the agent's actual intent.
    const superseded: Subscription[] = [];
    for (const [id, existing] of this.subs) {
      if (existing.agentId === input.agentId) {
        superseded.push(existing);
        this.subs.delete(id);
      }
    }

    const sub: Subscription = {
      id: nextId(),
      agentId: input.agentId,
      wakeOn: input.wakeOn,
      note: input.note,
      createdAt: at,
      expiresAt: at + ttl,
      once: input.once ?? true,
    };
    this.subs.set(sub.id, sub);
    return { subscription: sub, superseded };
  }

  /**
   * Match an event against live subscriptions and return the ones it satisfied.
   *
   * Synchronous and side-effect-light on purpose: the caller decides what "waking" the
   * agent means, and there is exactly one place (this method) that decides a match.
   *
   * **Matching never judges expiry** (R9-1): "does this event satisfy the condition" and
   * "has the deadline passed" are different questions, and a second expiry judgment here
   * is exactly the duplicate execution point this cut removes. `sweepExpired` is the only
   * owner of expiry. A wait whose deadline passed in the last ≤60s (before the sweep runs)
   * still matches — a real event arriving then is a better wake than the expiry notice, and
   * `once` means it can only happen once.
   */
  dispatch(event: TriggerEvent): Subscription[] {
    const at = this.now();
    const matched: Subscription[] = [];
    for (const sub of this.subs.values()) {
      if (sub.agentId !== event.agentId) continue;
      if (!sub.wakeOn || !matchesWakeCondition(sub.wakeOn, event)) continue;
      sub.firedAt = at;
      matched.push(sub);
      if (sub.once) this.subs.delete(sub.id);
    }
    return matched;
  }

  list(agentId?: string): Subscription[] {
    const all = [...this.subs.values()];
    return agentId ? all.filter(s => s.agentId === agentId) : all;
  }

  get(id: string): Subscription | undefined {
    return this.subs.get(id);
  }

  /** Drop one subscription (agent cancelled the wait). Returns whether it existed. */
  consume(id: string): boolean {
    return this.subs.delete(id);
  }

  clearAgent(agentId: string): number {
    let n = 0;
    for (const [id, sub] of this.subs) {
      if (sub.agentId === agentId) {
        this.subs.delete(id);
        n += 1;
      }
    }
    return n;
  }

  /**
   * Drop expired subscriptions. Called by the agent's clock source — this is why the
   * registry needs no timer of its own. Returns what was dropped so the caller can log
   * "this wait expired" instead of leaving a silent hole.
   *
   * **The only place that judges expiry** (R9-1). Every subscription has a finite
   * `expiresAt`, so `now >= expiresAt` is the whole rule — no null branch, no second
   * comparison elsewhere in the class.
   */
  sweepExpired(now: number = this.now()): Subscription[] {
    const expired: Subscription[] = [];
    for (const [id, sub] of this.subs) {
      if (now >= sub.expiresAt) {
        expired.push(sub);
        this.subs.delete(id);
      }
    }
    return expired;
  }

  size(): number {
    return this.subs.size;
  }
}
