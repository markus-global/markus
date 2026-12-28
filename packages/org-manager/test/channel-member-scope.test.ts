/**
 * R13-T4 · guest / member 投递范围 —— 表驱动验收（channel-owner.test.ts 口径）。
 *
 * 卡面验收：「guest/member 投递范围有**表驱动测试**」。channel-membership.test.ts
 * 把同一批结构事实写成逐条 it()；这里把**同一张判定表**（capabilitiesForRole 是
 * 唯一判定点）摊成表逐行断言 —— 能力矩阵 / @ 解析 / 团队频道准入 / 投递范围四个
 * 面读同一张表，不各维护一份副本。
 *
 * 端到端节照 channel-owner.test.ts 口径：roleOf 从**真实 sqlite** group_chat_members
 * 读（角色唯一真源，与生产读口 api-server.ts:5225 同源），不是 mock。钉住两条
 * 生命周期纪律：① 外部人永远 guest —— 入频道必须显式传 'guest'；② 变 member
 * 只能显式邀请（setMemberRole），owner 行不吃这一套。
 *
 * 证伪（变异锚）：把 capabilitiesForRole 的 guest.canFanOut 翻成 true ⇒ ①矩阵行、
 * ④表第 3/4/6/9 行、⑤端到端第 1/3 用例必红；把 resolveMentions 的 guest 分支
 * 改成静默放行 ⇒ ②表第 3/4/7 行必红。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openSqlite, closeSqlite, SqliteGroupChatRepo } from '@markus/storage';
import {
  capabilitiesForRole,
  resolveMentions,
  rejectJoinTeamChannel,
  type ChannelMemberRole,
  type ChannelRosterMember,
} from '../src/channel-membership.js';
import { planGroupDelivery } from '../src/group-delivery.js';

// ─── ① 能力矩阵 ─────────────────────────────────────────────────────────────────

type CapCase = {
  role: ChannelMemberRole;
  canBeMentioned: boolean;
  canFanOut: boolean;
  canJoinTeamChannel: boolean;
  canSpeak: boolean;
};

const CAP_CASES: CapCase[] = [
  { role: 'owner', canBeMentioned: true, canFanOut: true, canJoinTeamChannel: true, canSpeak: true },
  { role: 'member', canBeMentioned: true, canFanOut: true, canJoinTeamChannel: true, canSpeak: true },
  // 外部人：只可发言（单点直聊），不可被 @ / 不扇出 / 不进团队频道。
  { role: 'guest', canBeMentioned: false, canFanOut: false, canJoinTeamChannel: false, canSpeak: true },
  // 运行时脏数据（类型系统外）：fail-closed 全 deny，不静默放行。
  { role: 'senior' as unknown as ChannelMemberRole, canBeMentioned: false, canFanOut: false, canJoinTeamChannel: false, canSpeak: false },
];

describe('capabilitiesForRole — 能力矩阵（表驱动）', () => {
  for (const c of CAP_CASES) {
    it(`${c.role} ⇒ mention=${c.canBeMentioned} fanout=${c.canFanOut} teamChannel=${c.canJoinTeamChannel} speak=${c.canSpeak}`, () => {
      expect(capabilitiesForRole(c.role)).toEqual({
        canBeMentioned: c.canBeMentioned,
        canFanOut: c.canFanOut,
        canJoinTeamChannel: c.canJoinTeamChannel,
        canSpeak: c.canSpeak,
      });
    });
  }
});

// ─── ② @ 解析 ───────────────────────────────────────────────────────────────────

const ROSTER: ChannelRosterMember[] = [
  { id: 'agt_owner', name: 'Owner', role: 'owner', type: 'agent' },
  { id: 'agt_member', name: 'Member', role: 'member', type: 'agent' },
  { id: 'agt_guest', name: 'Guest', role: 'guest', type: 'agent' },
  { id: 'user_guest', name: 'Outsider', role: 'guest', type: 'human' },
  { id: 'user_member', name: 'Insider', role: 'member', type: 'human' },
];

type MentionCase = { name: string; names: string[]; deliverable: string[]; rejected: string[] };

const MENTION_CASES: MentionCase[] = [
  { name: 'member ⇒ 可投递', names: ['Member'], deliverable: ['agt_member'], rejected: [] },
  { name: 'owner ⇒ 可投递', names: ['Owner'], deliverable: ['agt_owner'], rejected: [] },
  { name: 'guest ⇒ 带理由码拒绝（不静默丢）', names: ['Guest'], deliverable: [], rejected: ['Guest'] },
  { name: 'human guest ⇒ 同样拒绝', names: ['Outsider'], deliverable: [], rejected: ['Outsider'] },
  { name: 'human member ⇒ 不算投递目标也不拒绝（靠频道历史看见）', names: ['Insider'], deliverable: [], rejected: [] },
  { name: '不在花名册 ⇒ 跳过（既不算拒绝也不算点名）', names: ['Nobody'], deliverable: [], rejected: [] },
  { name: '混合 + 重复 ⇒ 投递去重、拒绝共存', names: ['Member', 'Guest', 'Member'], deliverable: ['agt_member'], rejected: ['Guest'] },
];

describe('resolveMentions — @ 解析（表驱动）', () => {
  for (const c of MENTION_CASES) {
    it(c.name, () => {
      const res = resolveMentions(c.names, ROSTER);
      expect(res.deliverableAgentIds).toEqual(c.deliverable);
      expect(res.rejected.map(r => r.name)).toEqual(c.rejected);
      for (const r of res.rejected) expect(r.reason).toBe('guest');
    });
  }
});

// ─── ③ 团队频道准入 ─────────────────────────────────────────────────────────────

const JOIN_CASES: Array<{ role: ChannelMemberRole; reject: 'guest' | null }> = [
  { role: 'owner', reject: null },
  { role: 'member', reject: null },
  { role: 'guest', reject: 'guest' },
];

describe('rejectJoinTeamChannel — 团队频道准入（表驱动）', () => {
  for (const c of JOIN_CASES) {
    it(`${c.role} ⇒ ${c.reject ?? '放行'}`, () => {
      expect(rejectJoinTeamChannel(c.role)).toBe(c.reject);
    });
  }
});

// ─── ④ 投递范围 ─────────────────────────────────────────────────────────────────

type DeliveryCase = {
  name: string;
  roleOf: Record<string, ChannelMemberRole | null>;
  mentionAgentIds: string[];
  ownerAgentId: string | null;
  senderId?: string;
  expectTargets: string[];
  expectAddressed: string[];
  expectOwner: string[];
  expectReason: 'mentions' | 'channel_owner' | 'no_recipient';
};

const DELIVERY_CASES: DeliveryCase[] = [
  {
    name: 'member 被点名 ⇒ 只投点名者（owner 不再额外收一份）',
    roleOf: { agt_m: 'member', agt_o: 'owner' }, mentionAgentIds: ['agt_m'], ownerAgentId: 'agt_o',
    expectTargets: ['agt_m'], expectAddressed: ['agt_m'], expectOwner: [], expectReason: 'mentions',
  },
  {
    name: 'owner 被点名 ⇒ 投递',
    roleOf: { agt_o: 'owner' }, mentionAgentIds: ['agt_o'], ownerAgentId: 'agt_o',
    expectTargets: ['agt_o'], expectAddressed: ['agt_o'], expectOwner: [], expectReason: 'mentions',
  },
  {
    name: 'guest 被点名（无 owner）⇒ 谁也不投（canFanOut=false）',
    roleOf: { agt_g: 'guest' }, mentionAgentIds: ['agt_g'], ownerAgentId: null,
    expectTargets: [], expectAddressed: [], expectOwner: [], expectReason: 'no_recipient',
  },
  {
    name: 'guest 被点名（有 owner）⇒ owner 兜底',
    roleOf: { agt_g: 'guest', agt_o: 'owner' }, mentionAgentIds: ['agt_g'], ownerAgentId: 'agt_o',
    expectTargets: ['agt_o'], expectAddressed: [], expectOwner: ['agt_o'], expectReason: 'channel_owner',
  },
  {
    name: '无点名 + owner ⇒ owner 兜底（只一个）',
    roleOf: { agt_o: 'owner' }, mentionAgentIds: [], ownerAgentId: 'agt_o',
    expectTargets: ['agt_o'], expectAddressed: [], expectOwner: ['agt_o'], expectReason: 'channel_owner',
  },
  {
    name: '无点名 + owner 是 guest ⇒ 谁也不投（兜底也要过同一张表）',
    roleOf: { agt_g: 'guest' }, mentionAgentIds: [], ownerAgentId: 'agt_g',
    expectTargets: [], expectAddressed: [], expectOwner: [], expectReason: 'no_recipient',
  },
  {
    name: '无点名 + 无 owner ⇒ 谁也不投（绝不补一个「全员」）',
    roleOf: { agt_m: 'member' }, mentionAgentIds: [], ownerAgentId: null,
    expectTargets: [], expectAddressed: [], expectOwner: [], expectReason: 'no_recipient',
  },
  {
    name: 'sender 在点名里 ⇒ 排除（绝不把发送者自己当投递对象）',
    roleOf: { usr_s: 'member', agt_m: 'member' }, mentionAgentIds: ['usr_s', 'agt_m'], ownerAgentId: null, senderId: 'usr_s',
    expectTargets: ['agt_m'], expectAddressed: ['agt_m'], expectOwner: [], expectReason: 'mentions',
  },
  {
    name: '非本频道成员（roleOf=null）被点名 ⇒ 谁也不投',
    roleOf: { agt_x: null }, mentionAgentIds: ['agt_x'], ownerAgentId: null,
    expectTargets: [], expectAddressed: [], expectOwner: [], expectReason: 'no_recipient',
  },
  {
    name: '未知角色 ⇒ fail-closed 谁也不投',
    roleOf: { agt_u: 'senior' as unknown as ChannelMemberRole }, mentionAgentIds: ['agt_u'], ownerAgentId: null,
    expectTargets: [], expectAddressed: [], expectOwner: [], expectReason: 'no_recipient',
  },
];

describe('planGroupDelivery — 投递范围（表驱动）', () => {
  for (const c of DELIVERY_CASES) {
    it(c.name, () => {
      const plan = planGroupDelivery({
        mentionAgentIds: c.mentionAgentIds,
        ownerAgentId: c.ownerAgentId,
        senderId: c.senderId ?? null,
        roleOf: id => c.roleOf[id] ?? null,
        isAgent: () => true,
      });
      expect(plan.targetAgentIds).toEqual(c.expectTargets);
      expect(plan.addressedTargetIds).toEqual(c.expectAddressed);
      expect(plan.ownerTargetIds).toEqual(c.expectOwner);
      expect(plan.reason).toBe(c.expectReason);
    });
  }
});

// ─── ⑤ 端到端：真实 sqlite（角色的唯一真源） ────────────────────────────────────

describe('guest/member — 端到端（真实 sqlite group_chat_members）', () => {
  let tempDir: string;
  let repo: SqliteGroupChatRepo;

  beforeEach(() => {
    closeSqlite();
    tempDir = mkdtempSync(join(tmpdir(), 'markus-scope-e2e-'));
    repo = new SqliteGroupChatRepo(openSqlite(join(tempDir, 'data.db')));
  });

  afterEach(() => {
    closeSqlite();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function seed(ownerId?: string): { gcId: string; channelKey: string } {
    const gc = repo.create({
      orgId: 'default', name: 'scope', creatorId: 'user_1', creatorName: 'U',
      members: [
        { id: 'user_1', type: 'human', name: 'U' },
        { id: 'agt_owner', type: 'agent', name: 'O' },
        { id: 'agt_guest', type: 'agent', name: 'G' },
      ],
      ...(ownerId ? { ownerId } : {}),
    });
    return { gcId: gc.id, channelKey: gc.channelKey };
  }

  it('外部人永远 guest：入频道须显式传 guest；变 member 只能显式邀请', () => {
    const { gcId, channelKey } = seed('agt_owner');
    // addMember 第 5 参省略 = 'member'；外部人显式传 'guest'。
    expect(repo.addMember(gcId, 'agt_ext', 'agent', 'E', 'guest')).toBe(true);
    expect(repo.getMemberRoleByChannel(channelKey, 'agt_ext')).toBe('guest');
    // 显式邀请 guest → member。
    expect(repo.setMemberRole(gcId, 'agt_ext', 'member')).toBe(true);
    expect(repo.getMemberRoleByChannel(channelKey, 'agt_ext')).toBe('member');
    // owner 行不吃 setMemberRole（owner 升降归 setOwner）。
    expect(repo.setMemberRole(gcId, 'agt_owner', 'guest')).toBe(false);
    // 非成员 ⇒ null（@ 解析 / 投递的唯一读口）。
    expect(repo.getMemberRoleByChannel(channelKey, 'agt_nobody')).toBeNull();
    // 重复 addMember = no-op（传输层不说谎）。
    expect(repo.addMember(gcId, 'agt_ext', 'agent', 'E', 'member')).toBe(false);
  });

  it('投递范围读真库：guest 被点名 ⇒ owner 兜底；显式邀请后 ⇒ 点名投递恢复', () => {
    const { gcId, channelKey } = seed('agt_owner');
    repo.addMember(gcId, 'agt_ext', 'agent', 'E', 'guest');
    // 与生产读口同源（api-server.ts:5225 roleOf）：group_chat_members.role。
    const roleOf = (id: string) => repo.getMemberRoleByChannel(channelKey, id);
    const isAgent = (id: string) => ['agt_owner', 'agt_ext'].includes(id);

    // 阶段 1：ext 还是 guest ⇒ 点名投不出去 ⇒ owner 兜底。
    const p1 = planGroupDelivery({ mentionAgentIds: ['agt_ext'], ownerAgentId: 'agt_owner', senderId: 'user_1', roleOf, isAgent });
    expect(p1).toEqual({
      targetAgentIds: ['agt_owner'], addressedTargetIds: [], ownerTargetIds: ['agt_owner'], fallbackTargetIds: [], reason: 'channel_owner',
    });

    // 阶段 2：显式邀请之后 ⇒ 点名投递恢复。
    expect(repo.setMemberRole(gcId, 'agt_ext', 'member')).toBe(true);
    const p2 = planGroupDelivery({ mentionAgentIds: ['agt_ext'], ownerAgentId: 'agt_owner', senderId: 'user_1', roleOf, isAgent });
    expect(p2).toEqual({
      targetAgentIds: ['agt_ext'], addressedTargetIds: ['agt_ext'], ownerTargetIds: [], fallbackTargetIds: [], reason: 'mentions',
    });
  });

  it('证伪锚：guest 被点名且无 owner ⇒ 谁也不投（翻 guest.canFanOut 必红）', () => {
    const { gcId, channelKey } = seed(); // 无 owner
    // create() 入组默认 member ⇒ 显式降 guest（角色的写者只有 addMember / setMemberRole）。
    expect(repo.setMemberRole(gcId, 'agt_guest', 'guest')).toBe(true);
    expect(repo.getMemberRoleByChannel(channelKey, 'agt_guest')).toBe('guest');
    const roleOf = (id: string) => repo.getMemberRoleByChannel(channelKey, id);
    const plan = planGroupDelivery({
      mentionAgentIds: ['agt_guest'], ownerAgentId: null, senderId: null, roleOf, isAgent: () => true,
    });
    expect(plan.reason).toBe('no_recipient');
    expect(plan.targetAgentIds).toEqual([]);
  });
});