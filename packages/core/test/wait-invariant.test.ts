import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Agent } from '../src/agent.js';
import { TriggerRegistry, SUBSCRIPTION_DEFAULT_TTL_MS, SUBSCRIPTION_MAX_TTL_MS } from '../src/trigger.js';
import type { LLMRouter } from '../src/llm/router.js';
import type { RoleTemplate } from '@markus/shared';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * R9-1 — "this wait must come back" has exactly ONE execution point.
 *
 * Root cause this locks down: `expiresAt = ttl > 0 ? at + ttl : null` offered an
 * unbounded wait while the module header claimed every wait has at least one wake
 * cause, and `dispatch()` kept a SECOND expiry judgment next to `sweepExpired()`.
 * The fix deletes the capability instead of guarding it:
 *
 *   · `Subscription.expiresAt` is always a finite number (the type cannot say "never");
 *   · `TriggerRegistry.subscribe()` is the only writer and validates the deadline at
 *     construction (rejecting `0`, negative, NaN, Infinity — not clamping: the platform
 *     must not rewrite the agent's stated window);
 *   · a new wait supersedes the previous one for the same agent (rest storm);
 *   · `dispatch()` is a pure match predicate and never judges expiry — `sweepExpired()`
 *     is the only place that compares `now >= expiresAt`.
 *
 * These assertions are red before the change: `timeoutMs: 0` used to produce a
 * `status: 'resting'` wait with `expiresAt: null`, two `rest` calls left two waits, and
 * `dispatch()` dropped an expired-but-unswept wait (a second expiry execution point).
 */

let tempDir: string;

const MOCK_ROLE: RoleTemplate = {
  id: 'r9-1-wait-invariant-role',
  name: 'R9-1 Wait Invariant Role',
  description: 'R9-1 regression: a wait always has a deadline',
  category: 'engineering',
  systemPrompt: 'You are an R9-1 wait-invariant test agent.',
  defaultSkills: [],
  heartbeatChecklist: '- Check inbox',
  defaultPolicies: [],
  builtIn: false,
};

function makeMockRouter(): LLMRouter {
  return {
    chat: vi.fn(async () => ({ content: 'ok', finishReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } })),
    chatStream: vi.fn(async () => ({ content: 'ok', finishReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } })),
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

/** Real assembly: Agent constructor wires createTriggerTools → restOn → TriggerRegistry. */
function createAgent(): Agent {
  return new Agent({
    config: {
      id: 'r9-1-wait-agent',
      name: 'R9-1 Wait Agent',
      roleId: 'worker',
      llmConfig: { modelMode: 'custom', primary: 'anthropic' },
      createdAt: new Date().toISOString(),
    } as never,
    role: MOCK_ROLE,
    llmRouter: makeMockRouter(),
    dataDir: tempDir,
  });
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-r9-1-wait-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('TriggerRegistry — a wait always has a deadline (an unusable lifetime is clamped, never rejected)', () => {
  it('timeoutMs: 0 still registers a wait — clamped to the default window', () => {
    const reg = new TriggerRegistry('a1', () => 1000);
    const { subscription, clamped } = reg.subscribe({ wakeOn: { kind: 'mailbox-any' }, timeoutMs: 0 });
    // The point of R9: the agent asked to sleep, so a wait MUST exist. Rejecting the call
    // would hand the failure back to the model, which then ends its turn with no wait —
    // the silent death this requirement exists to kill, one turn later.
    expect(reg.size()).toBe(1);
    expect(subscription.expiresAt).toBe(1000 + 8 * 3600_000);
    expect(clamped).toEqual({ requested: 0, appliedMs: SUBSCRIPTION_DEFAULT_TTL_MS, reason: 'invalid' });
  });

  it('negative, NaN and Infinity lifetimes are clamped the same way', () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const reg = new TriggerRegistry('a1', () => 1000);
      const { subscription, clamped } = reg.subscribe({ wakeOn: { kind: 'mailbox-any' }, timeoutMs: bad });
      expect(reg.size()).toBe(1);
      expect(Number.isFinite(subscription.expiresAt)).toBe(true);
      expect(subscription.expiresAt).toBe(1000 + SUBSCRIPTION_DEFAULT_TTL_MS);
      expect(clamped?.reason).toBe('invalid');
    }
  });

  it('an absurdly long lifetime is capped — finite, but never "effectively never"', () => {
    const reg = new TriggerRegistry('a1', () => 1000);
    const { subscription, clamped } = reg.subscribe({ timeoutMs: 1e12 });
    expect(subscription.expiresAt).toBe(1000 + SUBSCRIPTION_MAX_TTL_MS);
    expect(clamped).toEqual({ requested: 1e12, appliedMs: SUBSCRIPTION_MAX_TTL_MS, reason: 'too-large' });
  });

  it('an omitted lifetime takes the default window — never "no expiry"', () => {
    const reg = new TriggerRegistry('a1', () => 1000);
    const { subscription, clamped } = reg.subscribe({ wakeOn: { kind: 'mailbox-any' } });
    // Literal 8h, not `SUBSCRIPTION_DEFAULT_TTL_MS`: a self-referential assertion stays
    // green if the constant itself is changed to something wrong.
    expect(subscription.expiresAt).toBe(1000 + 8 * 3600_000);
    expect(Number.isFinite(subscription.expiresAt)).toBe(true);
    expect(clamped).toBeUndefined();
  });

  it('every wait the registry produces carries a finite deadline', () => {
    // Ownership (R9-2'): "every wait the registry produces" is per owner now — the
    // two-agent case lives in two registries, not in one shared map.
    const regA = new TriggerRegistry('a1', () => 5000);
    const regB = new TriggerRegistry('a2', () => 5000);
    const a = regA.subscribe({ wakeOn: { kind: 'mailbox-any' } }).subscription;
    const b = regB.subscribe({ timeoutMs: 1000 }).subscription;
    for (const sub of [a, b]) {
      expect(typeof sub.expiresAt).toBe('number');
      expect(Number.isFinite(sub.expiresAt)).toBe(true);
    }
    // The owner is stamped by the registry's identity, never claimed by the caller.
    expect(a.agentId).toBe('a1');
    expect(b.agentId).toBe('a2');
    // A wait with no condition still has exactly one wake cause: its deadline.
    expect(b.expiresAt).toBe(6000);
  });
});

describe('TriggerRegistry — at most one wait per agent (new declaration supersedes)', () => {
  it('a second declaration replaces the first and reports what it replaced', () => {
    const reg = new TriggerRegistry('a1', () => 1000);
    const first = reg.subscribe({ wakeOn: { kind: 'mailbox-type', sourceType: 'human_chat' }, timeoutMs: 1000 });
    const second = reg.subscribe({ wakeOn: { kind: 'mailbox-type', sourceType: 'task_status_update' }, timeoutMs: 2000 });

    expect(reg.list()).toHaveLength(1);
    expect(reg.list()[0]!.id).toBe(second.subscription.id);
    expect(reg.get(first.subscription.id)).toBeUndefined();
    expect(second.superseded.map(s => s.id)).toEqual([first.subscription.id]);
    // Other agents are untouched by a1's replacement — structurally: a2's wait lives in
    // a2's OWN registry (R9-2' ownership); a1's replacement cannot reach across.
    const regB = new TriggerRegistry('a2', () => 1000);
    regB.subscribe({ wakeOn: { kind: 'mailbox-any' }, timeoutMs: 1000 });
    expect(regB.list()).toHaveLength(1);
    expect(reg.list()[0]!.id).toBe(second.subscription.id); // still a1's second wait
  });
});

describe('rest tool on the real assembly chain', () => {
  it('an unusable lifetime still rests — clamped to the 8h default, never an error', async () => {
    const agent = createAgent();
    const rest = agent.getTools().get('rest');
    expect(rest).toBeDefined();

    const out = JSON.parse(String(await rest!.execute({ timeoutMs: 0, note: 'sleep forever' }))) as Record<string, unknown>;
    // `rest` must never fail: its meaning is "I am done, wake me later". An error here
    // leaves the agent ending its turn with no wait at all.
    expect(out['status']).toBe('resting');
    expect(typeof out['expiresAt']).toBe('string');
    expect(out['clamped']).toEqual({ requested: 0, appliedMs: 8 * 3600_000, reason: 'invalid' });
    expect(agent.getSubscriptions()).toHaveLength(1);
  });

  it('two rest calls in one turn leave exactly one wait — the last one declared', async () => {
    const agent = createAgent();
    const rest = agent.getTools().get('rest')!;

    await rest.execute({ wakeOn: { kind: 'mailbox-type', sourceType: 'human_chat' }, note: 'first' });
    const second = JSON.parse(String(await rest.execute({
      wakeOn: { kind: 'mailbox-type', sourceType: 'task_status_update' },
      note: 'second',
    }))) as Record<string, unknown>;

    const live = agent.getSubscriptions();
    expect(live).toHaveLength(1);
    expect(live[0].id).toBe(second['subscriptionId']);
    expect(live[0].note).toBe('second');

    // The superseded condition no longer matches; the live one does.
    const matched: unknown[] = [];
    agent.getEventBus().on('trigger:matched', e => matched.push(e));
    agent.enqueueToMailbox('human_chat', { summary: 'stale condition', content: 'hi' });
    expect(matched).toHaveLength(0);
    agent.enqueueToMailbox('task_status_update', { summary: 'review ready', content: 'go' });
    expect(matched).toHaveLength(1);
  });

  it('no rest call ever produces an unbounded wait through the tool', async () => {
    const agent = createAgent();
    const rest = agent.getTools().get('rest')!;
    const out = JSON.parse(String(await rest.execute({ note: 'deadline only' }))) as Record<string, unknown>;
    expect(out['status']).toBe('resting');
    expect(typeof out['expiresAt']).toBe('string');
    expect(out['expiresAt']).not.toBeNull();
    const [sub] = agent.getSubscriptions();
    expect(Number.isFinite(sub.expiresAt)).toBe(true);
  });
});

describe('expiry has exactly one execution point', () => {
  it('dispatch never judges expiry: an expired-but-unswept wait still matches', () => {
    let now = 1000;
    const reg = new TriggerRegistry('a1', () => now);
    const { subscription } = reg.subscribe({ wakeOn: { kind: 'mailbox-any' }, timeoutMs: 500 });

    now = 1600; // past the deadline, sweep has not run yet
    // Matching asks "does this event satisfy the condition"; expiry asks "is it due".
    // A second expiry judgment inside dispatch is exactly the defect this asserts against.
    expect(reg.dispatch({ type: 'mailbox:new-item', agentId: 'a1', sourceType: 'human_chat', itemId: 'm1' })
      .map(s => s.id)).toEqual([subscription.id]);
  });

  it('sweepExpired is the only expiry judge and reports what it dropped', () => {
    let now = 1000;
    const reg = new TriggerRegistry('a1', () => now);
    const { subscription } = reg.subscribe({ wakeOn: { kind: 'mailbox-any' }, timeoutMs: 500 });

    now = 1499;
    expect(reg.sweepExpired()).toHaveLength(0);
    now = 1500;
    expect(reg.sweepExpired().map(s => s.id)).toEqual([subscription.id]);
    expect(reg.size()).toBe(0);
    // Once swept, nothing can match it any more.
    expect(reg.dispatch({ type: 'mailbox:new-item', agentId: 'a1', sourceType: 'human_chat', itemId: 'm2' })).toEqual([]);
  });
});
