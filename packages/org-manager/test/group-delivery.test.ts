/**
 * D4 / T8 · 人类群消息投递范围的唯一判定点（`planGroupDelivery`）行为测试。
 *
 * 锁住四条不变量（对应卡面 L1）：
 *   ① 无 `@` ⇒ `targetAgentIds` 长度 **1**（= `resolveChannelOwner` 的那一个）；
 *   ② 有 `@` ⇒ `targetAgentIds` = `@` 集合（去重后），owner 不额外收一份；
 *   ③ 无 @、无 owner ⇒ 只投「最早创建的 agent 成员」这一个（**绝不兜底成全员**）；
 *   ④ 纯函数：同一输入两次调用答案逐位相同，且不改动输入。
 *
 * 事故背景（设计稿 §1.3）：旧实现把一条人类群消息投给 `team.memberAgentIds` 全员，
 * 于是「人说话」等于 N 个回合 + N 条自动回写。这里把范围收回到 1。
 */

import { describe, it, expect } from 'vitest';
import { pickEarliestCreatedAgent, planGroupDelivery, type GroupDeliveryInput } from '../src/group-delivery.js';

const AGENTS = new Set(['agt_manager', 'agt_a', 'agt_b', 'agt_c', 'agt_oldest']);
const isAgent = (id: string) => AGENTS.has(id);
const roleOf = (id: string): 'member' | null => (AGENTS.has(id) ? 'member' : null);

function plan(over: Partial<GroupDeliveryInput> = {}) {
  return planGroupDelivery({
    mentionAgentIds: [],
    ownerAgentId: null,
    senderId: 'user_human',
    isAgent,
    roleOf,
    ...over,
  });
}

describe('planGroupDelivery — 无 @ 时只投频道 owner（一条消息 ≤ 1 个义务）', () => {
  it('无 @ 且有 owner ⇒ 长度 1，且就是 owner 本身', () => {
    const p = plan({ ownerAgentId: 'agt_manager' });
    expect(p.targetAgentIds).toEqual(['agt_manager']);
    expect(p.targetAgentIds).toHaveLength(1);
    expect(p.reason).toBe('channel_owner');
    // owner 不是「被人类点名」——两个标记位互斥，否则 agent 读到的是假话。
    expect(p.addressedTargetIds).toEqual([]);
    expect(p.ownerTargetIds).toEqual(['agt_manager']);
  });

  it('一个 agent 管多个团队时，owner 义务仍然是 1 个（不按团队数乘）', () => {
    // 同一个 owner id 出现在多个 team 的 manager 位是允许的；投递侧只认这一个 id。
    const p = plan({ ownerAgentId: 'agt_manager' });
    expect(p.targetAgentIds).toHaveLength(1);
    expect(p.ownerTargetIds).toHaveLength(1);
  });

  it('owner 是 human（不可唤醒）⇒ 谁也不投，而不是把人 id 塞进 mailbox', () => {
    const p = plan({ ownerAgentId: 'user_human' });
    expect(p.targetAgentIds).toEqual([]);
    expect(p.reason).toBe('no_recipient');
  });
});

describe('planGroupDelivery — 有 @ 时只投被点名的人', () => {
  it('@ 两个人 ⇒ 正好这两个（owner 不额外收一份）', () => {
    const p = plan({ mentionAgentIds: ['agt_a', 'agt_b'], ownerAgentId: 'agt_manager' });
    expect(p.targetAgentIds).toEqual(['agt_a', 'agt_b']);
    expect(p.reason).toBe('mentions');
    expect(p.addressedTargetIds).toEqual(['agt_a', 'agt_b']);
    expect(p.ownerTargetIds).toEqual([]);
  });

  it('@ 一个人 ⇒ 长度 1（点名是缩小范围的唯一手段）', () => {
    const p = plan({ mentionAgentIds: ['agt_c'], ownerAgentId: 'agt_manager' });
    expect(p.targetAgentIds).toEqual(['agt_c']);
  });

  it('同一个人被 @ 两次 ⇒ 去重成 1（不会变成两个回合）', () => {
    const p = plan({ mentionAgentIds: ['agt_a', 'agt_a'] });
    expect(p.targetAgentIds).toEqual(['agt_a']);
  });

  it('@ 到不可投递的 id ⇒ 过滤掉；若因此空 ⇒ 回落 owner（点名解析失败不算静默丢弃）', () => {
    const p = plan({ mentionAgentIds: ['user_someone'], ownerAgentId: 'agt_manager' });
    expect(p.targetAgentIds).toEqual(['agt_manager']);
    expect(p.reason).toBe('channel_owner');
  });

  it('@ 到不存在的 agent ⇒ 直接过滤', () => {
    const p = plan({ mentionAgentIds: ['agt_ghost', 'agt_a'] });
    expect(p.targetAgentIds).toEqual(['agt_a']);
  });
});

describe('planGroupDelivery — 无 owner 只投最早创建的 agent（不兜底成全员）', () => {
  it('无 @ 且无 owner 但有 earliestAgent ⇒ 只投这一个', () => {
    const p = plan({ ownerAgentId: null, earliestAgentId: 'agt_oldest' });
    expect(p.targetAgentIds).toEqual(['agt_oldest']);
    expect(p.addressedTargetIds).toEqual([]);
    expect(p.ownerTargetIds).toEqual([]);
    expect(p.fallbackTargetIds).toEqual(['agt_oldest']);
    expect(p.reason).toBe('earliest_agent');
  });

  it('无 @ 且无 owner 且没有可投递的最早 agent ⇒ 空数组', () => {
    const p = plan({ ownerAgentId: null });
    expect(p.targetAgentIds).toEqual([]);
    expect(p.addressedTargetIds).toEqual([]);
    expect(p.ownerTargetIds).toEqual([]);
    expect(p.fallbackTargetIds).toEqual([]);
    expect(p.reason).toBe('no_recipient');
  });

  it('有 owner 时不走 earliest fallback（owner 存在只是发送者）', () => {
    const p = plan({ ownerAgentId: 'agt_manager', earliestAgentId: 'agt_a', senderId: 'agt_manager' });
    expect(p.targetAgentIds).toEqual([]);
    expect(p.reason).toBe('no_recipient');
  });

  it('不会因为「频道成员很多」而返回全员——本函数根本拿不到成员表', () => {
    // 结构保证：输入里没有 memberAgentIds，所以「兜底成全员」在类型上无法表达。
    const keys = Object.keys(plan({ ownerAgentId: 'agt_manager' }));
    expect(keys.sort()).toEqual(['addressedTargetIds', 'fallbackTargetIds', 'ownerTargetIds', 'reason', 'targetAgentIds']);
  });

  it('发送者自己（人类）绝不会被当成投递目标', () => {
    const p = plan({ mentionAgentIds: ['user_human'], ownerAgentId: 'user_human' });
    expect(p.targetAgentIds).toEqual([]);
  });
});

describe('planGroupDelivery — 纯函数纪律', () => {
  it('同一输入两次调用答案逐位相同', () => {
    const input: GroupDeliveryInput = {
      mentionAgentIds: ['agt_a', 'agt_b'],
      ownerAgentId: 'agt_manager',
      senderId: 'user_human',
      isAgent,
      roleOf,
    };
    expect(planGroupDelivery(input)).toEqual(planGroupDelivery(input));
  });

  it('不修改调用方传入的数组', () => {
    const mentionAgentIds = ['agt_a', 'agt_a'];
    const input: GroupDeliveryInput = { mentionAgentIds, ownerAgentId: null, isAgent, roleOf };
    planGroupDelivery(input);
    expect(mentionAgentIds).toEqual(['agt_a', 'agt_a']);
  });

  it('相同的 @ 集合、不同的顺序 ⇒ 目标顺序跟随输入（可预测、不重排）', () => {
    const ab = plan({ mentionAgentIds: ['agt_a', 'agt_b'] });
    const ba = plan({ mentionAgentIds: ['agt_b', 'agt_a'] });
    expect(ab.targetAgentIds).toEqual(['agt_a', 'agt_b']);
    expect(ba.targetAgentIds).toEqual(['agt_b', 'agt_a']);
  });
});


describe('pickEarliestCreatedAgent', () => {
  it('sorts by agents.created_at ascending, never by candidate input order', () => {
    expect(pickEarliestCreatedAgent([
      { id: 'agt_new', createdAt: '2026-12-04T11:15:24.755Z' },
      { id: 'agt_old', createdAt: '2026-03-12T15:21:31.242Z' },
      { id: 'agt_mid', createdAt: '2026-11-13T13:27:03.495Z' },
    ])).toBe('agt_old');
  });

  it('tie-breaks by added_at then id; missing timestamps sort last', () => {
    expect(pickEarliestCreatedAgent([
      { id: 'agt_b', createdAt: null, addedAt: '2026-12-01T00:00:00Z' },
      { id: 'agt_a', createdAt: null, addedAt: '2026-12-01T00:00:00Z' },
      { id: 'agt_c', createdAt: null, addedAt: '2026-12-02T00:00:00Z' },
    ])).toBe('agt_a');
  });

  it('returns null for an empty candidate list', () => {
    expect(pickEarliestCreatedAgent([])).toBeNull();
  });
});
