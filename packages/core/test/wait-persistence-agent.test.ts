/**
 * R9-2 — agent level: `stop()` is not a cancellation.
 *
 * The registry-level tests prove the write-through; this file proves the two agent-level
 * promises the card is about:
 *   1. stopping an agent (process goes away) leaves its unexpired wait in durable storage;
 *   2. a NEW agent instance over the same storage comes back holding that wait, and its
 *      own expiry sweep still wakes it;
 *   3. removing the agent for good is the place that cancels the wait (no orphan rows).
 *
 * Non-vacuity: putting `this.clearSubscriptions()` back into `stop()` turns these red.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { RoleTemplate } from '@markus/shared';
import { Agent } from '../src/agent.js';
import type { LLMRouter } from '../src/llm/router.js';
import type { PersistedSubscription, Subscription, SubscriptionPersistence } from '../src/trigger.js';

let tempDir: string;

const MOCK_ROLE: RoleTemplate = {
  id: 'r9-2-persistence-role',
  name: 'R9-2 Persistence',
  description: 'wait persistence at the agent level',
  category: 'engineering',
  systemPrompt: 'You are a persistence test agent.',
  defaultSkills: [],
  heartbeatChecklist: '- Check inbox',
  defaultPolicies: [],
  builtIn: false,
};

function makeMockRouter(): LLMRouter {
  return {
    chat: vi.fn(async () => ({ content: 'HEARTBEAT_OK', finishReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } })),
    chatStream: vi.fn(async () => ({ content: 'HEARTBEAT_OK', finishReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } })),
    getActiveModelContextWindow: () => 200000,
    getActiveModelName: () => 'test-model',
    getActiveModelMaxOutput: () => 8000,
    getModelContextWindow: () => 200000,
    getModelMaxOutput: () => 8000,
    getModelCost: () => undefined,
    isCompactionSupported: () => true,
    modelSupportsVision: () => false,
    listProviders: () => ['test'],
    getProvider: () => undefined,
    getDefaultProvider: () => 'test',
    defaultProviderName: 'test',
    resolveModalityCandidates: vi.fn(() => []),
  } as unknown as LLMRouter;
}

/** Mirrors the durable rule: one row per agent (the real table's PRIMARY KEY). */
class FakePersistence implements SubscriptionPersistence {
  rows = new Map<string, PersistedSubscription>();
  save(sub: PersistedSubscription): void { this.rows.set(sub.agentId, { ...sub }); }
  remove(id: string): void {
    for (const [agentId, row] of this.rows) if (row.id === id) this.rows.delete(agentId);
  }
  loadAll(): PersistedSubscription[] { return [...this.rows.values()].map(r => ({ ...r })); }
}

const AGENT_ID = 'r9-2-persist-agent';

function createAgent(id: string = AGENT_ID): Agent {
  return new Agent({
    config: {
      id,
      name: 'R9-2 Persistence Agent',
      roleId: 'worker',
      llmConfig: { modelMode: 'custom', primary: 'anthropic' },
      createdAt: new Date().toISOString(),
    } as never,
    role: MOCK_ROLE,
    llmRouter: makeMockRouter(),
    dataDir: tempDir,
  });
}

beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), 'markus-r9-2-agent-')); });
afterEach(() => { vi.restoreAllMocks(); rmSync(tempDir, { recursive: true, force: true }); });

describe('R9-2 (agent level): a declared wait survives the agent being stopped', () => {
  it('stop() keeps the durable row; a new instance restores it and still expires it', async () => {
    const port = new FakePersistence();

    // ── process 1: declare a short wait, then stop (nothing else is called) ──
    const first = createAgent();
    first.setSubscriptionPersistence(port);
    const { subscription: declared } = first.restOn({ wakeOn: { sourceType: 'human_chat' }, note: 'I will be back', timeoutMs: 5_000 });
    expect(port.rows.size).toBe(1);

    await first.stop();

    expect(port.rows.size, 'stop() must not delete an unexpired wait').toBe(1);
    expect(port.rows.get(AGENT_ID)!.id).toBe(declared.id);

    // ── process 2: a brand-new agent over the same storage ──
    const second = createAgent();
    second.setSubscriptionPersistence(port);

    const restored = second.getSubscriptions();
    expect(restored).toHaveLength(1);
    expect(restored[0]!.id).toBe(declared.id);
    expect(restored[0]!.expiresAt).toBe(declared.expiresAt);
    expect(restored[0]!.note).toBe('I will be back');

    // Expiry is still judged by the one sweep; the wake is a real mailbox item.
    const due = restored[0]!.expiresAt + 1;
    const expired = (second as unknown as { triggers: { sweepExpired(now: number): Array<{ id: string }> } })
      .triggers.sweepExpired(due);
    expect(expired.map(s => s.id)).toEqual([declared.id]);
    expect(port.rows.size).toBe(0);

    await second.stop();
  });

  it('removing the agent for good cancels the wait (no orphan rows restored forever)', async () => {
    const port = new FakePersistence();
    const agent = createAgent();
    agent.setSubscriptionPersistence(port);
    agent.restOn({ note: 'temporary', timeoutMs: 60_000 });
    expect(port.rows.size).toBe(1);

    // `AgentManager.removeAgent()` performs exactly this pair: stop, then explicit cancel.
    await agent.stop();
    expect(agent.clearSubscriptions()).toBe(1);
    expect(port.rows.size).toBe(0);
  });
});

/**
 * R9-2' — two agents, one storage: every wait (and every wake) belongs to its owner.
 *
 * The crosstalk this pins down: `setPersistence` loaded EVERY agent's rows into EVERY
 * registry, so A's clock woke B's wait into A's own mailbox and deleted B's row from
 * under B. Ownership makes a foreign row unrepresentable — asserted here with the
 * UNFILTERED registry read and with the production wake pair
 * (`sweepExpired` → `wakeForTriggerExpiry`), spying on the real mailbox.
 */
type ClockView = {
  triggers: { sweepExpired(now: number): Subscription[] };
  wakeForTriggerExpiry(sub: Subscription): void;
  mailbox: { enqueue(...args: unknown[]): unknown };
  listLive(): Array<{ agentId: string }>;
};

function clockOf(agent: Agent): ClockView {
  const view = agent as unknown as {
    triggers: { sweepExpired(now: number): Subscription[]; list(): Subscription[] };
    wakeForTriggerExpiry(sub: Subscription): void;
    mailbox: { enqueue(...args: unknown[]): unknown };
  };
  return {
    triggers: view.triggers,
    // Bind to the real agent: the wake pair reads `this.mailbox` at call time.
    wakeForTriggerExpiry: view.wakeForTriggerExpiry.bind(agent),
    mailbox: view.mailbox,
    listLive: () => view.triggers.list(),
  };
}

describe("R9-2' (agent level): two agents, one storage — each wake belongs to its owner", () => {
  it('B expiring wakes only B; A wait survives B clock and wakes A on its own', async () => {
    const port = new FakePersistence();
    const agentA = createAgent('r9-2-own-a');
    const agentB = createAgent('r9-2-own-b');
    agentA.setSubscriptionPersistence(port);
    agentB.setSubscriptionPersistence(port);

    agentA.restOn({ note: 'A waits', timeoutMs: 5_000 });
    const { subscription: subB } = agentB.restOn({ note: 'B waits', timeoutMs: 5_000 });
    expect(port.rows.size).toBe(2);

    // Both processes "die" and come back over the same storage.
    await agentA.stop();
    await agentB.stop();
    const rebornA = createAgent('r9-2-own-a');
    const rebornB = createAgent('r9-2-own-b');
    rebornA.setSubscriptionPersistence(port);
    rebornB.setSubscriptionPersistence(port);

    // UNFILTERED read: each restored registry holds exactly its own wait — under the old
    // rule A's registry held BOTH rows (loadAll, no owner filter).
    expect(clockOf(rebornA).listLive().map(s => s.agentId)).toEqual(['r9-2-own-a']);
    expect(clockOf(rebornB).listLive().map(s => s.agentId)).toEqual(['r9-2-own-b']);

    const clockA = clockOf(rebornA);
    const clockB = clockOf(rebornB);
    const enqA = vi.spyOn(clockA.mailbox, 'enqueue');
    const enqB = vi.spyOn(clockB.mailbox, 'enqueue');

    // B's clock sweeps first (production: each agent's own clock source runs the same
    // two statements — sweepExpired, then wakeForTriggerExpiry per returned sub).
    const due = subB.expiresAt + 1;
    const expiredB = clockB.triggers.sweepExpired(due);
    expect(expiredB.map(s => s.agentId)).toEqual(['r9-2-own-b']);
    for (const sub of expiredB) clockB.wakeForTriggerExpiry(sub);
    expect(enqB).toHaveBeenCalledTimes(1);
    expect(enqA).toHaveBeenCalledTimes(0); // B's clock woke nobody but B
    expect(port.rows.has('r9-2-own-a')).toBe(true); // A's row survived B's sweep

    // A's own clock then wakes A.
    const expiredA = clockA.triggers.sweepExpired(due);
    expect(expiredA.map(s => s.agentId)).toEqual(['r9-2-own-a']);
    for (const sub of expiredA) clockA.wakeForTriggerExpiry(sub);
    expect(enqA).toHaveBeenCalledTimes(1);
    expect(port.rows.size).toBe(0);

    await rebornA.stop();
    await rebornB.stop();
  });
});
