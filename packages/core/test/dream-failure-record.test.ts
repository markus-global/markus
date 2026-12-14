/**
 * DR3 / T4 #4 — 一次失败的 dream 不得被记成完成。
 *
 * 旧行为（本文件锁的新契约要防止的缺陷）：
 *   `dreamConsolidateMemory()` 内部把异常 catch 成一条 warn，然后**正常返回**，
 *   于是外层 `consolidateMemory()` 照旧执行 `recordDream(windowKey)` ——
 *   一次失败的梦被记成完成，窗口被烧掉，同一进程再也不会重试。
 *
 * 新契约（两条独立断言）：
 *   1. 内层不再吞异常：dream 回合失败必须抛出（可观测）；
 *   2. 外层只有在 dream **成功返回**后才 `recordDream(windowKey)`：
 *      失败 → `ran:false`、`persisted:false`、recordDream 零调用；
 *      下一次 tick 重试，成功后 recordDream 恰好记录一次。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Agent } from '../src/agent.js';
import type { LLMRouter } from '../src/llm/router.js';
import type { RoleTemplate } from '@markus/shared';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let tempDir: string;

const MOCK_ROLE: RoleTemplate = {
  id: 'dream-failure-role',
  name: 'Dream Failure Role',
  description: 'Dream failure coverage',
  category: 'engineering',
  systemPrompt: 'You are a dream failure coverage agent.',
  defaultSkills: [],
  heartbeatChecklist: '',
  defaultPolicies: [],
  builtIn: false,
};

function makeResponse(content: string, finishReason: string) {
  return { content, finishReason, toolCalls: undefined, usage: { inputTokens: 1, outputTokens: 1 } };
}

function makeRouter(): LLMRouter {
  return {
    chat: vi.fn(async () => makeResponse('Nothing to consolidate.', 'end_turn')),
    chatStream: vi.fn(async function* () {
      yield { type: 'done', content: '', finishReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    }),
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

function createAgent(router: LLMRouter): Agent {
  return new Agent({
    config: {
      id: 'dream-failure-agent',
      name: 'Dream Failure Agent',
      roleId: 'worker',
      llmConfig: { modelMode: 'custom', primary: 'anthropic' },
      createdAt: new Date().toISOString(),
    } as never,
    role: MOCK_ROLE,
    llmRouter: router,
    dataDir: tempDir,
  });
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-dream-failure-'));
  mkdirSync(join(tempDir, 'role'), { recursive: true });
  writeFileSync(join(tempDir, 'role', 'ROLE.md'), '# Role\n');
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('DR3 — 失败的 dream 不记窗口，下一轮重试', () => {
  it('dream 回合抛错时内层不再吞掉（可观测）', async () => {
    const agent = createAgent(makeRouter());
    await agent.start();
    const priv = agent as unknown as {
      dreamConsolidateMemory: (entries: unknown[], windowKey?: string) => Promise<void>;
      handleMessage: (...args: unknown[]) => Promise<unknown>;
    };
    // 让 dream 回合本身失败（无论上层如何实现，失败必须向上抛）
    vi.spyOn(priv, 'handleMessage').mockRejectedValueOnce(new Error('llm down'));
    await expect(
      priv.dreamConsolidateMemory(agent.getMemory().getEntries(), '2026-12-10'),
    ).rejects.toThrow('llm down');
    await agent.stop();
  });

  it('失败不 recordDream；同一窗口下一次 tick 重试并成功记录一次', async () => {
    const agent = createAgent(makeRouter());
    agent.getMemory().addEntry({
      id: 'obs_dream_fail_1',
      timestamp: new Date().toISOString(),
      type: 'note',
      content: 'An observation that triggers a (forced) dream cycle.',
    });
    await agent.start();

    const priv = agent as unknown as {
      consolidateMemory: (opts?: { force?: boolean }) => Promise<{ ran: boolean; windowKey: string; persisted: boolean }>;
      dreamConsolidateMemory: (entries: unknown[], windowKey?: string) => Promise<void>;
    };
    const recordSpy = vi.spyOn(agent.getMemory(), 'recordDream');
    // 第一次 dream 运行失败 → 外层不得记录窗口
    vi.spyOn(priv, 'dreamConsolidateMemory').mockRejectedValueOnce(new Error('dream run failed'));

    const first = await priv.consolidateMemory({ force: true });
    expect(first.ran).toBe(false);
    expect(first.persisted).toBe(false);
    expect(recordSpy).not.toHaveBeenCalled();

    // 第二次：真正重跑（spy 的一次性 reject 已用掉）→ 成功后才记录窗口，且只记一次
    const second = await priv.consolidateMemory({ force: true });
    expect(second.ran).toBe(true);
    expect(second.persisted).toBe(true);
    expect(recordSpy).toHaveBeenCalledTimes(1);
    expect(recordSpy).toHaveBeenCalledWith(second.windowKey);

    await agent.stop();
  });
});
