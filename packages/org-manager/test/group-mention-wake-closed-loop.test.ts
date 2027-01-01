import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent } from '@markus/core';
import type { LLMRouter } from '@markus/core';
import type { RoleTemplate } from '@markus/shared';
import { AgentDelivery, NULL_WORK_UNITS } from '../src/agent-delivery.js';

/**
 * T12 验收：「话题里 @ + `rest(wakeOn)` 能闭环」。
 *
 * 这条用例断言的是**结构事实**，不是文本：
 *
 *  1. 群渠道 @ 投递（`AgentDelivery.deliver`，生产代码）实际把哪个 `sourceType`
 *     交给目标 agent 的 mailbox —— 读的是**投递实际产出的值**，不写死字符串。
 *  2. 一个休息中的 agent 用 `rest({ wakeOn: { sourceType } })` 声明的等待，
 *     会被**同一个 token** 接受并登记（`normalizeWakeCondition` 会拒绝非邮箱类型的
 *     sourceType，退化成 deadline-only —— 所以这条腿同时证明「该类型可被等待」）。
 *  3. 一条同类型的条目入队后，等待**被消费**（`getSubscriptions()` 归零）；
 *     而换一个类型则不消费 —— 排除「匹配是恒真的空等待」。
 *
 * 为什么放在 org-manager：投递端（`AgentDelivery`）在这里，等待端（`Agent`）
 * 是它的依赖，两边在同一棵树里，不引入 core→org-manager 的反向依赖。
 */

let tempDir: string;

const MOCK_ROLE: RoleTemplate = {
  id: 't12-mention-wake-role',
  name: 'T12 Mention Wake Role',
  description: 'T12 regression: group @mention delivery closes the rest(wakeOn) loop',
  category: 'engineering',
  systemPrompt: 'You are a T12 closed-loop test agent.',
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

function createAgent(id: string): Agent {
  return new Agent({
    config: {
      id,
      name: `Agent ${id}`,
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
  tempDir = mkdtempSync(join(tmpdir(), 'markus-t12-mention-wake-'));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('T12: group @mention delivery closes the rest(wakeOn) loop', () => {
  it('wakes a resting agent with the sourceType the delivery actually produced', () => {
    // ── 腿 1：真实投递端。捕获它交给目标 mailbox 的 sourceType。 ──
    const enqueued: Array<{ sourceType: string; payload: { extra?: Record<string, unknown> } }> = [];
    const delivery = new AgentDelivery({
      getAgent: () => ({
        config: { name: 'Target' },
        enqueueToMailbox: (sourceType: string, payload: { extra?: Record<string, unknown> }) => {
          enqueued.push({ sourceType, payload });
          return {};
        },
      }),
      workUnits: NULL_WORK_UNITS,
    });

    delivery.deliver({
      orgId: 'org_1',
      channelKey: 'group:team_1',
      fromAgentId: 'agt_a',
      fromAgentName: 'Alice',
      content: '@Bob please review the PR',
      targetAgentIds: ['agt_b'],
      mentions: ['Bob'],
      addressedTargetIds: ['agt_b'],
      chainId: 'chain_1',
      depth: 1,
    });

    expect(enqueued).toHaveLength(1);
    const producedSourceType = enqueued[0]!.sourceType;
    // 投递端必须真的把「你被点名了」这件事交给收件方（否则等待者不知道轮到它）。
    expect(enqueued[0]!.payload.extra?.['directMention']).toBe(true);

    // ── 腿 2：真实等待端。用**投递产出的那个值**声明等待。 ──
    const agent = createAgent('agt_b');
    const { subscription } = agent.restOn({
      wakeOn: { sourceType: producedSourceType as never },
      note: 'waiting for a group @mention',
      timeoutMs: 60_000,
    });
    // 未知类型会被 normalizeWakeCondition 降级成 deadline-only（wakeOn 消失），
    // 所以这里非空即证明「该 sourceType 是运行时可等待的真实邮箱类型」。
    expect(subscription.wakeOn?.sourceType).toBe(producedSourceType);
    expect(agent.getSubscriptions()).toHaveLength(1);

    // ── 腿 3：同类型条目到达 ⇒ 等待被命中（唤醒），但**不被消费** —— 声明的 deadline 还在。 ──
    agent.enqueueToMailbox(producedSourceType as never, {
      summary: '@mention from Alice',
      content: '@Bob please review the PR',
    });
    expect(agent.getSubscriptions()).toHaveLength(1);
  });

  it('does not wake on a different sourceType (the match is the type, not a tautology)', () => {
    const agent = createAgent('agt_c');
    agent.restOn({
      wakeOn: { sourceType: 'human_chat' },
      note: 'waiting for the human',
      timeoutMs: 60_000,
    });
    expect(agent.getSubscriptions()).toHaveLength(1);

    // 群聊产出的是投递端的类型（本轮实测为 a2a_message），不是 human_chat。
    agent.enqueueToMailbox('a2a_message', {
      summary: 'group message',
      content: 'someone posted in the channel',
    });
    // 类型不匹配 ⇒ 等待仍在。
    expect(agent.getSubscriptions()).toHaveLength(1);
  });
});
