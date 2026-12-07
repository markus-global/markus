/**
 * `rest` 的契约是「声明你在等的东西，**然后结束你的回合**」——工具自己的 description
 * 与返回值里的 hint 都是这么写的，loop 回合的提示词也要求「以 rest 收尾」。
 *
 * 但实现只登记等待、不结束回合：于是模型拿到工具结果后回合继续，它会再调一次 rest，
 * 而每次 rest 都 supersede 上一条等待（一个 agent 只留一条）——平台反复写新订阅行，
 * 直到 ToolLoopDetector 强行叫停。真机实测（2026-12-06 10:10，Markus 研发负责人）：
 * 7 秒内 8 次 rest，当天 71 次 rest/end_turn，每次空转还带一次 4 万 token 的往返。
 *
 * 这条测试锁的就是那个缺口：**登记成功 ⇒ 本回合不再发起新的 LLM 往返**。
 * 它同时断言「等待确实登记了」，否则「回合因为别的错误提前结束」也会让计数变小（假绿）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventBus } from '../src/events.js';
import { RoleLoader } from '../src/role-loader.js';
import { AgentManager } from '../src/agent-manager.js';
import type { LLMRouter } from '../src/llm/router.js';
import type { Agent } from '../src/agent.js';

/** mock 模型：第一 round 调 rest，之后一律收尾（防止无终止信号时跑到回合上限）。 */
let calls: number;

function makeMockRouter(): LLMRouter {
  calls = 0;
  const respond = () => {
    calls++;
    if (calls === 1) {
      return {
        content: 'Nothing new. Rest.',
        finishReason: 'tool_use',
        toolCalls: [{ id: 'call_rest_1', name: 'rest', arguments: { note: 'waiting for a human' } }],
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    }
    return { content: 'done', finishReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
  };
  return {
    defaultProviderName: 'anthropic',
    chat: vi.fn(async () => respond()),
    chatStream: vi.fn(async function* () {
      yield { type: 'done', ...respond() };
    }),
    resolveModalityCandidates: vi.fn(() => []),
    listProviders: vi.fn(() => ['anthropic']),
    getProvider: vi.fn(),
    getDefaultProvider: vi.fn(() => 'anthropic'),
    getActiveModelName: vi.fn(() => 'claude-test'),
    getActiveModelContextWindow: vi.fn(() => 200000),
    getActiveModelMaxOutput: vi.fn(() => 8000),
    getModelContextWindow: vi.fn(() => 200000),
    getModelMaxOutput: vi.fn(() => 8000),
    getModelCost: vi.fn(),
    isCompactionSupported: vi.fn(() => true),
    modelSupportsVision: vi.fn(() => false),
    ensureMarkusCatalogLoaded: vi.fn(async () => {}),
  } as unknown as LLMRouter;
}

let dataDir: string;
let rolesDir: string;
let roleLoader: RoleLoader;

async function makeAgent(): Promise<Agent> {
  const manager = new AgentManager({
    llmRouter: makeMockRouter(),
    roleLoader,
    dataDir,
    eventBus: new EventBus(),
  });
  return manager.createAgent({ name: 'Loop Worker', roleName: 'developer', orgId: 'org_x', tools: [] });
}

/** 等待的唯一事实源是注册表本身，不是工具返回的字符串。 */
function waitsOf(agent: Agent): unknown[] {
  return (agent as unknown as { triggers: { list(): unknown[] } }).triggers.list();
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'markus-rest-turn-'));
  rolesDir = mkdtempSync(join(tmpdir(), 'markus-rest-roles-'));
  roleLoader = new RoleLoader([rolesDir]);
  const roleDir = join(rolesDir, 'developer');
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(join(roleDir, 'ROLE.md'), '# Developer\nWrites code.');
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(rolesDir, { recursive: true, force: true });
});

describe('rest 结束回合（契约：declare the wait, then end your turn）', () => {
  it('登记成功之后不再发起新的 LLM 往返，且等待确实登记了', async () => {
    const agent = await makeAgent();

    await agent.handleMessage('Nothing to do.', undefined, undefined, {
      scenario: 'loop',
      allowedTools: new Set(['rest']),
    });

    // 回合在第一次工具结果后就该结束：第二次 LLM 往返正是空转的成本来源。
    expect(calls).toBe(1);
    expect(waitsOf(agent)).toHaveLength(1);
  });

  it('平台兜底登记的等待**不**代表 agent 声明了回合结束（两者不能共用一个信号）', async () => {
    const agent = await makeAgent();
    // 兜底走的是 restOn 本身；它只登记等待，不应产生「回合已被 agent 结束」的信号。
    (agent as unknown as { restOn(i: unknown): unknown }).restOn({ note: '平台兜底：回合未声明等待' });
    expect(waitsOf(agent)).toHaveLength(1);
  });
});