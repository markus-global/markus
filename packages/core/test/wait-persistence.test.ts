/**
 * R9-2 — a declared wait survives process death; R9-2' — and it belongs to ONE agent.
 *
 * These assertions are behavioural, not source-text: a fake port records exactly what the
 * registry writes through, so removing the write-through (or the restore loop, or the
 * ownership filter) turns the corresponding case red instead of passing silently.
 *
 * Invariants pinned here (R9-1 must remain intact):
 *   · `subscribe` is still the only construction entry, and a restored wait goes THROUGH
 *     it (same validation, same map, same sweep) — no second recovery rule.
 *   · `sweepExpired` is still the only expiry judge.
 *   · an unused / absent port changes nothing (existing agents keep working).
 *   · R9-2': a registry owns exactly one agent — a foreign declaration never enters it,
 *     recovery replays only the owner's rows, and a sweep touches only the owner's rows.
 *     Asserted with UNFILTERED `list()` / `size()`: the filtered read is what hid the leak.
 */
import { describe, expect, it, vi } from 'vitest';
import { Logger } from '@markus/shared';
import {
  TriggerRegistry,
  type PersistedSubscription,
  type SubscriptionPersistence,
  type WakeCondition,
} from '../src/trigger.js';

/** Mirrors the durable rule: one row per agent (the real table's PRIMARY KEY). */
class FakePersistence implements SubscriptionPersistence {
  rows = new Map<string, PersistedSubscription>();
  saves = 0;
  removes: string[] = [];

  save(sub: PersistedSubscription): void {
    this.saves += 1;
    this.rows.set(sub.agentId, {
      ...sub,
      wakeOn: sub.wakeOn ? ({ ...sub.wakeOn } as WakeCondition) : undefined,
    });
  }

  remove(id: string): void {
    this.removes.push(id);
    for (const [agentId, row] of this.rows) {
      if (row.id === id) this.rows.delete(agentId);
    }
  }

  loadAll(): PersistedSubscription[] {
    return [...this.rows.values()].map(r => ({ ...r }));
  }

  /** Test-only: plant a row that the registry did not write (corrupt / legacy data). */
  plant(row: PersistedSubscription): void {
    this.rows.set(row.agentId, row);
  }
}

/** One registry per agent over the same storage — the production shape (R9-2'). */
function registryWith(port: SubscriptionPersistence, agentId: string, now: () => number) {
  const reg = new TriggerRegistry(agentId, now);
  reg.setPersistence(port);
  return reg;
}

describe('R9-2: write-through — the registry is the only writer', () => {
  it('a declaration is written through with its deadline and condition', () => {
    const port = new FakePersistence();
    const reg = registryWith(port, 'agt_a', () => 1000);

    const { subscription } = reg.subscribe({
      wakeOn: { sourceType: 'human_chat' },
      note: 'wake me when the review lands',
      timeoutMs: 60_000,
    });

    expect(port.rows.size).toBe(1);
    const row = port.rows.get('agt_a')!;
    expect(row.id).toBe(subscription.id);
    expect(row.expiresAt).toBe(61_000);
    expect(row.createdAt).toBe(1000);
    expect(row.wakeOn).toEqual({ sourceType: 'human_chat' });
    expect(row.note).toBe('wake me when the review lands');
  });

  it('superseding a wait leaves exactly one durable row (the new one)', () => {
    const port = new FakePersistence();
    const reg = registryWith(port, 'agt_a', () => 1000);

    const first = reg.subscribe({ timeoutMs: 60_000 }).subscription;
    const second = reg.subscribe({ note: 'new intent', timeoutMs: 30_000 });

    expect(second.superseded.map(s => s.id)).toEqual([first.id]);
    expect(port.rows.size).toBe(1);
    expect(port.rows.get('agt_a')!.id).toBe(second.subscription.id);
    expect(port.rows.get('agt_a')!.note).toBe('new intent');
  });

  it('a matched wait keeps its durable row — a match wakes, it does not end the wait', () => {
    const port = new FakePersistence();
    const reg = registryWith(port, 'agt_a', () => 1000);
    const { subscription } = reg.subscribe({ wakeOn: { sourceType: 'a2a_message' }, timeoutMs: 60_000 });

    const matched = reg.dispatch({
      type: 'mailbox:new-item',
      agentId: 'agt_a',
      sourceType: 'a2a_message',
      itemId: 'itm_1',
    });

    expect(matched).toHaveLength(1);
    // The deadline the agent declared survives the event that woke it (row + memory agree).
    expect(port.rows.size).toBe(1);
    expect(port.rows.get('agt_a')!.id).toBe(subscription.id);
  });

  it('cancelling a wait removes its durable row', () => {
    const port = new FakePersistence();
    const reg = registryWith(port, 'agt_a', () => 1000);
    const { subscription } = reg.subscribe({ timeoutMs: 60_000 });

    expect(reg.consume(subscription.id)).toBe(true);
    expect(port.rows.size).toBe(0);
    expect(port.removes).toContain(subscription.id);
  });

  it('explicit cancellation of every wait of an agent removes the durable rows', () => {
    const port = new FakePersistence();
    const regA = registryWith(port, 'agt_a', () => 1000);
    const regB = registryWith(port, 'agt_b', () => 1000);
    regA.subscribe({ timeoutMs: 60_000 });
    regB.subscribe({ timeoutMs: 60_000 });

    expect(regA.clearAgent('agt_a')).toBe(1);
    expect(port.rows.has('agt_a')).toBe(false);
    expect(port.rows.has('agt_b')).toBe(true);
  });

  it('expiry removes the durable row — a fired wait cannot be resurrected by a restart', () => {
    let now = 1000;
    const port = new FakePersistence();
    const reg = registryWith(port, 'agt_a', () => now);
    reg.subscribe({ timeoutMs: 5_000 });

    now = 5_999;
    expect(reg.sweepExpired()).toHaveLength(0);
    expect(port.rows.size).toBe(1);

    now = 6_000;
    expect(reg.sweepExpired()).toHaveLength(1);
    expect(port.rows.size).toBe(0);
  });
});

describe('R9-2: recovery goes through the one construction entry', () => {
  it('restores id, deadline, condition and note from the durable row', () => {
    const port = new FakePersistence();
    const writer = registryWith(port, 'agt_a', () => 1000);
    const written = writer.subscribe({
      wakeOn: { sourceType: 'task_status_update' },
      note: 'waiting for the task card',
      timeoutMs: 120_000,
    }).subscription;

    // New process: a brand-new registry over the same rows.
    const reborn = registryWith(port, 'agt_a', () => 5_000);
    const restored = reborn.list();

    expect(restored).toHaveLength(1);
    expect(restored[0]!.id).toBe(written.id);
    expect(restored[0]!.expiresAt).toBe(written.expiresAt);
    expect(restored[0]!.createdAt).toBe(written.createdAt);
    expect(restored[0]!.wakeOn).toEqual(written.wakeOn);
    expect(restored[0]!.note).toBe(written.note);
  });

  it('a restored wait is expired by the same sweep as a constructed one', () => {
    const port = new FakePersistence();
    registryWith(port, 'agt_a', () => 1000).subscribe({ timeoutMs: 10_000 });

    let now = 3_000;
    const reborn = registryWith(port, 'agt_a', () => now);
    expect(reborn.list()).toHaveLength(1);

    // Deadline passed while the process was down: the next sweep must wake, not stay silent.
    now = 11_000;
    const expired = reborn.sweepExpired();
    expect(expired.map(s => s.agentId)).toEqual(['agt_a']);
    expect(port.rows.size).toBe(0);
  });

  it('a restored wait still matches real events (same dispatch predicate)', () => {
    const port = new FakePersistence();
    registryWith(port, 'agt_a', () => 1000).subscribe({
      wakeOn: { sourceType: 'a2a_message' },
      timeoutMs: 60_000,
    });

    const reborn = registryWith(port, 'agt_a', () => 2_000);
    const matched = reborn.dispatch({
      type: 'mailbox:new-item',
      agentId: 'agt_a',
      sourceType: 'a2a_message',
      itemId: 'itm_9',
    });

    expect(matched).toHaveLength(1);
    // Still live after the match — the restored deadline promise is not wiped by an event.
    expect(port.rows.size).toBe(1);
  });

  it('a corrupt row (deadline not after creation) is refused loudly, never becomes a live wait', () => {
    const port = new FakePersistence();
    port.plant({
      id: 'sub_corrupt',
      agentId: 'agt_a',
      createdAt: 5_000,
      expiresAt: 5_000,
      once: true,
    });

    const reborn = registryWith(port, 'agt_a', () => 6_000);

    expect(reborn.list()).toHaveLength(0);
    // Dropped so the next boot does not repeat the same warning forever.
    expect(port.rows.size).toBe(0);
    expect(() => reborn.subscribe({ timeoutMs: 1_000 })).not.toThrow();
  });

  it('a legacy `mailbox-any` row is restored as deadline-only (warned), never dropped', () => {
    const port = new FakePersistence();
    // A row written by a build that still had the deleted catch-all variant. It cannot be
    // honoured as an event matcher any more ("any new item" is not a condition this build
    // has), but the agent's promise to come back must survive: the deadline still wakes it.
    port.plant({
      id: 'sub_legacy',
      agentId: 'agt_a',
      wakeOn: { kind: 'mailbox-any' } as unknown as WakeCondition,
      note: 'written by an older build',
      createdAt: 1000,
      expiresAt: 61_000,
      once: true,
    });
    const warn = vi.spyOn(Logger.prototype, 'warn');

    let now = 2_000;
    const reborn = registryWith(port, 'agt_a', () => now);

    // ① Not dropped, and named as the one row it was.
    const live = reborn.list();
    expect(live).toHaveLength(1);
    expect(live[0]!.id).toBe('sub_legacy');
    expect(live[0]!.note).toBe('written by an older build');
    // ② Normalised to "no condition" — NOT resurrected as an event matcher.
    expect(live[0]!.wakeOn).toBeUndefined();
    for (const t of ['human_chat', 'task_status_update', 'review_request'] as const) {
      expect(reborn.dispatch({ type: 'mailbox:new-item', agentId: 'agt_a', sourceType: t, itemId: `m_${t}` }))
        .toHaveLength(0);
    }
    // ③ The normalisation is loud (one warn naming the row) and mirrored back to storage.
    expect(warn.mock.calls.some(([msg, data]) =>
      /wake condition/i.test(String(msg))
      && JSON.stringify(data ?? {}).includes('sub_legacy'))).toBe(true);
    expect(warn.mock.calls.length).toBeGreaterThan(0);
    expect(port.rows.get('agt_a')!.wakeOn).toBeUndefined();
    // ④ With a deadline, the agent still comes back.
    now = 61_000;
    expect(reborn.sweepExpired().map(s => s.id)).toEqual(['sub_legacy']);

    warn.mockRestore();
  });

  it('an unusable lifetime is clamped and still persisted after persistence is wired', () => {
    const port = new FakePersistence();
    const reg = registryWith(port, 'agt_a', () => 1000);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { subscription, clamped } = reg.subscribe({ timeoutMs: bad });
      expect(clamped?.reason).toBe('invalid');
      expect(Number.isFinite(subscription.expiresAt)).toBe(true);
    }
    // One wait per agent: each declaration supersedes the previous one, so the mirror
    // holds exactly one row — and it is a row that CAN end.
    expect(port.rows.size).toBe(1);
  });
});

describe('R9-2: no port configured — behaviour unchanged', () => {
  it('subscribe / dispatch / sweep work with no persistence at all', () => {
    const reg = new TriggerRegistry('agt_a', () => 1000);
    const { subscription } = reg.subscribe({
      wakeOn: { sourceType: 'human_chat' },
      timeoutMs: 1_000,
    });
    expect(subscription.expiresAt).toBe(2_000);
    expect(reg.sweepExpired(2_000)).toHaveLength(1);
    expect(reg.size()).toBe(0);
  });
});

describe("R9-2': ownership — a registry holds only its own agent's waits", () => {
  it('a foreign declaration never enters this registry (unfiltered list()/size())', () => {
    const port = new FakePersistence();
    const regA = registryWith(port, 'agt_a', () => 1000);
    const regB = registryWith(port, 'agt_b', () => 1000);

    const a = regA.subscribe({ wakeOn: { sourceType: 'human_chat' }, note: 'A waits', timeoutMs: 60_000 }).subscription;
    regB.subscribe({ wakeOn: { sourceType: 'human_chat' }, note: 'B waits', timeoutMs: 60_000 });

    // UNFILTERED on purpose: `list(agentId)` would hide the leak — the filtered read is
    // exactly what kept every single-agent test green while A's registry held B's row.
    expect(regA.list().map(s => s.id)).toEqual([a.id]);
    expect(regA.size()).toBe(1);
    expect(regA.list()[0]!.agentId).toBe('agt_a');
    expect(regB.list().map(s => s.note)).toEqual(['B waits']);
    // Both rows are durable, each written by its own registry — no N² copies in memory.
    expect(port.rows.size).toBe(2);
    expect(port.saves).toBe(2);
  });

  it('recovery replays only the owner rows — foreign rows stay with their own registry', () => {
    const port = new FakePersistence();
    registryWith(port, 'agt_a', () => 1000).subscribe({ note: 'A waits', timeoutMs: 60_000 });
    registryWith(port, 'agt_b', () => 1000).subscribe({ note: 'B waits', timeoutMs: 60_000 });

    // New process: one registry per agent over the same storage.
    const rebornA = registryWith(port, 'agt_a', () => 2000);
    const rebornB = registryWith(port, 'agt_b', () => 2000);

    expect(rebornA.list().map(s => s.note)).toEqual(['A waits']);
    expect(rebornB.list().map(s => s.note)).toEqual(['B waits']);
    expect(rebornA.size()).toBe(1);
    expect(rebornB.size()).toBe(1);
  });

  it("A's clock sweeps and deletes only A's rows — B's row survives B's own registry", () => {
    const port = new FakePersistence();
    // Process 1: agent B declares a wait; its registry writes the row, then "dies".
    registryWith(port, 'agt_b', () => 1000).subscribe({ note: 'B waits', timeoutMs: 5_000 });

    // Process 2: agent A boots over the same storage. Under the old rule A's recovery
    // swallowed B's row (loadAll, no owner filter) and A's clock could delete it.
    const regA = registryWith(port, 'agt_a', () => 2000);
    expect(regA.list()).toEqual([]); // B's row is not A's to hold

    regA.subscribe({ note: 'A waits', timeoutMs: 3_000 }); // A now has its own wait

    const expiredA = regA.sweepExpired(6_000);
    expect(expiredA.map(s => s.agentId)).toEqual(['agt_a']);
    expect(port.rows.has('agt_b')).toBe(true); // B's row survived A's sweep
    expect(port.rows.has('agt_a')).toBe(false);

    // B's own registry still wakes it on B's own clock.
    const regB = registryWith(port, 'agt_b', () => 6_000);
    const expiredB = regB.sweepExpired(6_000);
    expect(expiredB.map(s => s.note)).toEqual(['B waits']);
    expect(port.rows.size).toBe(0);
  });
});