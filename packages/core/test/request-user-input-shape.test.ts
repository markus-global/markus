import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { RoleTemplate } from '@markus/shared';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent } from '../src/agent.js';
import type { LLMRouter } from '../src/llm/router.js';

let tempDir: string;

const MOCK_ROLE: RoleTemplate = {
  id: 'shape-role',
  name: 'Shape Role',
  description: 'request_user_input param shape',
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
      id: 'shape-agent',
      name: 'Shape Agent',
      roleId: 'worker',
      llmConfig: { modelMode: 'custom', primary: 'anthropic' },
      createdAt: new Date().toISOString(),
    } as never,
    role: MOCK_ROLE,
    llmRouter: makeMockRouter(),
    dataDir: tempDir,
  });
  agent.setUserApprovalRequester(async () => ({ approved: true, selectedOption: 'a', comment: 'ok' }));
  return agent;
}

async function execTool(agent: Agent, args: Record<string, unknown>): Promise<string> {
  return (agent as unknown as {
    executeTool: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<string>;
  }).executeTool({ id: 'tc_shape', name: 'request_user_input', arguments: args });
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-rui-shape-'));
  mkdirSync(join(tempDir, 'role'), { recursive: true });
  writeFileSync(join(tempDir, 'role', 'ROLE.md'), '# Role\n');
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('request_user_input 参数形状：绝不静默丢弃选项（2026-12-13 实测事故）', () => {
  it('questions[] 与顶层 options 同时给、且 question 自带选项 ⇒ 报错并让 agent 重调', async () => {
    const raw = await execTool(createAgent(), {
      title: 'Ambiguous',
      questions: [{
        prompt: 'Pick one',
        input_type: 'choice',
        options: [{ id: 'x', label: 'X' }],
        allow_multiple: false,
        allow_freeform: false,
      }],
      options: [{ id: 'a', label: 'A' }],
      allow_multiple: false,
      allow_freeform: true,
    });
    const out = JSON.parse(raw);
    expect(out.status).toBe('error');
    expect(String(out.message)).toContain('questions');
    expect(String(out.message)).toContain('options');
    expect(String(out.message)).toMatch(/again/i);
  });

  it('choice 问题没有任何选项（且不允许自由文本）⇒ 报错，而不是渲染一个点不动的弹窗', async () => {
    const raw = await execTool(createAgent(), {
      title: 'Dead popup',
      questions: [{
        prompt: 'Pick one',
        input_type: 'choice',
        allow_multiple: false,
        allow_freeform: false,
      }],
    });
    const out = JSON.parse(raw);
    expect(out.status).toBe('error');
    expect(String(out.message)).toContain('questions[0].options');
  });

  it('唯一一个问题没选项 + 顶层 options ⇒ 无歧义，合并后正常发出（不报错）', async () => {
    const raw = await execTool(createAgent(), {
      title: 'Shorthand merge',
      questions: [{
        prompt: 'Pick one',
        allow_multiple: false,
        allow_freeform: false,
      }],
      options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    });
    const out = JSON.parse(raw);
    expect(out.status).not.toBe('error');
    expect(out.approved).toBe(true);
  });

  it('questions[i].options 正常传 ⇒ 正常发出', async () => {
    const raw = await execTool(createAgent(), {
      title: 'Well formed',
      questions: [{
        prompt: 'Pick one',
        input_type: 'choice',
        options: [{ id: 'a', label: 'A' }],
        allow_multiple: false,
        allow_freeform: false,
      }],
    });
    const out = JSON.parse(raw);
    expect(out.status).not.toBe('error');
    expect(out.approved).toBe(true);
  });
});
