/**
 * T8 L1 · 「人类群消息 → mailbox」这条链的端到端单元断言。
 *
 * 为什么单独一个文件：`planGroupDelivery` 与 `AgentDelivery.deliver` 各自单测都有，
 * 但卡面要证的是**两者接起来之后**的范围与标记 —— 只有把 plan 的产出原样喂给 deliver，
 * 才能证明「无 @ ⇒ 只有 1 个人进 mailbox」「有 @ ⇒ 正好是被 @ 的那几个」
 * 「group 分支不再传 collectReply」这三件事同时成立。
 *
 * 事故背景：旧实现把一条人类群消息投给 `memberAgentIds` 全员 + `collectReply: true`，
 * 于是「人说话」= N 个回合 + N 条自动回写（设计稿 §1.3 / D4）。
 */

import { describe, it, expect, vi } from 'vitest';
import { AgentDelivery, NULL_WORK_UNITS, type DeliveryDeps } from '../src/agent-delivery.js';
import { planGroupDelivery } from '../src/group-delivery.js';

const MEMBERS = ['agt_a', 'agt_b', 'agt_c'];
const OWNER = 'agt_owner';

function makeDeps() {
  const enqueued: Array<{ agentId: string; payload: Record<string, unknown>; options?: Record<string, unknown> }> = [];
  const agents = new Map<string, { config: { name: string }; enqueueToMailbox: ReturnType<typeof vi.fn> }>();
  const ensure = (id: string) => {
    if (!agents.has(id)) {
      agents.set(id, {
        config: { name: `Agent ${id}` },
        enqueueToMailbox: vi.fn((_st: string, payload: Record<string, unknown>, options?: Record<string, unknown>) => {
          enqueued.push({ agentId: id, payload, options });
        }),
      });
    }
    return agents.get(id)!;
  };
  const deps: DeliveryDeps = {
    getAgent: (id: string) => ensure(id),
    persistReply: vi.fn(async () => 'cm_x'),
    broadcastReply: vi.fn(),
    workUnits: NULL_WORK_UNITS,
  };
  return { deps, enqueued };
}

/** 人类在群里说一句话：与 api-server 群分支同一条路径（plan → deliver）。 */
function humanGroupMessage(
  delivery: AgentDelivery,
  opts: { mentionIds?: string[]; ownerId?: string | null; earliestAgentId?: string; isAgent?: (id: string) => boolean },
) {
  const isAgent = opts.isAgent ?? ((id: string) => id !== 'user_human');
  const plan = planGroupDelivery({
    mentionAgentIds: opts.mentionIds ?? [],
    ownerAgentId: opts.ownerId ?? null,
    earliestAgentId: opts.earliestAgentId,
    senderId: 'user_human',
    isAgent,
    roleOf: (id: string) => (isAgent(id) ? 'member' : null),
  });
  const outcome = delivery.deliver({
    orgId: 'org-1',
    channelKey: 'group:custom:gc_1',
    fromAgentId: 'user_human',
    fromAgentName: 'Human',
    content: '这条群消息没有 @ 任何人',
    origin: 'human',
    targetAgentIds: plan.targetAgentIds,
    // 与 api-server 群分支同形：人类输入的是**名字**，`addressedTargetIds` 是解析出的 id。
    ...((opts.mentionIds ?? []).length > 0 ? { mentions: opts.mentionIds } : {}),
    ...(plan.addressedTargetIds.length > 0 ? { addressedTargetIds: plan.addressedTargetIds } : {}),
    ...(plan.ownerTargetIds.length > 0 ? { ownerTargetIds: plan.ownerTargetIds } : {}),
    ...(plan.fallbackTargetIds.length > 0 ? { fallbackTargetIds: plan.fallbackTargetIds } : {}),
    chainId: 'chain_1',
    depth: 1,
  });
  return { plan, outcome };
}

describe('人类群消息 → mailbox —— 范围恰好是「点名 / owner」的那几个人', () => {
  it('无 @ + 有 owner ⇒ mailbox 只有 1 项，且是 owner', () => {
    const { deps, enqueued } = makeDeps();
    const { plan, outcome } = humanGroupMessage(new AgentDelivery(deps), { ownerId: OWNER });
    expect(plan.targetAgentIds).toHaveLength(1);
    expect(outcome.deliveredTo).toEqual([OWNER]);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.agentId).toBe(OWNER);
  });

  it('有 @ ⇒ mailbox 项数 = 被 @ 的人数（3 个成员里只有 1 个被点名 ⇒ 1 项）', () => {
    const { deps, enqueued } = makeDeps();
    const { outcome } = humanGroupMessage(new AgentDelivery(deps), {
      mentionIds: ['agt_b'],
      ownerId: OWNER,
    });
    expect(outcome.deliveredTo).toEqual(['agt_b']);
    expect(enqueued).toHaveLength(1);
    // 群成员一共 3 个 + 1 个 owner：没有被 @ 的人一个都不许进 mailbox。
    for (const id of [...MEMBERS, OWNER]) {
      if (id === 'agt_b') continue;
      expect(enqueued.some(e => e.agentId === id)).toBe(false);
    }
  });

  it('有 @ 时 owner 也**不**额外收一份（点名是缩小范围，不是追加）', () => {
    const { deps, enqueued } = makeDeps();
    humanGroupMessage(new AgentDelivery(deps), { mentionIds: ['agt_a', 'agt_c'], ownerId: OWNER });
    expect(enqueued.map(e => e.agentId).sort()).toEqual(['agt_a', 'agt_c']);
  });

  it('无 @ 且无 owner 且无最早 agent 候选 ⇒ 0 项投递（消息仍留在频道历史里）', () => {
    const { deps, enqueued } = makeDeps();
    const { plan, outcome } = humanGroupMessage(new AgentDelivery(deps), { ownerId: null });
    expect(plan.reason).toBe('no_recipient');
    expect(outcome.state).toBe('undelivered');
    expect(outcome.deliveredTo).toEqual([]);
    expect(enqueued).toHaveLength(0);
  });

  it('无 @ 且无 owner ⇒ 只投最早创建的 agent 一个，并带 fallback 标记', () => {
    const { deps, enqueued } = makeDeps();
    const { plan, outcome } = humanGroupMessage(new AgentDelivery(deps), {
      ownerId: null,
      earliestAgentId: 'agt_a',
    });
    expect(plan.reason).toBe('earliest_agent');
    expect(plan.targetAgentIds).toEqual(['agt_a']);
    expect(plan.fallbackTargetIds).toEqual(['agt_a']);
    expect(outcome.deliveredTo).toEqual(['agt_a']);
    expect(enqueued).toHaveLength(1);
    const payload = enqueued[0]!.payload as { content: string; extra: Record<string, unknown> };
    expect(payload.content).toContain('[CHANNEL FALLBACK]');
    expect(payload.content).not.toContain('[CHANNEL OWNER]');
    expect(payload.extra['channelFallback']).toBe(true);
    expect(payload.extra['channelOwner']).toBeUndefined();
  });
});

describe('人类群消息 → mailbox —— 标记位（[MENTIONED] vs [CHANNEL OWNER]）', () => {
  it('owner 收到的正文是 [CHANNEL OWNER]，不是 [MENTIONED]', () => {
    const { deps, enqueued } = makeDeps();
    humanGroupMessage(new AgentDelivery(deps), { ownerId: OWNER });
    const content = String((enqueued[0]!.payload as { content: string }).content);
    expect(content).toContain('[CHANNEL OWNER]');
    expect(content).not.toContain('[MENTIONED]');
    const extra = (enqueued[0]!.payload as { extra: Record<string, unknown> }).extra;
    expect(extra['channelOwner']).toBe(true);
    expect(extra['directMention']).toBeUndefined();
  });

  it('被点名的人收到 [MENTIONED]，且不带 channelOwner 标记', () => {
    const { deps, enqueued } = makeDeps();
    humanGroupMessage(new AgentDelivery(deps), { mentionIds: ['agt_b'], ownerId: OWNER });
    const content = String((enqueued[0]!.payload as { content: string }).content);
    expect(content).toContain('[MENTIONED]');
    expect(content).not.toContain('[CHANNEL OWNER]');
    const extra = (enqueued[0]!.payload as { extra: Record<string, unknown> }).extra;
    expect(extra['directMention']).toBe(true);
    expect(extra['channelOwner']).toBeUndefined();
  });
});

describe('人类群消息 → mailbox —— 不再有「平台替你回」的通道', () => {
  it('群分支产出的投递没有待兑现的 promise（投递不替 agent 决定回不回）', () => {
    const { deps, enqueued } = makeDeps();
    humanGroupMessage(new AgentDelivery(deps), { ownerId: OWNER });
    const opts = enqueued[0]!.options as { runtime?: { responsePromise?: unknown } };
    expect(opts.runtime?.responsePromise).toBeUndefined();
  });

  it('deliver 的 sourceType 仍是 a2a_message（群消息照旧走 mailbox，不新开通道）', () => {
    const { deps } = makeDeps();
    const enqueued: string[] = [];
    const d = new AgentDelivery({
      ...deps,
      getAgent: (id: string) => ({
        config: { name: id },
        enqueueToMailbox: (st: string) => { enqueued.push(st); },
      }),
    });
    humanGroupMessage(d, { ownerId: OWNER });
    expect(enqueued).toEqual(['a2a_message']);
  });
});
