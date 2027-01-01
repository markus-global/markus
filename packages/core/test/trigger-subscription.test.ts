import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Agent } from '../src/agent.js';
import { TriggerRegistry, matchesWakeCondition, normalizeWakeCondition } from '../src/trigger.js';
import type { TriggerEvent } from '../src/trigger.js';
import type { LLMRouter } from '../src/llm/router.js';
import type { RoleTemplate } from '@markus/shared';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * C8-C — `rest(wakeOn)`: wait for a real event, never poll.
 *
 * Contract (docs/records/cut8-c-single-clock-design-2026-11-14.md §3.4):
 *   · matching is a pure predicate over an event that already exists;
 *   · a subscription owns NO timer (registering N waits adds 0 timers);
 *   · expiry is swept by the agent's clock source (reported, not swallowed);
 *   · `rest` registers exactly one subscription and answers machine-readably;
 *   · a matching mailbox item fires `trigger:matched` once, a non-matching one never.
 *
 * Red before the change: neither the module nor the tool exists.
 */

let tempDir: string;

const MOCK_ROLE: RoleTemplate = {
  id: 'c8c-trigger-role',
  name: 'C8C Trigger Role',
  description: 'C8-C regression: rest(wakeOn) / subscriptions',
  category: 'engineering',
  systemPrompt: 'You are a C8-C trigger test agent.',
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
      id: 'c8c-trigger-agent',
      name: 'C8C Trigger Agent',
      roleId: 'worker',
      llmConfig: { modelMode: 'custom', primary: 'anthropic' },
      createdAt: new Date().toISOString(),
    } as never,
    role: MOCK_ROLE,
    llmRouter: makeMockRouter(),
    dataDir: tempDir,
  });
}

function event(sourceType: TriggerEvent['sourceType'], itemId = 'mbx-1'): TriggerEvent {
  return { type: 'mailbox:new-item', agentId: 'a1', sourceType, itemId };
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-c8c-trigger-'));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('matchesWakeCondition (pure)', () => {
  it('mailbox-type matches only that type', () => {
    const cond = { sourceType: 'human_chat' } as const;
    expect(matchesWakeCondition(cond, event('human_chat'))).toBe(true);
    expect(matchesWakeCondition(cond, event('task_status_update'))).toBe(false);
  });

  it('a condition names exactly one mailbox type — "any item" is not expressible', () => {
    // `mailbox-any` was a tautology on the event dimension: it said nothing about what
    // the agent is waiting for, so it could only ever wake it for irrelevant traffic.
    // With one variant there is no catch-all: a wait names a type, or it is deadline-only.
    expect(matchesWakeCondition({ sourceType: 'human_chat' }, event('review_request'))).toBe(false);
    expect(matchesWakeCondition({ sourceType: 'human_chat' }, event('human_chat'))).toBe(true);
  });

  it('ignores non-mailbox events', () => {
    const other = { type: 'clock:tick', agentId: 'a1', sourceType: 'human_chat', itemId: 'x' } as unknown as TriggerEvent;
    expect(matchesWakeCondition({ sourceType: 'human_chat' }, other)).toBe(false);
  });
});

describe('TriggerRegistry — match, expire (no timers)', () => {
  it('a match wakes the agent and reports it; the wait stays live until its deadline', () => {
    const reg = new TriggerRegistry('a1', () => 1000);
    const { subscription: sub } = reg.subscribe({
      wakeOn: { sourceType: 'human_chat' },
      timeoutMs: 3_600_000,
    });

    const first = reg.dispatch(event('human_chat'));
    expect(first.map(s => s.id)).toEqual([sub.id]);

    // NOT consumed: a match wakes, it does not end the wait. Consuming it is what wiped
    // out the deadline promise of a `rest(wakeOn: human_chat)` (live: 8 of 29 agents left
    // with no wait after a chat turn, which cannot re-declare one — `rest` is loop-only).
    expect(reg.size()).toBe(1);
    expect(reg.dispatch(event('human_chat')).map(s => s.id)).toEqual([sub.id]);
    // Still not "any type": the condition names ONE source type.
    expect(reg.dispatch(event('task_status_update'))).toHaveLength(0);
    // The deadline is what ends it.
    expect(reg.sweepExpired(1000 + 3_600_000 + 1).map(s => s.id)).toEqual([sub.id]);
    expect(reg.size()).toBe(0);
  });

  it('a deadline-only wait is not a catch-all: no event ever matches it', () => {
    // The other half of deleting `mailbox-any`: "no condition" must mean "nothing matches
    // me early", never "everything wakes me".
    const reg = new TriggerRegistry('a1', () => 1000);
    const { subscription } = reg.subscribe({ timeoutMs: 60_000 });
    for (const t of ['human_chat', 'task_status_update', 'review_request'] as const) {
      expect(reg.dispatch(event(t))).toHaveLength(0);
    }
    expect(reg.get(subscription.id)).toBeDefined();
  });

  it('never fires for another agent', () => {
    const reg = new TriggerRegistry('a1', () => 1000);
    reg.subscribe({ wakeOn: { sourceType: 'human_chat' } });
    const foreign = { ...event('human_chat'), agentId: 'a2' };
    expect(reg.dispatch(foreign)).toEqual([]);
  });

  it('sweepExpired drops and reports expired waits', () => {
    let now = 1000;
    const reg = new TriggerRegistry('a1', () => now);
    const { subscription: sub } = reg.subscribe({ wakeOn: { sourceType: 'human_chat' }, timeoutMs: 500 });

    now = 1600;
    const expired = reg.sweepExpired();
    expect(expired.map(s => s.id)).toEqual([sub.id]);
    expect(reg.size()).toBe(0);
    // A wait that expired must not match afterwards.
    expect(reg.dispatch(event('human_chat'))).toEqual([]);
  });

  it('registering subscriptions creates no timer at all', () => {
    vi.useFakeTimers();
    const reg = new TriggerRegistry('a1');
    for (let i = 0; i < 25; i++) {
      reg.subscribe({ wakeOn: { sourceType: 'human_chat' } });
    }
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('rest(wakeOn) tool on a live Agent', () => {
  it('registers exactly one subscription and answers machine-readably', async () => {
    const agent = createAgent();
    const rest = agent.getTools().get('rest');
    expect(rest).toBeDefined();

    const out = JSON.parse(await rest!.execute({
      wakeOn: { sourceType: 'task_status_update' },
      note: 'waiting for the review of C8-C',
    })) as Record<string, unknown>;

    expect(out['status']).toBe('resting');
    expect(out['wakeOn']).toEqual({ sourceType: 'task_status_update' });
    expect(typeof out['subscriptionId']).toBe('string');
    expect(out['note']).toBe('waiting for the review of C8-C');
    expect(agent.getSubscriptions()).toHaveLength(1);
  });

  it('an unusable wakeOn is downgraded to deadline-only and reported — never an error', async () => {
    // The deleted `mailbox-any` variant, an unknown kind, a bare object, a bad type: all of
    // them mean "I cannot tell what you are waiting for". Failing `rest` here would hand
    // the failure back to the agent, which then ends its turn with no wait at all — the
    // silent death this module exists to remove. So: register a deadline-only wait and SAY so.
    for (const bad of [{ kind: 'mailbox-any' }, { kind: 'bogus' }, {}, { sourceType: '' }, { sourceType: 42 }, 'human_chat', 7]) {
      const agent = createAgent();
      const rest = agent.getTools().get('rest')!;
      const out = JSON.parse(await rest.execute({ wakeOn: bad })) as Record<string, unknown>;

      expect(out['status'], `wakeOn=${JSON.stringify(bad)} must still rest`).toBe('resting');
      expect(out['wakeOn']).toBeUndefined();
      expect(typeof out['wakeOnIgnored']).toBe('string');
      expect(out['wakeOnIgnored'] as string).toMatch(/sourceType/);

      // The wait EXISTS and is a deadline-only one: the deadline is its only wake cause.
      const live = agent.getSubscriptions();
      expect(live).toHaveLength(1);
      expect(live[0]!.wakeOn).toBeUndefined();
      expect(Number.isFinite(live[0]!.expiresAt)).toBe(true);
    }
  });

  it('a pre-removal shape that DOES name a sourceType is adopted (extra fields ignored)', async () => {
    const agent = createAgent();
    const rest = agent.getTools().get('rest')!;
    const out = JSON.parse(await rest.execute({
      wakeOn: { kind: 'mailbox-type', sourceType: 'human_chat' },
    })) as Record<string, unknown>;

    expect(out['status']).toBe('resting');
    expect(out['wakeOn']).toEqual({ sourceType: 'human_chat' });
    expect(out['wakeOnIgnored']).toBeUndefined();
    expect(agent.getSubscriptions()[0]!.wakeOn).toEqual({ sourceType: 'human_chat' });
  });

  it('a matching mailbox item fires trigger:matched, a non-matching one never — and the wait stays live', async () => {
    const agent = createAgent();
    const rest = agent.getTools().get('rest')!;
    await rest.execute({ wakeOn: { sourceType: 'task_status_update' } });

    const matched: unknown[] = [];
    agent.getEventBus().on('trigger:matched', e => matched.push(e));

    agent.enqueueToMailbox('human_chat', { summary: 'unrelated', content: 'hi' });
    expect(matched).toHaveLength(0);

    agent.enqueueToMailbox('task_status_update', { summary: 'review ready', content: 'go' });
    expect(matched).toHaveLength(1);
    expect(matched[0]).toMatchObject({ agentId: 'c8c-trigger-agent' });

    // A match wakes, it does not end the wait: a second matching item wakes again and the
    // wait is still there (it ends at its deadline, on a new rest, or on cancel_wait).
    agent.enqueueToMailbox('task_status_update', { summary: 'again', content: 'go' });
    expect(matched).toHaveLength(2);
    expect(agent.getSubscriptions()).toHaveLength(1);
  });

  it('list_waits shows the wait and cancel_wait removes it', async () => {
    const agent = createAgent();
    const rest = agent.getTools().get('rest')!;
    const list = agent.getTools().get('list_waits')!;
    const cancel = agent.getTools().get('cancel_wait')!;

    const created = JSON.parse(await rest.execute({ wakeOn: { sourceType: 'human_chat' } })) as Record<string, unknown>;

    const listed = JSON.parse(await list.execute({})) as { waits: Array<{ subscriptionId: string }> };
    expect(listed.waits).toHaveLength(1);

    const cancelled = JSON.parse(await cancel.execute({ subscriptionId: created['subscriptionId'] })) as Record<string, unknown>;
    expect(cancelled['status']).toBe('cancelled');
    expect(agent.getSubscriptions()).toHaveLength(0);
  });
});

/**
 * R9：等待条件的**类型**校验洞。
 *
 * 旧实现只要求 `sourceType` 是**非空字符串**，于是 `mailbox_item` 这种根本不存在的类型
 * （真库里就有一行）被当成有效条件存下来 —— 它永远不会匹配任何事件（`TriggerEvent` 的
 * `sourceType` 恒是注册表里的键），却让这行等待看起来在「等 X」。条件不可满足 ≠ 无条件：
 * 一个永远不匹配的条件只能靠 deadline 唤醒，与「只等到期」在行为上相同，但前者谎称知道
 * 自己在等什么。所以：**不在 `MAILBOX_TYPE_REGISTRY` 里的 → 降级成 deadline-only + 原因**。
 */
describe('normalizeWakeCondition — 只接受注册表里真实存在的 sourceType', () => {
  it('不存在的类型（真库里的 `mailbox_item`）降级成 deadline-only 并给出原因', () => {
    for (const bogus of ['mailbox_item', 'task_status_updates', 'Human_Chat', '']) {
      const r = normalizeWakeCondition({ sourceType: bogus });
      expect(r.wakeOn, `${bogus} 不该被当成有效条件`).toBeUndefined();
      expect(r.ignored, `${bogus} 的降级必须带原因`).toBeTruthy();
    }
  });

  it('注册表里的真实类型正常采用，且不报 ignored', () => {
    for (const real of ['human_chat', 'task_status_update', 'system_event']) {
      const r = normalizeWakeCondition({ sourceType: real });
      expect(r.wakeOn).toEqual({ sourceType: real });
      expect(r.ignored).toBeUndefined();
    }
  });

  it('降级路径与现有形状一致：不抛错、结构仍可持久化（只有 ignored）', () => {
    const r = normalizeWakeCondition({ sourceType: 'mailbox_item' });
    expect(Object.keys(r).every(k => k === 'wakeOn' || k === 'ignored')).toBe(true);
  });
});
