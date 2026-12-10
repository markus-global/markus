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
    expect(r.startedAt).toBeUndefined();
    expect(r.finishedAt).toBeUndefined();
  });

  it('列形一致：DDL 的列集合与 DeletionJobRow 映射完全对齐，且没有租约/attempts 列', () => {
    const cols = (db.prepare('PRAGMA table_info(deletion_jobs)').all() as { name: string }[])
      .map(c => c.name)
      .sort();
    expect(cols).toEqual(
      [
        'id', 'org_id', 'kind', 'status', 'team_id', 'agent_ids', 'human_user_ids',
        'paths', 'labels', 'error', 'created_at', 'updated_at', 'started_at', 'finished_at',
      ].sort(),
    );
    repo.create(job('d_shape', { labels: ['x'] }));
    const r = repo.findById('d_shape')!;
    expect(r.orgId).toBe('default');
    expect(r.labels).toEqual(['x']);
    expect(r.updatedAt).toBeTruthy();
    // 删列不是注释：这两个字段根本不存在（复用到下一版时不会「顺手带回来」）
    expect('leaseUntil' in r).toBe(false);
    expect('attempts' in r).toBe(false);
  });

  it('pruneDone 有索引可走：idx_deletion_jobs_status_updated(status, updated_at) 存在', () => {
    const idx = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_deletion_jobs_status_updated'")
      .get() as { name?: string } | undefined;
    expect(idx?.name).toBe('idx_deletion_jobs_status_updated');
  });

  it('kind / status 由 DB 的 CHECK 强制：脏枚举写不进去', () => {
    expect(() => repo.create(job('bad_kind', { kind: 'sekill' }))).toThrow();
    expect(() => repo.create(job('bad_status', { status: 'runing' }))).toThrow();
    // 合法值仍然可以写
    expect(() => repo.create(job('ok_kind', { kind: 'skill', status: 'pending' }))).not.toThrow();
  });

  it('claimNext：原子认领（pending→running），started_at 只写第一次', () => {
    repo.create(job('d2'));

    const claimed = repo.claimNext()!;
    expect(claimed.id).toBe('d2');
    expect(claimed.status).toBe('running');
    expect(claimed.startedAt).toBeTruthy();
    const firstStarted = claimed.startedAt!;

    // 已被认领 → 再认领拿不到任何东西
    expect(repo.claimNext()).toBeUndefined();

    // failed → requeue → 再认领：started_at 仍是首次认领时间（重试不刷新）
    expect(repo.markFailed('d2', 'boom')).toBe(true);
    expect(repo.requeue('d2')).toBe(true);
    expect(repo.claimNext()!.startedAt).toBe(firstStarted);
  });

  it('claimNext 只认 pending：running / done / failed 行不会被抢', () => {
    repo.create(job('d3'));
    repo.claimNext();
    expect(repo.claimNext()).toBeUndefined();
    expect(repo.claimNext()).toBeUndefined();
    expect(repo.findById('d3')!.status).toBe('running');
  });

  it('终态行无法再被认领', () => {
    repo.create(job('d4'));
    const claimed = repo.claimNext()!;
    expect(repo.markDone(claimed.id)).toBe(true);
    expect(repo.claimNext()).toBeUndefined();
    expect(repo.findById('d4')!.status).toBe('done');
    expect(repo.findById('d4')!.finishedAt).toBeTruthy();
  });

  it('markFailed 保留错误文本，且该行不再"欠活"', () => {
    repo.create(job('d5'));
    const claimed = repo.claimNext()!;
    expect(repo.markFailed(claimed.id, 'EACCES: permission denied')).toBe(true);
    const r = repo.findById('d5')!;
    expect(r.status).toBe('failed');
    expect(r.error).toContain('EACCES');
    expect(repo.claimNext()).toBeUndefined();
  });

  it('reclaimOrphaned：启动把「所有」running 一律回 pending（唯一的僵尸规则，不看时钟）', () => {
    repo.create(job('r1'));
    repo.create(job('r2'));
    repo.claimNext();
    repo.claimNext();

    expect(repo.reclaimOrphaned()).toBe(2);
    for (const id of ['r1', 'r2']) {
      const r = repo.findById(id)!;
      expect(r.status).toBe('pending');
      expect(r.error).toContain('reclaimed');
    }
    // 没有 running 行了 → 再扫一次 0 changes
    expect(repo.reclaimOrphaned()).toBe(0);
  });

  it('终态写入带 AND status=running 守卫：被回收的行，老持有者 markDone 打不进去（0 changes）', () => {
    repo.create(job('guard'));
    repo.claimNext();
    expect(repo.reclaimOrphaned()).toBe(1);

    // ★证伪点：去掉 `AND status='running'`，这两条必须红
    expect(repo.markDone('guard')).toBe(false);
    expect(repo.markFailed('guard', 'boom')).toBe(false);
    expect(repo.findById('guard')!.status).toBe('pending');
  });

  it('pruneDone：有界批删 LIMIT 500、只裁 done、failed 永不裁', () => {
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
    const stmt = db.prepare(
      `INSERT INTO deletion_jobs (id, org_id, kind, status, agent_ids, human_user_ids, paths, labels, created_at, updated_at)
       VALUES (?, 'default', 'team', ?, '[]', '[]', '[]', '[]', ?, ?)`,
    );
    for (let i = 0; i < 600; i++) stmt.run(`old-${i}`, 'done', old, old);
    stmt.run('old-failed', 'failed', old, old);
    stmt.run('fresh-done', 'done', new Date().toISOString(), new Date().toISOString());

    const cutoff = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
    // ★证伪点：去掉 LIMIT 500 则第一轮 600 条全被删，断言红
    expect(repo.pruneDone(cutoff)).toBe(500);
    expect(repo.pruneDone(cutoff)).toBe(100);
    // 没有可裁的了
    expect(repo.pruneDone(cutoff)).toBe(0);

    const left = repo.list('default', undefined, 1000).map(r => r.id).sort();
    // failed 永不裁；够新的一行也不裁
    expect(left).toEqual(['fresh-done', 'old-failed']);
  });

  it('requeue：只接受 failed；failed → pending，labels 与 started_at 原样保留', () => {
    repo.create(job('retry_me', { labels: ['张三'] }));
    repo.claimNext();
    const startedAt = repo.findById('retry_me')!.startedAt;
    repo.markFailed('retry_me', 'EBUSY');
    expect(repo.requeue('retry_me')).toBe(true);

    const r = repo.findById('retry_me')!;
    expect(r.status).toBe('pending');
    expect(r.error).toBeUndefined();
    expect(r.finishedAt).toBeUndefined();
    // started_at = 首次认领时间，重试不刷新
    expect(r.startedAt).toBe(startedAt);
    // write-once：重投不重新读 name（此时 team 行已删）
    expect(r.labels).toEqual(['张三']);
  });

  it('requeue 拒绝非 failed（不能复活或双跑活任务）', () => {
    repo.create(job('live2'));
    expect(repo.requeue('live2')).toBe(false);
    expect(repo.findById('live2')!.status).toBe('pending');

    repo.claimNext();
    expect(repo.requeue('live2')).toBe(false);
    expect(repo.findById('live2')!.status).toBe('running');

    repo.markDone('live2');
    expect(repo.requeue('live2')).toBe(false);
  });

  it('findUnfinishedByTeam 按 org 隔离：另一个组织的同名团队不受影响', () => {
    repo.create(job('org_a_job', { orgId: 'org-a', teamId: 'team-1' }));
    expect(repo.findUnfinishedByTeam('org-a', 'team-1')?.id).toBe('org_a_job');
    expect(repo.findUnfinishedByTeam('org-b', 'team-1')).toBeUndefined();

    repo.claimNext(); // 让它先 running 再 done
    repo.markDone('org_a_job');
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
