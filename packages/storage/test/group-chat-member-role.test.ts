/**
 * D3 / T-E · `group_chat_members.role` 的 member/guest 结构承载（数据层）。
 *
 * 锁三件事：
 * 1. **结构承载**：`addMember` 可显式写 guest；`getMemberRoleByChannel` / `listMembers`
 *    从这一列读角色，不再靠 `member_type` 反推。
 * 2. **显式邀请**：`setMemberRole` 只做 guest↔member；目标非成员返回 false（调用方须当 400）；
 *    owner 的升降仍归 `setOwner`，`setMemberRole` 不碰 owner（不制造第二个写者）。
 * 3. **幂等回填**：旧库（无 role 列）打开后存量行 = 'member'；脏值（非三人集合）打开后归一为
 *    'member'；重复打开不改任何真实行（幂等）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openSqlite, closeSqlite, SqliteGroupChatRepo } from '../src/sqlite-storage.js';

let tempDir: string;
let dbPath: string;

beforeEach(() => {
  closeSqlite();
  tempDir = mkdtempSync(join(tmpdir(), 'markus-member-role-'));
  dbPath = join(tempDir, 'data.db');
});

afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

function freshRepo(): { repo: SqliteGroupChatRepo; db: DatabaseSync } {
  const db = openSqlite(dbPath);
  return { repo: new SqliteGroupChatRepo(db), db };
}

/** 造一个自建群（group:custom:<id>）并返回它的 group_chat_id。 */
function seedGroup(repo: SqliteGroupChatRepo): string {
  const gc = repo.create({ orgId: 'default', channelKey: 'group:custom:gc_role', name: '角色测试群', creatorId: 'user_1', creatorName: '老板', members: [] });
  return gc.id;
}

describe('addMember / getMemberRoleByChannel / listMembers — 结构承载', () => {
  it('默认 role=member；显式传 guest 落 guest；按频道读回', () => {
    const { repo } = freshRepo();
    const gcId = seedGroup(repo);
    repo.addMember(gcId, 'agt_a', 'agent', 'A');
    repo.addMember(gcId, 'user_ext', 'human', '外部人', 'guest');

    expect(repo.getMemberRoleByChannel('group:custom:gc_role', 'agt_a')).toBe('member');
    expect(repo.getMemberRoleByChannel('group:custom:gc_role', 'user_ext')).toBe('guest');
    // 不是成员 ⇒ null（不可投递 / 不参与判定）
    expect(repo.getMemberRoleByChannel('group:custom:gc_role', 'nobody')).toBeNull();

    const roster = repo.listMembers('group:custom:gc_role');
    expect(roster.map(m => `${m.memberId}:${m.role}`).sort()).toEqual(['agt_a:member', 'user_ext:guest']);
    // 不存在的频道 ⇒ 空数组
    expect(repo.listMembers('group:custom:missing')).toEqual([]);
  });

  it('addMember 回传 inserted：已存在成员 + 显式 role 是 no-op（改 role 只走 setMemberRole）', () => {
    const { repo } = freshRepo();
    const gcId = seedGroup(repo);
    expect(repo.addMember(gcId, 'agt_a', 'agent', 'A')).toBe(true);
    // 已存在：INSERT OR IGNORE 不写，显式传 guest 也不会「升级/降级」
    expect(repo.addMember(gcId, 'agt_a', 'agent', 'A', 'guest')).toBe(false);
    expect(repo.getMemberRoleByChannel('group:custom:gc_role', 'agt_a')).toBe('member');
    // 要改角色走唯一写者 setMemberRole
    expect(repo.setMemberRole(gcId, 'agt_a', 'guest')).toBe(true);
    expect(repo.getMemberRoleByChannel('group:custom:gc_role', 'agt_a')).toBe('guest');
  });

  it('addMember 显式冲突目标：false 只表示「已存在」，约束违反必须抛错（不再被 OR IGNORE 吞）', () => {
    const { repo } = freshRepo();
    const gcId = seedGroup(repo);
    expect(repo.addMember(gcId, 'agt_a', 'agent', 'A')).toBe(true);
    expect(repo.addMember(gcId, 'agt_a', 'agent', 'A')).toBe(false); // 唯一合法的 false
    // member_type 违反 CHECK('human','agent')：第 3 种类型上线而旧库 CHECK 未同步时，不能静默读作「已存在」
    expect(() => repo.addMember(gcId, 'agt_x', 'robot' as unknown as 'agent', 'X')).toThrow();
    // NOT NULL 违反同样不得静默成 false
    expect(() => repo.addMember(gcId, 'agt_y', 'agent', null as unknown as string)).toThrow();
  });

  it('setOwner / clearOwner 只降 owner，绝不把 guest 提权成 member（B1 回归）', () => {
    const { repo } = freshRepo();
    const gcId = seedGroup(repo);
    repo.addMember(gcId, 'agt_a', 'agent', 'A');
    repo.addMember(gcId, 'agt_b', 'agent', 'B');
    repo.addMember(gcId, 'user_ext', 'human', '外部人', 'guest');

    expect(repo.setOwner(gcId, 'agt_a')).toBe(true);
    // 换 owner：旧 owner 降级，guest 不动
    expect(repo.setOwner(gcId, 'agt_b')).toBe(true);
    expect(repo.getMemberRoleByChannel('group:custom:gc_role', 'agt_a')).toBe('member');
    expect(repo.getMemberRoleByChannel('group:custom:gc_role', 'agt_b')).toBe('owner');
    expect(repo.getMemberRoleByChannel('group:custom:gc_role', 'user_ext')).toBe('guest');

    // 清 owner：同样不能抬 guest
    repo.clearOwner(gcId);
    expect(repo.getMemberRoleByChannel('group:custom:gc_role', 'agt_b')).toBe('member');
    expect(repo.getMemberRoleByChannel('group:custom:gc_role', 'user_ext')).toBe('guest');
  });
});

describe('setMemberRole — guest ↔ member 的显式邀请（owner 不在此列）', () => {
  it('guest → member 成功；非成员返回 false；owner 不被降级', () => {
    const { repo } = freshRepo();
    const gcId = seedGroup(repo);
    repo.addMember(gcId, 'user_ext', 'human', '外部人', 'guest');
    repo.addMember(gcId, 'agt_owner', 'agent', 'Owner');

    expect(repo.setMemberRole(gcId, 'user_ext', 'member')).toBe(true);
    expect(repo.getMemberRoleByChannel('group:custom:gc_role', 'user_ext')).toBe('member');

    // 非成员 ⇒ false（调用方必须当 400）
    expect(repo.setMemberRole(gcId, 'nobody', 'member')).toBe(false);

    // owner 的升降只归 setOwner：setMemberRole 碰不到 owner
    expect(repo.setOwner(gcId, 'agt_owner')).toBe(true);
    expect(repo.getMemberRoleByChannel('group:custom:gc_role', 'agt_owner')).toBe('owner');
    // 遇 owner 行返回 false（不「假装成功但没写」）
    expect(repo.setMemberRole(gcId, 'agt_owner', 'member')).toBe(false);
    expect(repo.getMemberRoleByChannel('group:custom:gc_role', 'agt_owner')).toBe('owner');
  });
});

describe('幂等回填 — 旧库升级 + 脏值归一', () => {
  function createLegacyDb(path: string): void {
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE group_chats (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL DEFAULT 'default',
        name TEXT NOT NULL,
        channel_key TEXT NOT NULL UNIQUE,
        creator_id TEXT NOT NULL,
        creator_name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE group_chat_members (
        group_chat_id TEXT NOT NULL REFERENCES group_chats(id) ON DELETE CASCADE,
        member_id TEXT NOT NULL,
        member_type TEXT NOT NULL,
        member_name TEXT NOT NULL,
        added_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (group_chat_id, member_id)
      );
      INSERT INTO group_chats (id, org_id, name, channel_key, creator_id, creator_name)
        VALUES ('gc_legacy', 'default', '旧群', 'group:custom:gc_legacy', 'user_1', '老板');
      INSERT INTO group_chat_members (group_chat_id, member_id, member_type, member_name)
        VALUES ('gc_legacy', 'agt_a', 'agent', 'A'),
               ('gc_legacy', 'user_1', 'human', '老板');
    `);
    db.close();
  }

  function rolesOf(db: DatabaseSync, gcId: string): Record<string, string> {
    const rows = db
      .prepare('SELECT member_id, role FROM group_chat_members WHERE group_chat_id = ? ORDER BY member_id')
      .all(gcId) as Array<{ member_id: string; role: string }>;
    return Object.fromEntries(rows.map(r => [r.member_id, r.role]));
  }

  it('旧库缺 role 列 ⇒ 打开后补列，存量行一律 member（引入 owner/guest 前谁都不特殊）', () => {
    createLegacyDb(dbPath);
    const db = openSqlite(dbPath);
    expect(rolesOf(db, 'gc_legacy')).toEqual({ agt_a: 'member', user_1: 'member' });
  });

  it('脏值（非三人集合）打开后 fail-closed 归一为 guest（与读侧 storedRole 同向），且幂等', () => {
    const db1 = openSqlite(dbPath);
    const repo = new SqliteGroupChatRepo(db1);
    const gcId = seedGroup(repo);
    repo.addMember(gcId, 'agt_x', 'agent', 'X');
    // 绕过 repo 直接写一个非法 role（模拟老库/外部写坏）
    db1.prepare("UPDATE group_chat_members SET role = 'weird' WHERE group_chat_id = ? AND member_id = 'agt_x'").run(gcId);
    closeSqlite();

    // 重新打开 ⇒ 迁移把脏值降权为 guest：不认识的角色不给权限（不是提权成 member）
    const db2 = openSqlite(dbPath);
    expect(rolesOf(db2, gcId)).toEqual({ agt_x: 'guest' });
    closeSqlite();

    // 再打开一次 ⇒ 幂等，值不变
    const db3 = openSqlite(dbPath);
    expect(rolesOf(db3, gcId)).toEqual({ agt_x: 'guest' });
  });
});
