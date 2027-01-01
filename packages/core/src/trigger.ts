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
 *  3. **One registry per agent, one writer.** `subscribe` adds / supersedes, `dispatch`
 *     matches (and does NOT end the wait), `sweepExpired` drops it at the deadline. No
 *     other code mutates a subscription.
 *  4. **A wait always has a deadline.** `Subscription.expiresAt` is a finite number —
 *     "never expires" is not representable, and `expiresAt = ttl > 0 ? … : null` used to
 *     offer exactly that (R9-1). The deadline is validated in `subscribe`, the single
 *     construction entry; expiry is judged in `sweepExpired` only, never in `dispatch`.
 *  5. **A wait outlives the process that declared it** (R9-2). The registry is still the
 *     only writer; if a persistence port is installed, every mutation writes through it.
 *     Recovery re-enters `subscribe`, so a restored wait is validated, matched and swept
 *     by exactly the same code as a freshly declared one — there is no recovery path with
 *     its own rules.
 *  6. **A registry owns exactly one agent** (R9-2'). The owner is a construction fact,
 *     not a caller's claim: `subscribe` stamps every wait with the registry's own
 *     agentId, and recovery replays only the owner's rows. Another agent's wait is not
 *     filtered out of this registry — it is unrepresentable in it.
 */
import { createLogger, MAILBOX_TYPE_REGISTRY, type MailboxItemType } from '@markus/shared';

const log = createLogger('trigger');

/**
 * What an agent is waiting for.
 *
 * **One variant, on purpose.** A wait either names the mailbox item type it is matched
 * against, or it has no condition at all (deadline-only — see `Subscription.wakeOn`).
 * There is no "any new item" catch-all: as a condition it is a tautology on the event
 * dimension (it says nothing about *what* the agent is waiting for), so it could only
 * ever wake the agent for irrelevant traffic while looking like a real condition in the
 * type. Measured: every wake it produced was "there is some new message, and nothing to
 * do about it" — the empty-wake source this module exists to remove. Because the shape
 * itself now has no room for it, no discriminator (`kind`) is needed either: a constant
 * discriminator would just be the door it comes back through.
 *
 * Deliberately small otherwise: this is the minimum that can be matched without asking
 * the platform to interpret content (R4 — the platform must not decide what an agent's
 * message means). More conditions get added only when a real caller needs one.
 */
export type WakeCondition = { sourceType: MailboxItemType };

/**
 * Normalize an untrusted `wakeOn` (tool input, persisted row) into a condition, or into
 * "no condition" — the ONE reading of that shape in the codebase.
 *
 * The rule is forgiving about *shape* and strict about *type*: any object carrying a
 * non-empty `sourceType` string naming a **real** mailbox item type is adopted (extra fields
 * ignored, so a row or call written by an older build — `{ kind: 'mailbox-type', sourceType }`
 * — still means what it said), and **everything else** degrades to "no condition" plus a reason.
 *
 * Why the type has to be checked against `MAILBOX_TYPE_REGISTRY` and not merely "non-empty":
 * a `sourceType` that is not a real item type (`mailbox_item` — a row like that exists in the
 * real database) can never match an event, because `TriggerEvent.sourceType` is always a
 * registry key. Such a wait is *unsatisfiable*, i.e. functionally identical to deadline-only —
 * but it **claims** to know what it is waiting for. That is the exact confusion this module
 * exists to remove, and it is cheap to catch here: the registry is the closed set of types.
 *
 * Why never throw: `rest` means "I am done, wake me later". A caller that gets an error
 * back ends its turn with no wait at all — the silent death this module exists to remove.
 * A deadline-only wait is a worse wake than a named one and an infinitely better one than
 * no wait, so an unreadable condition is downgraded and *reported*, not rejected. The same
 * applies to an unknown type: the row is kept (deadline still wakes the agent) and the
 * downgrade is reported, never thrown away.
 */
export function normalizeWakeCondition(raw: unknown): { wakeOn?: WakeCondition; ignored?: string } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ignored: 'wakeOn must be an object with a non-empty `sourceType` string — nothing matches a wait without one' };
  }
  const sourceType = (raw as Record<string, unknown>)['sourceType'];
  if (typeof sourceType !== 'string' || sourceType.trim() === '') {
    return { ignored: 'wakeOn must carry a non-empty `sourceType` string (e.g. "human_chat") — nothing matches a wait without one' };
  }
  if (!Object.prototype.hasOwnProperty.call(MAILBOX_TYPE_REGISTRY, sourceType)) {
    return {
      ignored: `unknown sourceType "${sourceType}" — not a mailbox item type; wait is deadline-only`,
    };
  }
  return { wakeOn: { sourceType: sourceType as MailboxItemType } };
}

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
  /** Last time it matched. A match wakes the agent; it does not end the wait — the wait
   *  is a standing condition until its deadline (or until a new `rest` supersedes it). */
  firedAt?: number;
}

/**
 * What a wait declares. NOTE: there is no `agentId` — the wait belongs to the registry
 * that constructs it (R9-2' ownership). "Whose wait is this" is a construction fact,
 * not a caller's claim, so it has exactly one writer.
 */
export interface SubscribeInput {
  /**
   * Omit for a deadline-only wait: nothing matches it, and the deadline itself is the
   * wake (see `Subscription.wakeOn`). Every wait has at least one wake cause.
   */
  wakeOn?: WakeCondition;
  note?: string;
  now?: number;
  /**
   * Lifetime in ms. Omit for {@link SUBSCRIPTION_DEFAULT_TTL_MS}. An unusable value (0,
   * negative, non-finite) is clamped to that default and an absurd one is capped at
   * {@link SUBSCRIPTION_MAX_TTL_MS} — there is no "sleep forever" value any more (R9-1),
   * and no value that makes `rest` fail either.
   */
  timeoutMs?: number;
  /**
   * Restore-only: re-enter a wait recovered from durable storage under its original id.
   * Nothing else should pass it — a fresh declaration gets a fresh id, and the deadline
   * rules are identical either way (this field cannot make an unbounded wait legal).
   */
  id?: string;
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
  /** Present only when the requested lifetime could not be used verbatim. */
  clamped?: ClampedLifetime;
}

/**
 * Storage-facing shape of a wait (R9-2).
 *
 * Deliberately plain: the storage package stays decoupled from core's union types and
 * only mirrors columns. `wakeOn` stays structurally identical to {@link WakeCondition};
 * a deadline-only wait simply has none.
 */
export interface PersistedSubscription {
  id: string;
  agentId: string;
  wakeOn?: WakeCondition;
  note?: string;
  createdAt: number;
  expiresAt: number;
  /** Last match time; a match does not end the wait. */
  firedAt?: number;
}

/**
 * Write-through durability for waits (R9-2). Same shape and discipline as
 * `CallbackPersistence`: the registry / agent is the only writer, the port is a mirror.
 *
 * `save` must be an upsert keyed by agent: the durable form of "one wait per agent" is
 * the table's primary key, so recovery never has to de-duplicate (a rule invented at
 * recovery time would be a second interpretation of the invariant).
 */
export interface SubscriptionPersistence {
  save(sub: PersistedSubscription): void;
  remove(id: string): void;
  loadAll(): PersistedSubscription[];
}

/**
 * Default lifetime of a wait — also the fallback for an unusable one. 8h is the rest
 * window the platform has parked agents on since M5.
 */
export const SUBSCRIPTION_DEFAULT_TTL_MS = 8 * 3600_000;

/**
 * Upper bound for a declared lifetime. A finite-but-absurd value (`1e12` ≈ 31 700 years)
 * is "effectively never" wearing a deadline, so it is capped like an unusable one.
 */
export const SUBSCRIPTION_MAX_TTL_MS = 30 * 24 * 3600_000;

/** What a declaration asked for versus what it got, when the two differ. */
export interface ClampedLifetime {
  requested: number | undefined;
  appliedMs: number;
  reason: 'invalid' | 'too-large';
}

/**
 * The single place that decides how long a wait lives.
 *
 * `rest` means "I am done, wake me later", so it must never fail: an unusable lifetime is
 * clamped to the default window instead of throwing. Rejecting the call would hand the
 * failure back to the caller, which then ends its turn with no wait at all — the silent
 * death this module exists to remove, one turn later.
 */
function normalizeLifetime(requested: number | undefined): { ttl: number; clamped?: ClampedLifetime } {
  if (requested === undefined) return { ttl: SUBSCRIPTION_DEFAULT_TTL_MS };
  if (!Number.isFinite(requested) || requested <= 0) {
    return {
      ttl: SUBSCRIPTION_DEFAULT_TTL_MS,
      clamped: { requested, appliedMs: SUBSCRIPTION_DEFAULT_TTL_MS, reason: 'invalid' },
    };
  }
  if (requested > SUBSCRIPTION_MAX_TTL_MS) {
    return {
      ttl: SUBSCRIPTION_MAX_TTL_MS,
      clamped: { requested, appliedMs: SUBSCRIPTION_MAX_TTL_MS, reason: 'too-large' },
    };
  }
  return { ttl: requested };
}

let seq = 0;

function nextId(): string {
  seq += 1;
  return `sub_${Date.now().toString(36)}_${seq}`;
}

/**
 * Pure predicate: does this event satisfy that condition?
 * Kept pure so the matching rule is unit-testable without a registry, a bus or timers.
 *
 * One comparison, because there is one condition: the event's `sourceType` is the
 * condition's `sourceType`. Non-mailbox events never match.
 */
export function matchesWakeCondition(cond: WakeCondition, event: TriggerEvent): boolean {
  if (event.type !== 'mailbox:new-item') return false;
  return event.sourceType === cond.sourceType;
}

export class TriggerRegistry {
  private readonly subs = new Map<string, Subscription>();
  /** Write-through mirror of `subs` (R9-2). Absent = memory-only, exactly as before. */
  private persistence?: SubscriptionPersistence;

  /**
   * One registry = one agent (R9-2'). The owner is fixed at construction: every wait
   * this registry produces belongs to `agentId`, and recovery replays only rows of that
   * agent. A foreign row is not excluded by a guard — it cannot be expressed here.
   */
  constructor(private readonly agentId: string, private readonly now: () => number = Date.now) {}

  /**
   * Install the durable mirror and recover what is already in it (R9-2).
   *
   * Recovery re-enters {@link subscribe} with the row's own `createdAt` / `expiresAt`, so a
   * restored wait passes the SAME deadline validation and lands in the SAME map that the
   * matcher and the sweep read. Two things a row can get wrong, handled differently:
   * a deadline that cannot be honoured (`expiresAt <= createdAt`) is refused with a warning
   * and dropped — never resurrected as a wait that can never end; an unreadable `wakeOn`
   * (written by a build that had a condition shape this one does not) is **kept** and
   * normalised to a deadline-only wait, because the deadline alone still keeps the agent's
   * promise to come back.
   */
  setPersistence(p: SubscriptionPersistence): void {
    this.persistence = p;
    // Ownership filter (R9-2'): this registry belongs to ONE agent. Every other agent's
    // rows belong to their own registries — AgentManager installs the port on each. The
    // old unfiltered loadAll() was the second reading of "one wait per agent" ("every row
    // enters every registry"): A's clock woke B's wait into A's own mailbox and deleted
    // B's row from under B. The filter IS the owner's identity, not a new rule — the port
    // stays a plain mirror (`loadAll` still means "every persisted wait").
    const rows = p.loadAll().filter(row => row.agentId === this.agentId);
    for (const row of rows) {
      const ttl = row.expiresAt - row.createdAt;
      if (!Number.isFinite(ttl) || ttl <= 0) {
        // Restore is not a declaration of intent: a row that could never be honoured is
        // refused and dropped, never clamped into a fresh window — that would resurrect a
        // dead wait as one that ends eight hours from now.
        log.warn('Refusing a persisted wait that could never be honoured', {
          subscriptionId: row.id,
          agentId: row.agentId,
          createdAt: row.createdAt,
          expiresAt: row.expiresAt,
        });
        p.remove(row.id);
        continue;
      }
      try {
        // A persisted row was written by SOME build, not necessarily this one: normalise
        // its condition instead of trusting it. A row this build cannot read (e.g. the
        // deleted `mailbox-any` catch-all) becomes a deadline-only wait plus a warning —
        // never a dropped row (that would lose the agent's promise to come back) and never
        // an event matcher (a resurrected tautology is the empty-wake source again).
        const restored = normalizeWakeCondition(row.wakeOn);
        if (restored.ignored) {
          log.warn('Persisted wait carries an unrecognised wake condition — restoring it as deadline-only', {
            subscriptionId: row.id,
            agentId: row.agentId,
            persistedWakeOn: row.wakeOn,
            reason: restored.ignored,
          });
        }
        const { subscription } = this.subscribe({
          wakeOn: restored.wakeOn,
          note: row.note,
          now: row.createdAt,
          timeoutMs: ttl,
          id: row.id,
        });
        if (row.firedAt !== undefined) {
          // Informational only; keep the value instead of pretending the wait never fired —
          // and write it back so storage does not drift from memory.
          subscription.firedAt = row.firedAt;
          this.persist(subscription);
        }
      } catch (err) {
        log.warn('Refusing a persisted wait that could never be honoured', {
          subscriptionId: row.id,
          agentId: row.agentId,
          createdAt: row.createdAt,
          expiresAt: row.expiresAt,
          error: String(err),
        });
        p.remove(row.id);
      }
    }
    if (rows.length > 0) {
      log.info('Restored waits from durable storage', { rows: rows.length, live: this.subs.size });
    }
  }

  /**
   * The ONE construction entry. Decides the deadline here so no caller can create a wait
   * that never comes back, and replaces the agent's previous wait (one wait per agent).
   *
   * An unusable lifetime is **clamped**, not rejected: `rest` means "I am done, wake me
   * later", so failing the call would leave the agent ending its turn with no wait at all
   * — the silent death this module exists to remove, one turn later. What was applied is
   * reported back (`clamped`) so the caller can log and surface it.
   */
  subscribe(input: SubscribeInput): SubscribeResult {
    const at = input.now ?? this.now();
    const { ttl, clamped } = normalizeLifetime(input.timeoutMs);

    // One wait per agent = one wait per registry: the owner's newest statement of intent
    // replaces the previous one. Without this an agent could register a storm of waits in
    // one turn (measured: 5 in 11s) and only one of them could ever be the agent's actual
    // intent. Ownership makes the condition structural — every entry in this map already
    // IS the owner's wait, so there is nothing left to filter by agentId (R9-2').
    const superseded: Subscription[] = [];
    for (const [id, existing] of this.subs) {
      superseded.push(existing);
      this.subs.delete(id);
    }

    const sub: Subscription = {
      // A restore supplies its own id; a fresh declaration always gets a new one.
      id: input.id ?? nextId(),
      // The registry's identity stamps the owner — a caller cannot declare a foreign wait.
      agentId: this.agentId,
      wakeOn: input.wakeOn,
      note: input.note,
      createdAt: at,
      expiresAt: at + ttl,
    };
    this.subs.set(sub.id, sub);
    // Single writer discipline: the map and the mirror are updated here and only here.
    this.persist(sub);
    return { subscription: sub, superseded, clamped };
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
   * still matches — a real event arriving then is a better wake than the expiry notice.
   *
   * **A match wakes; it does not end the wait** (2027-01-01). A `rest(wakeOn: human_chat)`
   * that was satisfied by a chat and then *consumed* left the agent with no deadline wake
   * at all: the chat turn cannot re-declare one (`rest` is loop-only, `LOOP_ONLY_TOOLS`),
   * so the rest window the agent asked for was overwritten by the first event that
   * arrived. Measured on the live instance: 8 of 29 non-offline agents had no wait after a
   * chat (CTO / Secretary rest'ed 14:43, the 14:44 `human_chat` consumed it). A wait now
   * ends ONLY at its deadline (`sweepExpired`), when a new `rest` supersedes it
   * (`subscribe`), on `consume` (explicit cancel) or when the agent is removed
   * (`clearAgent`).
   */
  dispatch(event: TriggerEvent): Subscription[] {
    const at = this.now();
    const matched: Subscription[] = [];
    for (const sub of this.subs.values()) {
      if (sub.agentId !== event.agentId) continue;
      // `!sub.wakeOn` has exactly ONE meaning here: this is a deadline-only wait, and a
      // deadline-only wait matches no event (the deadline is its only wake cause). It is
      // not "match everything" — that reading was the deleted `mailbox-any` catch-all.
      if (!sub.wakeOn || !matchesWakeCondition(sub.wakeOn, event)) continue;
      sub.firedAt = at;
      matched.push(sub);
      // The wait stays live: mirror the new `firedAt` so storage does not drift. Ending a
      // wait here is what destroyed the deadline promise (see this method's doc).
      this.persist(sub);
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
    const existed = this.subs.delete(id);
    if (existed) this.persistence?.remove(id);
    return existed;
  }

  clearAgent(agentId: string): number {
    let n = 0;
    for (const [id, sub] of this.subs) {
      if (sub.agentId === agentId) {
        this.subs.delete(id);
        this.persistence?.remove(id);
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
        this.persistence?.remove(id);
      }
    }
    return expired;
  }

  /** Write one live wait through to the mirror (no-op when no port is installed). */
  private persist(sub: Subscription): void {
    if (!this.persistence) return;
    const row: PersistedSubscription = {
      id: sub.id,
      agentId: sub.agentId,
      createdAt: sub.createdAt,
      expiresAt: sub.expiresAt,
    };
    if (sub.wakeOn !== undefined) row.wakeOn = sub.wakeOn;
    if (sub.note !== undefined) row.note = sub.note;
    if (sub.firedAt !== undefined) row.firedAt = sub.firedAt;
    try {
      this.persistence.save(row);
    } catch (err) {
      // A storage failure must not turn a sleep into an error: the in-memory wait still
      // governs this process, and the next declaration rewrites the mirror.
      log.warn('Failed to persist a wait — it governs this process only', {
        subscriptionId: sub.id,
        agentId: sub.agentId,
        error: String(err),
      });
    }
  }

  size(): number {
    return this.subs.size;
  }
}
