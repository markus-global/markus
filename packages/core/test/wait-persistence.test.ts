/**
 * R9-2 — a declared wait survives process death.
 *
 * These assertions are behavioural, not source-text: a fake port records exactly what the
 * registry writes through, so removing the write-through (or the restore loop) turns the
 * corresponding case red instead of passing silently.
 *
 * Invariants pinned here (R9-1 must remain intact):
 *   · `subscribe` is still the only construction entry, and a restored wait goes THROUGH
 *     it (same validation, same map, same sweep) — no second recovery rule.
 *   · `sweepExpired` is still the only expiry judge.
 *   · an unused / absent port changes nothing (existing agents keep working).
 */
import { describe, expect, it } from 'vitest';
import {
  InvalidWaitError,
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

function registryWith(port: SubscriptionPersistence, now: () => number) {
  const reg = new TriggerRegistry(now);
  reg.setPersistence(port);
  return reg;
}

describe('R9-2: write-through — the registry is the only writer', () => {
  it('a declaration is written through with its deadline and condition', () => {
    const port = new FakePersistence();
    const reg = registryWith(port, () => 1000);

    const { subscription } = reg.subscribe({
      agentId: 'agt_a',
      wakeOn: { kind: 'mailbox-any' },
      note: 'wake me when the review lands',
      timeoutMs: 60_000,
    });

    expect(port.rows.size).toBe(1);
    const row = port.rows.get('agt_a')!;
    expect(row.id).toBe(subscription.id);
    expect(row.expiresAt).toBe(61_000);
    expect(row.createdAt).toBe(1000);
    expect(row.wakeOn).toEqual({ kind: 'mailbox-any' });
    expect(row.note).toBe('wake me when the review lands');
  });

  it('superseding a wait leaves exactly one durable row (the new one)', () => {
    const port = new FakePersistence();
    const reg = registryWith(port, () => 1000);

    const first = reg.subscribe({ agentId: 'agt_a', timeoutMs: 60_000 }).subscription;
    const second = reg.subscribe({ agentId: 'agt_a', note: 'new intent', timeoutMs: 30_000 });

    expect(second.superseded.map(s => s.id)).toEqual([first.id]);
    expect(port.rows.size).toBe(1);
    expect(port.rows.get('agt_a')!.id).toBe(second.subscription.id);
    expect(port.rows.get('agt_a')!.note).toBe('new intent');
  });

  it('a matched one-shot wait removes its durable row', () => {
    const port = new FakePersistence();
    const reg = registryWith(port, () => 1000);
    reg.subscribe({ agentId: 'agt_a', wakeOn: { kind: 'mailbox-any' }, timeoutMs: 60_000 });

    const matched = reg.dispatch({
      type: 'mailbox:new-item',
      agentId: 'agt_a',
      sourceType: 'a2a_message',
      itemId: 'itm_1',
    });

    expect(matched).toHaveLength(1);
    expect(port.rows.size).toBe(0);
  });

  it('cancelling a wait removes its durable row', () => {
    const port = new FakePersistence();
    const reg = registryWith(port, () => 1000);
    const { subscription } = reg.subscribe({ agentId: 'agt_a', timeoutMs: 60_000 });

    expect(reg.consume(subscription.id)).toBe(true);
    expect(port.rows.size).toBe(0);
    expect(port.removes).toContain(subscription.id);
  });

  it('explicit cancellation of every wait of an agent removes the durable rows', () => {
    const port = new FakePersistence();
    const reg = registryWith(port, () => 1000);
    reg.subscribe({ agentId: 'agt_a', timeoutMs: 60_000 });
    reg.subscribe({ agentId: 'agt_b', timeoutMs: 60_000 });

    expect(reg.clearAgent('agt_a')).toBe(1);
    expect(port.rows.has('agt_a')).toBe(false);
    expect(port.rows.has('agt_b')).toBe(true);
  });

  it('expiry removes the durable row — a fired wait cannot be resurrected by a restart', () => {
    let now = 1000;
    const port = new FakePersistence();
    const reg = registryWith(port, () => now);
    reg.subscribe({ agentId: 'agt_a', timeoutMs: 5_000 });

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
    const writer = registryWith(port, () => 1000);
    const written = writer.subscribe({
      agentId: 'agt_a',
      wakeOn: { kind: 'mailbox-type', sourceType: 'task_assignment' },
      note: 'waiting for the task card',
      timeoutMs: 120_000,
    }).subscription;

    // New process: a brand-new registry over the same rows.
    const reborn = registryWith(port, () => 5_000);
    const restored = reborn.list('agt_a');

    expect(restored).toHaveLength(1);
    expect(restored[0]!.id).toBe(written.id);
    expect(restored[0]!.expiresAt).toBe(written.expiresAt);
    expect(restored[0]!.createdAt).toBe(written.createdAt);
    expect(restored[0]!.wakeOn).toEqual(written.wakeOn);
    expect(restored[0]!.note).toBe(written.note);
  });

  it('a restored wait is expired by the same sweep as a constructed one', () => {
    const port = new FakePersistence();
    registryWith(port, () => 1000).subscribe({ agentId: 'agt_a', timeoutMs: 10_000 });

    let now = 3_000;
    const reborn = registryWith(port, () => now);
    expect(reborn.list('agt_a')).toHaveLength(1);

    // Deadline passed while the process was down: the next sweep must wake, not stay silent.
    now = 11_000;
    const expired = reborn.sweepExpired();
    expect(expired.map(s => s.agentId)).toEqual(['agt_a']);
    expect(port.rows.size).toBe(0);
  });

  it('a restored wait still matches real events (same dispatch predicate)', () => {
    const port = new FakePersistence();
    registryWith(port, () => 1000).subscribe({
      agentId: 'agt_a',
      wakeOn: { kind: 'mailbox-type', sourceType: 'a2a_message' },
      timeoutMs: 60_000,
    });

    const reborn = registryWith(port, () => 2_000);
    const matched = reborn.dispatch({
      type: 'mailbox:new-item',
      agentId: 'agt_a',
      sourceType: 'a2a_message',
      itemId: 'itm_9',
    });

    expect(matched).toHaveLength(1);
    expect(port.rows.size).toBe(0);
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

    const reborn = registryWith(port, () => 6_000);

    expect(reborn.list('agt_a')).toHaveLength(0);
    // Dropped so the next boot does not repeat the same warning forever.
    expect(port.rows.size).toBe(0);
    expect(() => reborn.subscribe({ agentId: 'agt_a', timeoutMs: 1_000 })).not.toThrow();
  });

  it('the construction entry still refuses an unbounded wait after persistence is wired', () => {
    const port = new FakePersistence();
    const reg = registryWith(port, () => 1000);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => reg.subscribe({ agentId: 'agt_a', timeoutMs: bad })).toThrow(InvalidWaitError);
    }
    expect(port.rows.size).toBe(0);
  });
});

describe('R9-2: no port configured — behaviour unchanged', () => {
  it('subscribe / dispatch / sweep work with no persistence at all', () => {
    const reg = new TriggerRegistry(() => 1000);
    const { subscription } = reg.subscribe({
      agentId: 'agt_a',
      wakeOn: { kind: 'mailbox-any' },
      timeoutMs: 1_000,
    });
    expect(subscription.expiresAt).toBe(2_000);
    expect(reg.sweepExpired(2_000)).toHaveLength(1);
    expect(reg.size()).toBe(0);
  });
});
