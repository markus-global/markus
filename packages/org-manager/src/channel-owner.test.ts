/**
 * D4「谁该回这个频道」—— 表驱动验收（T7）
 *
 * 卡面要求覆盖三场景：**团队群 / 自建群有 owner / 自建群无 owner**。
 * 这里把这三条连同它们的边界（manager 是人、manager 为空、群不存在、
 * 频道 key 畸形、非群频道）一起做成一张表，逐行断言 owner **与来源**。
 *
 * 另外两条纪律用独立用例锁住：
 *   1. 纯函数：同一输入连调两次结果相同，且第二次不改任何数据。
 *   2. 端到端：owner 从**真实 sqlite 数据**里读出来，而不是从 mock 里。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openSqlite, closeSqlite, SqliteGroupChatRepo } from '@markus/storage';
import {
  classifyChannelKey,
  createChannelOwnerLookup,
  explainChannelOwner,
  resolveChannelOwner,
  type ChannelOwnerLookup,
} from './channel-owner.js';

type TeamSeed = { managerId?: string | null; managerType?: 'human' | 'agent' };

const TEAMS: Record<string, TeamSeed> = {
  team_agent: { managerId: 'agt_manager', managerType: 'agent' },
  team_human: { managerId: 'user_manager', managerType: 'human' },
  team_no_manager: { managerId: null },
  team_empty_manager: { managerId: '' },
};

const GROUPS: Record<string, { id: string; ownerId: string | null }> = {
  'group:custom:gc_with_owner': { id: 'gc_with_owner', ownerId: 'agt_owner' },
  'group:custom:gc_no_owner': { id: 'gc_no_owner', ownerId: null },
};

/** 只读 lookup 的测试替身：**没有任何写方法**，所以「纯」是结构保证，不是纪律。 */
function fakeLookup(reads?: { count: number }): ChannelOwnerLookup {
  return {
    getTeam: teamId => {
      if (reads) reads.count++;
      return TEAMS[teamId];
    },
    getGroupChatByChannelKey: channelKey => {
      if (reads) reads.count++;
      const g = GROUPS[channelKey];
      return g ? { id: g.id } : undefined;
    },
    getGroupOwner: groupChatId => {
      if (reads) reads.count++;
      const hit = Object.values(GROUPS).find(g => g.id === groupChatId);
      return hit?.ownerId ?? null;
    },
  };
}

interface Case {
  name: string;
  channelKey: string;
  ownerId: string | null;
  source: string;
  kind: 'team' | 'custom' | 'other';
}

const CASES: Case[] = [
  // ── 三场景之一：团队群 ────────────────────────────────────────────────
  { name: '团队群 · manager 是 agent ⇒ manager 兜底', channelKey: 'group:team_agent', ownerId: 'agt_manager', source: 'team_manager', kind: 'team' },
  { name: '团队群 · manager 是人 ⇒ 没有人欠 agent 回合', channelKey: 'group:team_human', ownerId: null, source: 'team_manager_is_human', kind: 'team' },
  { name: '团队群 · 无 manager ⇒ 不猜', channelKey: 'group:team_no_manager', ownerId: null, source: 'no_owner', kind: 'team' },
  { name: '团队群 · managerId 是空串 ⇒ 不猜', channelKey: 'group:team_empty_manager', ownerId: null, source: 'no_owner', kind: 'team' },
  { name: '团队群 · 团队不存在 ⇒ 不猜', channelKey: 'group:team_missing', ownerId: null, source: 'no_owner', kind: 'team' },
  // ── 三场景之二：自建群有 owner ────────────────────────────────────────
  { name: '自建群 · 有 owner ⇒ 该 owner 兜底', channelKey: 'group:custom:gc_with_owner', ownerId: 'agt_owner', source: 'group_role', kind: 'custom' },
  // ── 三场景之三：自建群无 owner ────────────────────────────────────────
  { name: '自建群 · 无 owner ⇒ null（绝不兜底成全员）', channelKey: 'group:custom:gc_no_owner', ownerId: null, source: 'no_owner', kind: 'custom' },
  { name: '自建群 · 群不存在 ⇒ null', channelKey: 'group:custom:gc_missing', ownerId: null, source: 'no_owner', kind: 'custom' },
  // ── 边界：key 形状与其它命名空间 ──────────────────────────────────────
  { name: '畸形 key `group:` ⇒ 不是团队频道', channelKey: 'group:', ownerId: null, source: 'not_a_group_channel', kind: 'other' },
  { name: '畸形 key `group:custom:` ⇒ 不是自建群', channelKey: 'group:custom:', ownerId: null, source: 'not_a_group_channel', kind: 'other' },
  { name: '人类 DM ⇒ 不产生 owner 义务', channelKey: 'dm:user_1:user_2', ownerId: null, source: 'not_a_group_channel', kind: 'other' },
  { name: 'notes 频道 ⇒ 不产生 owner 义务', channelKey: 'notes:agt_x', ownerId: null, source: 'not_a_group_channel', kind: 'other' },
  { name: '空 key ⇒ 不产生 owner 义务', channelKey: '', ownerId: null, source: 'not_a_group_channel', kind: 'other' },
];

describe('resolveChannelOwner —— 表驱动（团队群 / 自建群有 owner / 自建群无 owner）', () => {
  for (const c of CASES) {
    it(c.name, () => {
      const lookup = fakeLookup();
      const resolution = explainChannelOwner(c.channelKey, lookup);

      // ① 唯一入口 resolveChannelOwner 与详细版必须是同一个答案（同一份判定）。
      expect(resolveChannelOwner(c.channelKey, lookup)).toBe(c.ownerId);
      // ② 答案 + 来源 + 频道形状。
      expect(resolution.ownerId).toBe(c.ownerId);
      expect(resolution.source).toBe(c.source);
      expect(resolution.kind).toBe(c.kind);
      // ③ 不兜底成全员：没有 owner 时绝不能返回什么东西。
      if (c.ownerId === null) expect(resolution.ownerId).toBeNull();
    });
  }
});

describe('resolveChannelOwner —— 纯函数纪律', () => {
  it('同一输入连调两次，答案相同 (幂等)', () => {
    const lookup = fakeLookup();
    const first = resolveChannelOwner('group:custom:gc_with_owner', lookup);
    const second = resolveChannelOwner('group:custom:gc_with_owner', lookup);
    expect(first).toBe('agt_owner');
    expect(second).toBe(first);
  });

  it('纯函数只读不写：lookup 上不存在任何写方法（结构保证）', () => {
    const lookup = fakeLookup() as unknown as Record<string, unknown>;
    const mutators = Object.keys(lookup).filter(k => /set|write|update|clear|delete|insert/i.test(k));
    expect(mutators).toEqual([]);
  });

  it('判定是纯的：连调不改任何数据（真实库往返）', () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'markus-owner-pure-')), 'data.db');
    try {
      const db = openSqlite(dbPath);
      const repo = new SqliteGroupChatRepo(db);
      const gc = repo.create({
        orgId: 'default', name: 'pure', creatorId: 'user_1', creatorName: 'U',
        members: [{ id: 'agt_a', type: 'agent', name: 'A' }, { id: 'agt_b', type: 'agent', name: 'B' }],
        ownerId: 'agt_a',
      });
      const lookup = createChannelOwnerLookup({ getTeam: () => undefined, groupChatRepo: repo });
      const before = repo.getMembers(gc.id).map(m => `${m.memberId}:${m.role}`).sort();
      expect(resolveChannelOwner(gc.channelKey, lookup)).toBe('agt_a');
      expect(resolveChannelOwner(gc.channelKey, lookup)).toBe('agt_a');
      const after = repo.getMembers(gc.id).map(m => `${m.memberId}:${m.role}`).sort();
      expect(after).toEqual(before);
    } finally {
      closeSqlite();
      rmSync(join(dbPath, '..'), { recursive: true, force: true });
    }
  });
});

describe('classifyChannelKey', () => {
  const table: Array<[string, 'team' | 'custom' | 'other', string | undefined]> = [
    ['group:team_1', 'team', 'team_1'],
    ['group:custom:gc_1', 'custom', undefined],
    ['group:', 'other', undefined],
    ['group:custom:', 'other', undefined],
    ['dm:a:b', 'other', undefined],
  ];
  for (const [key, kind, teamId] of table) {
    it(`${key} => ${kind}`, () => {
      expect(classifyChannelKey(key)).toEqual({ kind, teamId });
    });
  }
});

// ─── 端到端：owner 从真实 sqlite 数据来 ────────────────────────────────────
describe('resolveChannelOwner —— 端到端（真实 sqlite）', () => {
  let tempDir: string;
  let repo: SqliteGroupChatRepo;

  beforeEach(() => {
    closeSqlite();
    tempDir = mkdtempSync(join(tmpdir(), 'markus-owner-e2e-'));
    repo = new SqliteGroupChatRepo(openSqlite(join(tempDir, 'data.db')));
  });

  afterEach(() => {
    closeSqlite();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const lookup = (teams: Record<string, TeamSeed>): ChannelOwnerLookup =>
    createChannelOwnerLookup({ getTeam: id => teams[id], groupChatRepo: repo });

  it('自建群建群时指定 owner ⇒ 立刻有数据答案', () => {
    const gc = repo.create({
      orgId: 'default', name: 'g1', creatorId: 'user_1', creatorName: 'U',
      members: [
        { id: 'user_1', type: 'human', name: 'U' },
        { id: 'agt_a', type: 'agent', name: 'A' },
      ],
      ownerId: 'agt_a',
    });
    expect(resolveChannelOwner(gc.channelKey, lookup({}))).toBe('agt_a');
  });

  it('自建群没指定 owner ⇒ null（不默认 creator，不兜底成全员）', () => {
    const gc = repo.create({
      orgId: 'default', name: 'g2', creatorId: 'user_1', creatorName: 'U',
      members: [
        { id: 'user_1', type: 'human', name: 'U' },
        { id: 'agt_a', type: 'agent', name: 'A' },
      ],
    });
    expect(resolveChannelOwner(gc.channelKey, lookup({}))).toBeNull();
  });

  it('改 owner 之后答案跟着变，且群里始终只有一个 owner', () => {
    const gc = repo.create({
      orgId: 'default', name: 'g3', creatorId: 'user_1', creatorName: 'U',
      members: [
        { id: 'agt_a', type: 'agent', name: 'A' },
        { id: 'agt_b', type: 'agent', name: 'B' },
      ],
      ownerId: 'agt_a',
    });
    expect(resolveChannelOwner(gc.channelKey, lookup({}))).toBe('agt_a');

    expect(repo.setOwner(gc.id, 'agt_b')).toBe(true);
    expect(resolveChannelOwner(gc.channelKey, lookup({}))).toBe('agt_b');
    expect(repo.getMembers(gc.id).filter(m => m.role === 'owner').map(m => m.memberId)).toEqual(['agt_b']);
  });

  it('团队群不读群成员表：owner 由 team.manager 派生', () => {
    // 即使这个团队群在群成员表里没有任何 role='owner'，答案依然来自 team.manager。
    const gc = repo.create({
      orgId: 'default', name: 'teamchat', creatorId: 'agt_a', creatorName: 'A',
      members: [{ id: 'agt_a', type: 'agent', name: 'A' }],
      channelKey: 'group:team_9',
    });
    expect(repo.getOwner(gc.id)).toBeNull();
    expect(resolveChannelOwner('group:team_9', lookup({ team_9: { managerId: 'agt_a', managerType: 'agent' } }))).toBe('agt_a');
  });

  it('团队群 manager 是人 ⇒ null', () => {
    expect(
      resolveChannelOwner('group:team_9', lookup({ team_9: { managerId: 'user_9', managerType: 'human' } }))
    ).toBeNull();
  });
});
