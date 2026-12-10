/**
 * 删除异步化 · `deletion_jobs` 的 DB 层契约（真实 SQLite，不是 mock）
 *
 * 守四件事：
 *   1. 枚举由 DB 强制（kind/status 的 CHECK）—— TS 联合类型挡不住脏值，
 *      一个字符写错就让这行永久掉出「还欠着活」，静默变孤儿目录；
 *   2. `claimNext` 是条件更新（原子认领），attempts 只加一次；
 *   3. 租约回收：过期才回收、未过期不碰、达上限置 failed；
 *   4. `requeue` 只接受 failed，且 labels write-once（重投不刷新）。
 *
 * 另有一条「列形一致」断言：DDL 的列集合必须与 `DeletionJobRow` 的映射完全一致，
 * 否则将来加列忘了映射（或映射了没建列）不会被任何用例发现。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openSqlite, closeSqlite, SqliteDeletionJobRepo, type DeletionJobRow } from '../src/sqlite-storage.js';
import type { DatabaseSync } from 'node:sqlite';

let tempDir: string;
let db: DatabaseSync;
let repo: SqliteDeletionJobRepo;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-deljobs-'));
  db = openSqlite(join(tempDir, 'test.db'));
  repo = new SqliteDeletionJobRepo(db);
  // org_id 是外键（REFERENCES organizations）—— 真实 schema 行为，测试必须建组织行。
  const mkOrg = db.prepare('INSERT OR IGNORE INTO organizations (id, name, owner_id) VALUES (?, ?, ?)');
  for (const id of ['default', 'org-a', 'org-b']) mkOrg.run(id, `Org ${id}`, 'owner-1');
});

afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

function job(id: string, over: Partial<DeletionJobRow> = {}): DeletionJobRow {
  const ts = new Date().toISOString();
  return {
    id,
    orgId: 'default',
    kind: 'team',
    status: 'pending',
    teamId: 'team-x',
    agentIds: ['agent-a'],
    humanUserIds: ['user-a'],
    paths: ['/tmp/some/dir'],
    labels: ['研发一组'],
    attempts: 0,
    createdAt: ts,
    updatedAt: ts,
    ...over,
  };
}

describe('SqliteDeletionJobRepo', () => {
  it('round-trips JSON arrays and optional fields', () => {
    repo.create(job('d1', { labels: ['研发一组', '张三'], paths: [] }));
    const r = repo.findById('d1')!;
    expect(r.orgId).toBe('default');
    expect(r.kind).toBe('team');
    expect(r.status).toBe('pending');
    expect(r.agentIds).toEqual(['agent-a']);
    expect(r.humanUserIds).toEqual(['user-a']);
    expect(r.paths).toEqual([]);
    expect(r.labels).toEqual(['研发一组', '张三']);
    expect(r.attempts).toBe(0);
    expect(r.startedAt).toBeUndefined();
    expect(r.finishedAt).toBeUndefined();
  });

  it('列形一致：DDL 的列集合与 DeletionJobRow 映射完全对齐', () => {
    const cols = (db.prepare('PRAGMA table_info(deletion_jobs)').all() as { name: string }[])
      .map(c => c.name)
      .sort();
    expect(cols).toEqual(
      [
        'id', 'org_id', 'kind', 'status', 'team_id', 'agent_ids', 'human_user_ids',
        'paths', 'labels', 'error', 'attempts', 'lease_until', 'created_at',
        'updated_at', 'started_at', 'finished_at',
      ].sort(),
    );
    // 映射必须把 org_id / labels / lease_until / updated_at 都读出来（漏一个就静默丢字段）
    repo.create(job('d_shape', { labels: ['x'] }));
    const r = repo.findById('d_shape')!;
    expect(r.orgId).toBe('default');
    expect(r.labels).toEqual(['x']);
    expect(r.updatedAt).toBeTruthy();
    expect('leaseUntil' in r).toBe(false); // pending 行没有租约
  });

  it('kind / status 由 DB 的 CHECK 强制：脏枚举写不进去', () => {
    expect(() => repo.create(job('bad_kind', { kind: 'sekill' }))).toThrow();
    expect(() => repo.create(job('bad_status', { status: 'runing' }))).toThrow();
    // 合法值仍然可以写
    expect(() => repo.create(job('ok_kind', { kind: 'skill', status: 'pending' }))).not.toThrow();
  });

  it('claimNext：原子认领，attempts 只加一次，写完租约', () => {
    repo.create(job('d2'));

    const claimed = repo.claimNext(90_000)!;
    expect(claimed.id).toBe('d2');
    expect(claimed.status).toBe('running');
    expect(claimed.attempts).toBe(1);
    expect(claimed.leaseUntil).toBeTruthy();
    expect(claimed.startedAt).toBeTruthy();

    // 已被认领 → 再认领拿不到任何东西（不会重复 +1）
    expect(repo.claimNext(90_000)).toBeUndefined();
    expect(repo.findById('d2')!.attempts).toBe(1);
  });

  it('claimNext 只认 pending：租约未过期的 running 行不会被抢', () => {
    repo.create(job('d3'));
    repo.claimNext(90_000);
    // 即使再调用多次，也不应把同一个 running 行再认领一遍
    expect(repo.claimNext(90_000)).toBeUndefined();
    expect(repo.claimNext(90_000)).toBeUndefined();
    expect(repo.findById('d3')!.attempts).toBe(1);
  });

  it('终态行无法再被认领', () => {
    repo.create(job('d4'));
    const claimed = repo.claimNext(90_000)!;
    repo.markDone(claimed.id);
    expect(repo.claimNext(90_000)).toBeUndefined();
    expect(repo.findById('d4')!.status).toBe('done');
    expect(repo.findById('d4')!.finishedAt).toBeTruthy();
  });

  it('markFailed 保留错误文本，且该行不再"欠活"', () => {
    repo.create(job('d5'));
    const claimed = repo.claimNext(90_000)!;
    repo.markFailed(claimed.id, 'EACCES: permission denied');
    const r = repo.findById('d5')!;
    expect(r.status).toBe('failed');
    expect(r.error).toContain('EACCES');
    expect(repo.claimNext(90_000)).toBeUndefined();
  });

  it('reclaimExpired：未过期的 running 不动，过期的回 pending 且 attempts + 1', () => {
    // 未过期
    repo.create(job('live'));
    repo.claimNext(90_000);
    expect(repo.reclaimExpired(3)).toBe(0);
    expect(repo.findById('live')!.status).toBe('running');

    // 过期：把租约手工拨到过去
    db.prepare(`UPDATE deletion_jobs SET lease_until = ? WHERE id = ?`).run(
      new Date(Date.now() - 1000).toISOString(),
      'live',
    );
    expect(repo.reclaimExpired(3)).toBe(1);
    const r = repo.findById('live')!;
    expect(r.status).toBe('pending');
    expect(r.attempts).toBe(2);
    expect(r.error).toContain('reclaimed');
    expect(r.leaseUntil).toBeUndefined();
  });

  it('reclaimExpired：attempts 达上限直接置 failed（不无限重跑一个必失败的删除）', () => {
    repo.create(job('doomed'));
    repo.claimNext(90_000); // attempts = 1
    db.prepare(`UPDATE deletion_jobs SET attempts = 2, lease_until = ? WHERE id = ?`).run(
      new Date(Date.now() - 1000).toISOString(),
      'doomed',
    );
    expect(repo.reclaimExpired(3)).toBe(1);
    const r = repo.findById('doomed')!;
    expect(r.status).toBe('failed');
    expect(r.attempts).toBe(3);
  });

  it('requeue：只接受 failed；failed → pending 且 attempts 归零、labels 原样保留', () => {
    repo.create(job('retry_me', { labels: ['张三'] }));
    repo.claimNext(90_000);
    repo.markFailed('retry_me', 'EBUSY');
    expect(repo.requeue('retry_me')).toBe(true);

    const r = repo.findById('retry_me')!;
    expect(r.status).toBe('pending');
    expect(r.attempts).toBe(0);
    expect(r.error).toBeUndefined();
    expect(r.finishedAt).toBeUndefined();
    // write-once：重投不重新读 name（此时 team 行已删）
    expect(r.labels).toEqual(['张三']);
  });

  it('requeue 拒绝非 failed（不能复活或双跑活任务）', () => {
    repo.create(job('live2'));
    expect(repo.requeue('live2')).toBe(false);
    expect(repo.findById('live2')!.status).toBe('pending');

    repo.claimNext(90_000);
    expect(repo.requeue('live2')).toBe(false);
    expect(repo.findById('live2')!.status).toBe('running');

    repo.markDone('live2');
    expect(repo.requeue('live2')).toBe(false);
  });

  it('findUnfinishedByTeam 按 org 隔离：另一个组织的同名团队不受影响', () => {
    repo.create(job('org_a_job', { orgId: 'org-a', teamId: 'team-1' }));
    expect(repo.findUnfinishedByTeam('org-a', 'team-1')?.id).toBe('org_a_job');
    expect(repo.findUnfinishedByTeam('org-b', 'team-1')).toBeUndefined();

    repo.markDone('org_a_job');
    repo.claimNext(90_000); // 让它先 running 再 done
    expect(repo.findUnfinishedByTeam('org-a', 'team-1')).toBeUndefined();
  });

  it('list 按 org 过滤、按状态过滤、并遵守 limit', () => {
    repo.create(job('a1', { orgId: 'org-a', status: 'pending' }));
    repo.create(job('a2', { orgId: 'org-a', status: 'done' }));
    repo.create(job('b1', { orgId: 'org-b', status: 'pending' }));

    expect(repo.list('org-a').map(r => r.id).sort()).toEqual(['a1', 'a2']);
    expect(repo.list('org-a', ['pending']).map(r => r.id)).toEqual(['a1']);
    expect(repo.list('org-b').map(r => r.id)).toEqual(['b1']);
    expect(repo.list('org-a', undefined, 1)).toHaveLength(1);
  });
});
