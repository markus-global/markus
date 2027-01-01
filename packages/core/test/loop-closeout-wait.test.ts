/**
 * R9 — the close-out rule: after a turn the agent must have a wait, and the platform
 * fallback must never overwrite a wait that already exists.
 *
 * It is NOT loop-only any more (2027-01-01): `rest` is a loop-only tool, and a wait that
 * was matched by the event it waited for is consumed (`once`). So after a human_chat turn
 * an agent had no wait at all and no way to declare one — measured on the live instance:
 * 8 of 29 non-offline agents had none (CTO / Secretary had rest'ed at 14:43; the 14:44
 * human_chat matched and consumed it; the chat turn cannot call `rest`). The fallback
 * therefore hangs on the ONE end-of-turn point (`processMailboxItemCore`'s finally).
 *
 * Driven through the real `TriggerRegistry` + `restOn`, not a stub.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RoleTemplate } from '@markus/shared';
import { Agent } from '../src/agent.js';
import type { LLMRouter } from '../src/llm/router.js';

let tempDir: string;

const AGENT_ID = 'closeout-agent';

const MOCK_ROLE: RoleTemplate = {
  id: 'closeout-role',
  name: 'Closeout',
  description: 'loop close-out rule',
  category: 'engineering',
  systemPrompt: 'You are a close-out test agent.',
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
      id: AGENT_ID,
      name: 'Closeout Agent',
      roleId: 'worker',
      llmConfig: { modelMode: 'custom', primary: 'anthropic' },
      createdAt: new Date().toISOString(),
    } as never,
    role: MOCK_ROLE,
    llmRouter: makeMockRouter(),
    dataDir: tempDir,
  });
}

const closeOut = (a: Agent) =>
  (a as unknown as { ensureWaitAfterTurn(): void }).ensureWaitAfterTurn();

beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), 'markus-closeout-')); });
afterEach(() => { vi.restoreAllMocks(); rmSync(tempDir, { recursive: true, force: true }); });

describe('loop close-out — the fallback never overwrites an existing wait', () => {
  it('an existing wait survives the close-out untouched (same id, same wake condition)', () => {
    const agent = createAgent();
    const declared = agent.restOn({ wakeOn: { sourceType: 'human_chat' }, timeoutMs: 3_600_000 }).subscription;

    // The shape that broke in production: a turn that cannot declare a wait (the dream turn
    // outputs pure JSON) runs while the previous turn's wait is still pending.
    closeOut(agent);

    const live = agent.getSubscriptions();
    expect(live).toHaveLength(1);
    expect(live[0]!.id).toBe(declared.id);
    expect(live[0]!.wakeOn).toEqual({ sourceType: 'human_chat' });
  });

  it('with no wait at all the fallback registers an 8h deadline-only wait', () => {
    const agent = createAgent();

    closeOut(agent);

    const live = agent.getSubscriptions();
    expect(live).toHaveLength(1);
    expect(live[0]!.wakeOn).toBeUndefined();
    expect(live[0]!.note).toContain('平台兜底');
  });

  it('a turn whose wait was consumed by its matching event ends with a platform wait again', async () => {
    // NOT started on purpose: `start()` enqueues a [RESTARTED] system_event whose loop turn
    // has its own close-out, and that item being processed concurrently would re-arm a wait
    // for the WRONG reason (the assertion passed with the fix reverted — measured).
    const agent = createAgent();

    // 1) the agent rests on human_chat (once) — the shape CTO / Secretary were in at 14:43
    agent.restOn({ wakeOn: { sourceType: 'human_chat' }, timeoutMs: 3_600_000 });
    expect(agent.getSubscriptions()).toHaveLength(1);

    // 2) a human chat arrives -> the wait is CONSUMED (once)
    const item = agent.getMailbox().enqueue('human_chat', { summary: 'hi', content: 'hi' });
    expect(agent.getSubscriptions()).toHaveLength(0);

    // 3) the chat turn runs (in a chat session; `rest` is loop-only, so it cannot re-declare)
    await (agent as unknown as { processMailboxItemCore(i: unknown): Promise<unknown> })
      .processMailboxItemCore(item);

    // 4) the close-out put the agent back on a deadline wake
    const live = agent.getSubscriptions();
    expect(live).toHaveLength(1);
    expect(live[0]!.wakeOn).toBeUndefined();
  });
});
