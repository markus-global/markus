/**
 * Agent-level human-wait contract for `request_user_input`:
 *   while the tool is awaiting the human, the turn is registered as waiting
 *   (per worker) and an explicit Stop unblocks it instead of parking the worker
 *   forever. (`request_user_input` used to toggle an agent-wide boolean that the
 *   attention backstop sampled only at turn start — so it never applied.)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { RoleTemplate } from '@markus/shared';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent } from '../src/agent.js';
import type { LLMRouter } from '../src/llm/router.js';

let tempDir: string;

const MOCK_ROLE: RoleTemplate = {
  id: 'wait-role',
  name: 'Wait Role',
  description: 'human wait contract',
  category: 'engineering',
  systemPrompt: 'You are a test agent.',
  defaultSkills: [],
  heartbeatChecklist: '',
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
  const agent = new Agent({
    config: {
      id: 'wait-agent',
      name: 'Wait Agent',
      roleId: 'worker',
      llmConfig: { modelMode: 'custom', primary: 'anthropic' },
      createdAt: new Date().toISOString(),
    } as never,
    role: MOCK_ROLE,
    llmRouter: makeMockRouter(),
    dataDir: tempDir,
  });
  return agent;
}

type AttentionLike = {
  hasAnyHumanWait(): boolean;
  getCurrentWorkerId(): number;
  isAwaitingHuman(workerId: number): boolean;
};

async function execTool(agent: Agent, args: Record<string, unknown>): Promise<string> {
  return (agent as unknown as {
    executeTool: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<string>;
  }).executeTool({ id: 'tc_wait', name: 'request_user_input', arguments: args });
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-human-wait-'));
  mkdirSync(join(tempDir, 'role'), { recursive: true });
  writeFileSync(join(tempDir, 'role', 'ROLE.md'), '# Role\n');
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('request_user_input — per-worker human wait + Stop unblocks it', () => {
  it('while the ask is pending: registered as awaiting; Stop resolves it cancelled and clears the record', async () => {
    const agent = createAgent();
    let asked = false;
    agent.setUserApprovalRequester(() => {
      asked = true;
      return new Promise(() => { /* the human never answers */ });
    });
    const ac = (agent as unknown as { attentionController: AttentionLike }).attentionController;

    const pending = execTool(agent, {
      title: 'Which database?',
      questions: [{ id: 'q1', prompt: 'which?', input_type: 'text', allow_freeform: true }],
    });

    await vi.waitFor(() => expect(asked).toBe(true));
    expect(ac.hasAnyHumanWait()).toBe(true);
    expect(ac.isAwaitingHuman(ac.getCurrentWorkerId())).toBe(true);

    // Explicit Stop (user pressed Stop / agent stopped) must unblock the wait.
    agent.cancelActiveStream();

    const raw = await pending;
    const parsed = JSON.parse(raw) as { status: string; approved: boolean; comment?: string };
    expect(parsed.status).toBe('ok');
    expect(parsed.approved).toBe(false);
    expect(ac.hasAnyHumanWait()).toBe(false);
  });

  it('the requester receives an AbortSignal that fires on Stop (so HITL can cancel the pending card)', async () => {
    const agent = createAgent();
    let seenSignal: AbortSignal | undefined;
    agent.setUserApprovalRequester((opts) => {
      seenSignal = (opts as unknown as { signal?: AbortSignal }).signal;
      return new Promise(() => { /* never answers */ });
    });

    const pending = execTool(agent, {
      title: 'Which one?',
      questions: [{ id: 'q1', prompt: 'which?', input_type: 'text', allow_freeform: true }],
    });
    await vi.waitFor(() => expect(seenSignal).toBeDefined());
    expect(seenSignal?.aborted).toBe(false);

    agent.cancelActiveStream();
    await pending;
    expect(seenSignal?.aborted).toBe(true);
  });
});
