/**
 * R9 — the loop close-out rule: after a loop turn the agent must have a wait, and the
 * platform fallback must never overwrite a wait that already exists.
 *
 * This is the automated execution point for the rule that used to live inline in
 * `Agent#handleMessage`'s `daily_report` close-out, where nothing tested it. The rule is
 * driven through the real `TriggerRegistry` + `restOn`, not a stub.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RoleTemplate } from '@markus/shared';
import { Agent } from '../src/agent.js';
import type { LLMRouter } from '../src/llm/router.js';
import { loopSessionId } from '../src/session-target.js';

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

const closeOut = (a: Agent, sessionId: string) =>
  (a as unknown as { closeOutLoopTurn(s: string): void }).closeOutLoopTurn(sessionId);

beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), 'markus-closeout-')); });
afterEach(() => { vi.restoreAllMocks(); rmSync(tempDir, { recursive: true, force: true }); });

describe('loop close-out — the fallback never overwrites an existing wait', () => {
  it('an existing wait survives the close-out untouched (same id, same wake condition)', () => {
    const agent = createAgent();
    const declared = agent.restOn({ wakeOn: { sourceType: 'human_chat' }, timeoutMs: 3_600_000 }).subscription;

    // The shape that broke in production: a turn that cannot declare a wait (the dream turn
    // outputs pure JSON) runs while the previous turn's wait is still pending.
    closeOut(agent, loopSessionId(AGENT_ID));

    const live = agent.getSubscriptions();
    expect(live).toHaveLength(1);
    expect(live[0]!.id).toBe(declared.id);
    expect(live[0]!.wakeOn).toEqual({ sourceType: 'human_chat' });
  });

  it('with no wait at all the fallback registers an 8h deadline-only wait', () => {
    const agent = createAgent();

    closeOut(agent, loopSessionId(AGENT_ID));

    const live = agent.getSubscriptions();
    expect(live).toHaveLength(1);
    expect(live[0]!.wakeOn).toBeUndefined();
    expect(live[0]!.note).toContain('平台兜底');
  });

  it('a non-loop session never gets a platform wait', () => {
    const agent = createAgent();

    closeOut(agent, 'cs_not_a_loop_session');

    expect(agent.getSubscriptions()).toHaveLength(0);
  });
});
