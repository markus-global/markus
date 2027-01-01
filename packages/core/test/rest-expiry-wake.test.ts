import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Agent } from '../src/agent.js';
import type { LLMRouter } from '../src/llm/router.js';
import type { RoleTemplate } from '@markus/shared';
import type { MailboxItem } from '@markus/shared';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * Forever Loop (M5) — a rest window that EXPIRES must wake the agent.
 *
 * Root cause this locks down: the `trigger-expiry` clock source only dropped the
 * subscription and emitted `trigger:expired` onto a bus with no consumer. Once the periodic
 * heartbeat machinery and the wakeup sweep were deleted there was **no periodic wake source
 * left at all**, so an agent following the LOOP CONTRACT (`rest` when the queue is empty) went
 * permanently silent — the matching half (`wakeForTriggerMatch`) delivered a turn, the expiring
 * half delivered nothing.
 *
 * The invariant is therefore symmetric: *matched* ⇒ one wake item, *expired* ⇒ one wake
 * item. Both ride the mailbox, so the wake turn has a stated reason instead of having to
 * infer it.
 *
 * These assertions are red before the fix: the sweep enqueues nothing, so `depth` stays 0.
 */

let tempDir: string;

const MOCK_ROLE: RoleTemplate = {
  id: 'fe-lock-rest-expiry-role',
  name: 'Rest Expiry Role',
  description: 'Forever Loop regression: rest(timeoutMs) expiry must wake',
  category: 'engineering',
  systemPrompt: 'You are a rest-expiry test agent.',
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

function createAgent(): Agent {
  return new Agent({
    config: {
      id: 'fe-lock-rest-agent',
      name: 'Rest Expiry Agent',
      roleId: 'worker',
      llmConfig: { modelMode: 'custom', primary: 'anthropic' },
      createdAt: new Date().toISOString(),
    } as never,
    role: MOCK_ROLE,
    llmRouter: makeMockRouter(),
    dataDir: tempDir,
  });
}

interface ClockShape {
  tick(at?: number): void;
  getStatus(): { sources: Array<{ name: string }> };
}

function clockOf(agent: Agent): ClockShape {
  return (agent as unknown as { clock: ClockShape }).clock;
}

/** Items whose payload marks them as a trigger-generated wake. */
function wakeItems(agent: Agent): MailboxItem[] {
  return agent.getMailbox().getQueuedItems()
    .filter(i => i.payload?.extra?.['triggerWake'] === true);
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-fe-lock-rest-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('rest(timeoutMs) expiry delivers a real wake (B1)', () => {
  it('the trigger-expiry clock source is mounted on the single AgentClock', async () => {
    const agent = createAgent();
    await agent.start();
    const names = clockOf(agent).getStatus().sources.map(s => s.name);
    expect(names).toContain('trigger-expiry');
    await agent.stop();
  });

  it('an expired wait enqueues exactly one system_event with triggerWake + the subscription id', async () => {
    const agent = createAgent();
    await agent.start();

    const { subscription: sub } = agent.restOn({ wakeOn: { sourceType: 'human_chat' }, timeoutMs: 1 });
    await sleep(10); // let it expire (real clock, 1ms TTL)

    const before = agent.getMailbox().depth;
    // Drive the ONE clock source synchronously — this is the production path, so
    // removing the enqueue (or the clock source) from the sweep turns this red.
    clockOf(agent).tick(Date.now() + 10 * 60_000);

    const items = agent.getMailbox().getQueuedItems();
    expect(agent.getMailbox().depth).toBe(before + 1);

    const wake = items.filter(i => i.payload?.extra?.['triggerWake'] === true);
    expect(wake).toHaveLength(1);
    expect(wake[0].sourceType).toBe('system_event');
    expect(wake[0].payload.extra?.['expiredSubscriptionId']).toBe(sub.id);
    // The reason must be legible in the turn text, not only in structured fields.
    expect(String(wake[0].payload.content)).toContain('expire');
    // The expiry wake IS the heartbeat patrol: the agent's own HEARTBEAT.md checklist must
    // be in THIS turn. Measured 2027-01-01: the loop session had 352 messages and 0 lines
    // of the checklist — the agent was woken, did check_mailbox, and rest'ed again.
    const content = String(wake[0].payload.content);
    expect(content).toContain('## Your Checklist');
    expect(content).toContain('- Check inbox'); // MOCK_ROLE.heartbeatChecklist

    // The wait is over: no live subscription left, so it can never wake twice.
    expect(agent.getSubscriptions()).toHaveLength(0);
    await agent.stop();
  });

  it('a live (not yet expired) wait produces no wake row', async () => {
    const agent = createAgent();
    await agent.start();

    agent.restOn({ wakeOn: { sourceType: 'human_chat' }, timeoutMs: 3_600_000 });
    const before = agent.getMailbox().depth;
    clockOf(agent).tick(Date.now() + 60_000);

    expect(wakeItems(agent)).toHaveLength(0);
    expect(agent.getMailbox().depth).toBe(before);
    expect(agent.getSubscriptions()).toHaveLength(1);
    await agent.stop();
  });

  /**
   * A rest may declare **no** wake condition — the deadline alone is the wake.
   *
   * `timeoutMs` is the second of the two wake causes the loop contract offers the agent
   * (`wakeOn` = "tell me when a signal arrives", `timeoutMs` = "at the latest, come back
   * and look"). The expiry handler used to open with `if (!sub.wakeOn) return`, copied
   * from the *match* path where "nothing to match" is true: the answer to "does this item
   * match?" is not the answer to "does this deadline wake?". With that guard an
   * unconditional wait expired into nothing — an agent that parked without a condition
   * could never come back, which is the exact silent death the expiry wake exists to
   * prevent. The loop close-out fallback (`Agent#handleMessage` → `restOn({ note })`)
   * declares precisely this shape, so the guard also disabled the platform's own fallback.
   */
  it('an unconditional rest (no wakeOn) still wakes at its deadline', async () => {
    const agent = createAgent();
    await agent.start();

    const { subscription: sub } = agent.restOn({ note: 'no condition, deadline only', timeoutMs: 1 });
    await sleep(10);

    clockOf(agent).tick(Date.now() + 10 * 60_000);

    const wake = wakeItems(agent);
    expect(wake).toHaveLength(1);
    expect(wake[0].payload.extra?.['expiredSubscriptionId']).toBe(sub.id);
    expect(String(wake[0].payload.content)).toContain('expire');
    expect(agent.getSubscriptions()).toHaveLength(0);
    await agent.stop();
  });

  it('the loop close-out fallback (8h window, note only) wakes when its window elapses', async () => {
    const agent = createAgent();
    await agent.start();

    // Register the exact shape the fallback registers, backdated so the 8h window has
    // already elapsed — real time cannot be advanced in a unit test, the deadline can.
    const triggers = (agent as unknown as {
      triggers: { subscribe(i: Record<string, unknown>): { subscription: { id: string } } };
    }).triggers;
    const note = '平台兜底：回合未声明等待（默认 8 小时，不因无关消息叫醒）';
    const { subscription: sub } = triggers.subscribe({
      note,
      now: Date.now() - 9 * 3_600_000,
      timeoutMs: 8 * 3_600_000,
    });

    clockOf(agent).tick(Date.now());

    const wake = wakeItems(agent);
    expect(wake).toHaveLength(1);
    expect(wake[0].payload.extra?.['expiredSubscriptionId']).toBe(sub.id);
    expect(String(wake[0].payload.content)).toContain('no wake condition');
    await agent.stop();
  });

  it('rest({ timeoutMs }) with no wake condition is accepted by the tool and wakes at the deadline', async () => {
    const agent = createAgent();
    await agent.start();

    const rest = agent.getTools().get('rest');
    expect(rest).toBeDefined();
    const raw = await rest!.execute({ timeoutMs: 1, note: 'tool path, deadline only' });
    const out = JSON.parse(String(raw));
    expect(out.status).toBe('resting');
    expect(out.subscriptionId).toBeTruthy();
    // No condition declared — the schema must not force a fake one (agents used to write
    // `mailbox-any` just to satisfy `required: ['wakeOn']`, which then woke them for
    // irrelevant traffic: 20/20 empty wakes in the loop fallback). That variant no longer
    // exists; the deadline-only shape above is the only "no condition" form.
    expect(out.wakeOn).toBeUndefined();

    await sleep(10);
    clockOf(agent).tick(Date.now() + 10 * 60_000);
    expect(wakeItems(agent)).toHaveLength(1);
    await agent.stop();
  });

  it('the same expiry is not re-delivered on the next tick (one wake per wait)', async () => {
    const agent = createAgent();
    await agent.start();

    agent.restOn({ wakeOn: { sourceType: 'human_chat' }, timeoutMs: 1 });
    await sleep(10);

    const clock = clockOf(agent);
    clock.tick(Date.now() + 10 * 60_000);
    const afterFirst = wakeItems(agent).length;

    clock.tick(Date.now() + 20 * 60_000);
    expect(wakeItems(agent).length).toBe(afterFirst);
    expect(afterFirst).toBe(1);
    await agent.stop();
  });

  it('a wait matched by its event is NOT consumed — the deadline wake still fires', async () => {
    const agent = createAgent();
    await agent.start();

    agent.restOn({ wakeOn: { sourceType: 'human_chat' }, timeoutMs: 50 });
    agent.getMailbox().enqueue('human_chat', { summary: 'hi', content: 'hi' });

    // The chat that woke the agent must not wipe out the deadline the agent declared:
    // `rest` is loop-only, so no chat turn could ever re-declare it (live: CTO / Secretary
    // rest'ed 14:43, the 14:44 human_chat consumed the wait, they were silent after that).
    expect(agent.getSubscriptions()).toHaveLength(1);

    await sleep(60); // the deadline elapses while the wait is (still) live
    const before = wakeItems(agent).length;
    clockOf(agent).tick(Date.now() + 2 * 3_600_000);
    const wakes = wakeItems(agent);
    expect(wakes.length).toBe(before + 1);
    expect(String(wakes[wakes.length - 1].payload.content)).toContain('## Your Checklist');
    await agent.stop();
  });
});
