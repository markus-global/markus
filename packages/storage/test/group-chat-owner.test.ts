/**
 * D4 · `group_chat_members.role` 的数据层（T7）。
 *
 * 这个文件锁四件事：
 *
 * 1. **升级路径是真的。** 第一个用例不从新库开始：先造一张**没有 role 列**的旧表、
 *    塞进两行真实形状的数据，再用真正的入口 `openSqlite` 打开 —— 列必须出现、
 *    旧行必须是 'member'（引入 owner 概念之前，谁都不兜底，'member' 是当时的真实语义，
 *    不是编造的历史）。
 * 2. **一个群最多一个 owner。** `setOwner` 换人时旧 owner 必须被降级，中间态不允许存在。
 * 3. **owner 只能是该群的 agent 成员。** 指不到人的 owner 一律拒绝（返回 false，
 *    调用方必须当成 400），不留幽灵 owner。
 * 4. **幂等。** 重复设置同一个 owner / 重复打开库都不改数据。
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
  tempDir = mkdtempSync(join(tmpdir(), 'markus-group-owner-'));
  dbPath = join(tempDir, 'data.db');
});

afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

/** 旧库形状：group_chat_members 没有 role 列（引入 D4 之前）。 */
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

function freshRepo(): { repo: SqliteGroupChatRepo; db: DatabaseSync } {
  const db = openSqlite(dbPath);
  return { repo: new SqliteGroupChatRepo(db), db };
}

function rolesOf(db: DatabaseSync, groupChatId: string): Record<string, string> {
  const rows = db
    .prepare('SELECT member_id, role FROM group_chat_members WHERE group_chat_id = ? ORDER BY member_id')
    .all(groupChatId) as Array<{ member_id: string; role: string }>;
  return Object.fromEntries(rows.map(r => [r.member_id, r.role]));
}

describe('group_chat_members.role — 升级路径（旧库 → 新库）', () => {
  it('旧库缺 role 列时自动补列，存量行一律 member，且没有 owner', () => {
    createLegacyDb(dbPath);

    const { repo, db } = freshRepo();

    // 列已补上
    const cols = db.prepare('PRAGMA table_info(group_chat_members)').all() as Array<{ name: string }>;
    expect(cols.map(c => c.name)).toContain('role');

    // 存量行没有被编造出 owner：全部 member
    expect(rolesOf(db, 'gc_legacy')).toEqual({ agt_a: 'member', user_1: 'member' });
    expect(repo.getOwner('gc_legacy')).toBeNull();
    expect(repo.getOwnerByChannelKey('group:custom:gc_legacy')).toBeNull();
  });

  it('补列后可以正常指定 owner（升级后不是死表）', () => {
    createLegacyDb(dbPath);
    const { repo } = freshRepo();

    expect(repo.setOwner('gc_legacy', 'agt_a')).toBe(true);
    expect(repo.getOwner('gc_legacy')).toBe('agt_a');
  });

  it('重复打开库不改变已有 owner（迁移幂等）', () => {
    createLegacyDb(dbPath);
    const first = freshRepo();
    first.repo.setOwner('gc_legacy', 'agt_a');
    const before = rolesOf(first.db, 'gc_legacy');
    closeSqlite();

    const second = freshRepo();
    expect(rolesOf(second.db, 'gc_legacy')).toEqual(before);
    expect(second.repo.getOwner('gc_legacy')).toBe('agt_a');
  });
});

describe('SqliteGroupChatRepo.setOwner — 唯一写者、一个群一个 owner', () => {
  function seedGroup(): { repo: SqliteGroupChatRepo; db: DatabaseSync; gcId: string } {
    const { repo, db } = freshRepo();
    const gc = repo.create({
      orgId: 'default',
      name: '自建群',
      creatorId: 'user_1',
      creatorName: '老板',
      members: [
        { id: 'user_1', type: 'human', name: '老板' },
        { id: 'agt_a', type: 'agent', name: 'A' },
        { id: 'agt_b', type: 'agent', name: 'B' },
      ],
    });
    return { repo, db, gcId: gc.id };
  }

  it('建群时指定 owner 即生效，其余成员是 member', () => {
    const { repo, db } = freshRepo();
    const gc = repo.create({
      orgId: 'default',
      name: '自建群',
      creatorId: 'user_1',
      creatorName: '老板',
      members: [
        { id: 'user_1', type: 'human', name: '老板' },
        { id: 'agt_a', type: 'agent', name: 'A' },
      ],
      ownerId: 'agt_a',
    });
    expect(repo.getOwner(gc.id)).toBe('agt_a');
    expect(rolesOf(db, gc.id)).toEqual({ agt_a: 'owner', user_1: 'member' });
    expect(gc.members.find(m => m.memberId === 'agt_a')?.role).toBe('owner');
  });

  it('不指定 owner ⇒ 没有 owner（不猜、不默认成 creator）', () => {
    const { repo, db, gcId } = seedGroup();
    expect(repo.getOwner(gcId)).toBeNull();
    expect(Object.values(rolesOf(db, gcId))).toEqual(['member', 'member', 'member']);
  });

  it('换 owner：旧 owner 被降级，任何时刻只有一个 owner', () => {
    const { repo, db, gcId } = seedGroup();
    repo.setOwner(gcId, 'agt_a');
    expect(rolesOf(db, gcId)).toMatchObject({ agt_a: 'owner', agt_b: 'member' });

    repo.setOwner(gcId, 'agt_b');
    const roles = rolesOf(db, gcId);
    expect(roles['agt_b']).toBe('owner');
    expect(roles['agt_a']).toBe('member');
    expect(Object.values(roles).filter(r => r === 'owner')).toHaveLength(1);
  });

  it('幂等：重复设置同一个 owner 不改数据也不报错', () => {
    const { repo, db, gcId } = seedGroup();
    repo.setOwner(gcId, 'agt_a');
    const before = rolesOf(db, gcId);
    expect(repo.setOwner(gcId, 'agt_a')).toBe(true);
    expect(repo.setOwner(gcId, 'agt_a')).toBe(true);
    expect(rolesOf(db, gcId)).toEqual(before);
  });

  it('拒绝非成员：库里不会留下指不到人的 owner', () => {
    const { repo, db, gcId } = seedGroup();
    repo.setOwner(gcId, 'agt_a');

    expect(repo.setOwner(gcId, 'agt_ghost')).toBe(false);
    // 失败的写入不能顺手把原 owner 降掉 —— 校验先于写入，整张表零变化。
    const roles = rolesOf(db, gcId);
    expect(roles['agt_a']).toBe('owner');
    expect(roles['agt_ghost']).toBeUndefined();
  });

  it('拒绝人类成员（只有 agent 才欠回合）', () => {
    const { repo, gcId } = seedGroup();
    expect(repo.setOwner(gcId, 'user_1')).toBe(false);
    expect(repo.getOwner(gcId)).toBeNull();
  });

  it('clearOwner 清空后回到"没人兜底"，且再次设置仍然有效', () => {
    const { repo, db, gcId } = seedGroup();
    repo.setOwner(gcId, 'agt_a');
    repo.clearOwner(gcId);
    expect(repo.getOwner(gcId)).toBeNull();
    expect(Object.values(rolesOf(db, gcId))).toEqual(['member', 'member', 'member']);

    expect(repo.setOwner(gcId, 'agt_b')).toBe(true);
    expect(repo.getOwner(gcId)).toBe('agt_b');
  });

  it('移除 owner 成员后该群回到没有 owner（不自动转给别人）', () => {
    const { repo, gcId } = seedGroup();
    repo.setOwner(gcId, 'agt_a');
    repo.removeMember(gcId, 'agt_a');
    expect(repo.getOwner(gcId)).toBeNull();
  });
});
