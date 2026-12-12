/**
 * D3 / T-E · Channel 的 member / guest 边界行为测试（卡面验收 4 条 + 能力表）。
 *
 * 这些断言在**结构承载之前注定红**：改动前 guest 没有结构概念，@ 解析与投递都按身份字段
 * 判，guest 被 @ 会被静默丢弃、guest 进团队频道无从拒绝。现在判定收口到 `channel-membership.ts`
 * 与 `planGroupDelivery` 的 `roleOf`，这里逐条钉住：
 *   ① guest 被 @ → 拒绝 + 可解释理由（不静默丢弃）
 *   ② member 被 @ → 入队（进入投递范围）
 *   ③ guest 进团队频道 → 拒绝
 *   ④ owner 特例仍生效（唯一兜底、可投递）
 *   ⑤ 投递也读结构角色：guest 即便混进点名也不投
 */

import { describe, it, expect } from 'vitest';
import {
  capabilitiesForRole,
  resolveMentions,
  rejectJoinTeamChannel,
  type ChannelRosterMember,
} from '../src/channel-membership.js';
import { planGroupDelivery } from '../src/group-delivery.js';
import type { GroupChatMemberRole } from '@markus/storage';

const roster: ChannelRosterMember[] = [
  { id: 'agt_owner', name: 'Owner', role: 'owner', type: 'agent' },
  { id: 'agt_member', name: 'Member', role: 'member', type: 'agent' },
  { id: 'human_member', name: 'HumanMember', role: 'member', type: 'human' },
  { id: 'guest_ext', name: 'ExternalGuest', role: 'guest', type: 'human' },
  { id: 'agt_guest', name: 'AgentGuest', role: 'guest', type: 'agent' },
];

describe('capabilitiesForRole — 唯一判定表', () => {
  it('owner / member：可被 @、可扇出、可进团队频道、可发言', () => {
    for (const role of ['owner', 'member'] as const) {
      expect(capabilitiesForRole(role)).toEqual({
        canBeMentioned: true,
        canFanOut: true,
        canJoinTeamChannel: true,
        canSpeak: true,
      });
    }
  });

  it('guest：只可发言，不可被 @、不可扇出、不可进团队频道', () => {
    expect(capabilitiesForRole('guest')).toEqual({
      canBeMentioned: false,
      canFanOut: false,
      canJoinTeamChannel: false,
      canSpeak: true,
    });
  });

  it('运行时未知角色 ⇒ 全 deny（fail-closed），不静默当 member', () => {
    const caps = capabilitiesForRole('bogus' as unknown as GroupChatMemberRole);
    expect(caps).toEqual({ canBeMentioned: false, canFanOut: false, canJoinTeamChannel: false, canSpeak: false });
  });
});

describe('resolveMentions — @ 解析的唯一执行点（读结构角色）', () => {
  it('① guest 被 @ ⇒ 拒绝且给出理由，不静默丢弃', () => {
    const r = resolveMentions(['ExternalGuest'], roster);
    expect(r.deliverableAgentIds).toEqual([]);
    expect(r.rejected).toHaveLength(1);
    expect(r.rejected[0].name).toBe('ExternalGuest');
    // 后端只发机器可读理由码，不发成品句子（文案在 web-ui locales）
    expect(r.rejected[0].reason).toBe('guest');
    expect(r.rejected[0].id).toBe('guest_ext');
  });

  it('② member 被 @ ⇒ 入队（agent 成员进入投递范围）', () => {
    const r = resolveMentions(['Member'], roster);
    expect(r.deliverableAgentIds).toEqual(['agt_member']);
    expect(r.rejected).toEqual([]);
  });

  it('人类 member 可被 @ 但不产生 mailbox 投递（不算拒绝、不算投递目标）', () => {
    const r = resolveMentions(['HumanMember'], roster);
    expect(r.deliverableAgentIds).toEqual([]);
    expect(r.rejected).toEqual([]);
  });

  it('不在花名册的名字 ⇒ 既不算点名也不拒绝（保留原契约）', () => {
    const r = resolveMentions(['Nobody'], roster);
    expect(r.deliverableAgentIds).toEqual([]);
    expect(r.rejected).toEqual([]);
  });

  it('同一 guest 重复 @ 只报一次拒绝；重复 member 去重', () => {
    const r = resolveMentions(['ExternalGuest', 'ExternalGuest', 'Member', 'Member'], roster);
    expect(r.rejected).toHaveLength(1);
    expect(r.deliverableAgentIds).toEqual(['agt_member']);
  });
});

describe('rejectJoinTeamChannel — guest 进团队频道的唯一判定', () => {
  it('③ guest 进团队频道 ⇒ 拒绝（返回理由码）', () => {
    expect(rejectJoinTeamChannel('guest')).toBe('guest');
  });

  it('member / owner 进团队频道 ⇒ 允许（null）', () => {
    expect(rejectJoinTeamChannel('member')).toBeNull();
    expect(rejectJoinTeamChannel('owner')).toBeNull();
  });
});

describe('planGroupDelivery — 投递也读结构角色（roleOf）', () => {
  const isAgent = () => true;

  it('guest 即便混进点名也不投递（结构闸在投递侧二次收口）', () => {
    const plan = planGroupDelivery({
      mentionAgentIds: ['agt_guest'],
      ownerAgentId: null,
      senderId: 'human_sender',
      roleOf: (id) => (id === 'agt_guest' ? 'guest' : 'member'),
      isAgent,
    });
    expect(plan.targetAgentIds).toEqual([]);
    expect(plan.reason).toBe('no_recipient');
  });

  it('④ owner 特例仍生效：无 @ 时只投 owner（一个，不按团队数乘）', () => {
    const plan = planGroupDelivery({
      mentionAgentIds: [],
      ownerAgentId: 'agt_owner',
      senderId: 'human_sender',
      roleOf: (id) => (id === 'agt_owner' ? 'owner' : null),
      isAgent,
    });
    expect(plan.targetAgentIds).toEqual(['agt_owner']);
    expect(plan.ownerTargetIds).toEqual(['agt_owner']);
    expect(plan.reason).toBe('channel_owner');
  });

  it('member 被点名 ⇒ 只投被点名者（guest 不混入）', () => {
    const plan = planGroupDelivery({
      mentionAgentIds: ['agt_member', 'agt_guest'],
      ownerAgentId: 'agt_owner',
      senderId: 'human_sender',
      roleOf: (id) => (id === 'agt_owner' ? 'owner' : id === 'agt_guest' ? 'guest' : 'member'),
      isAgent,
    });
    expect(plan.targetAgentIds).toEqual(['agt_member']);
    expect(plan.reason).toBe('mentions');
  });
});
