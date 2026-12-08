/**
 * 删除异步化 · `deletion_jobs` 的 DB 层契约（真实 SQLite，不是 mock）
 *
 * 只测库自己守不守得住三条：
 *   1. `pending|running` 就是「还欠着活」—— 启动续跑只认这个集合；
 *   2. `markRunning` 是条件更新（原子认领），attempts 只加一次；
 *   3. 终态不会被误认成未完成。
 *
 * 判据：把 repo 的 `WHERE id = ? AND status IN (...) ` 条件删掉，第二条必红。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openSqlite, closeSqlite, SqliteDeletionJobRepo } from '../src/sqlite-storage.js';

let tempDir: string;
let repo: SqliteDeletionJobRepo;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-deljobs-'));
  const db = openSqlite(join(tempDir, 'test.db'));
  repo = new SqliteDeletionJobRepo(db);
});

afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

function job(id: string, over: Partial<Parameters<SqliteDeletionJobRepo['create']>[0]> = {}) {
  return {
    id,
    kind: 'team',
    status: 'pending',
    teamId: 'team-x',
    agentIds: ['agent-a'],
    humanUserIds: ['user-a'],
    paths: ['/tmp/some/dir'],
    attempts: 0,
    createdAt: new Date().toISOString(),
    ...over,
  };
}

describe('SqliteDeletionJobRepo', () => {
  it('round-trips JSON arrays and optional fields', () => {
    repo.create(job('del_1'));
    const found = repo.findById('del_1');
    expect(found).toBeDefined();
    expect(found!.agentIds).toEqual(['agent-a']);
    expect(found!.humanUserIds).toEqual(['user-a']);
    expect(found!.paths).toEqual(['/tmp/some/dir']);
    expect(found!.status).toBe('pending');
    expect(found!.teamId).toBe('team-x');
    expect(found!.startedAt).toBeUndefined();
  });

  it('listUnfinished() returns only pending/running — done and failed are not "owed"', () => {
    repo.create(job('del_pending'));
    repo.create(job('del_running', { status: 'running' }));
    repo.create(job('del_done', { status: 'done' }));
    repo.create(job('del_failed', { status: 'failed' }));
    const ids = repo.listUnfinished().map(j => j.id).sort();
    expect(ids).toEqual(['del_pending', 'del_running']);
  });

  it('markRunning() is a conditional claim: increments attempts once and flips pending→running', () => {
    repo.create(job('del_1'));
    expect(repo.markRunning('del_1')).toBe(true);
    const after = repo.findById('del_1')!;
    expect(after.status).toBe('running');
    expect(after.attempts).toBe(1);
    expect(after.startedAt).toBeTruthy();
  });

  it('a terminal row cannot be claimed again', () => {
    repo.create(job('del_1'));
    repo.markRunning('del_1');
    repo.markDone('del_1');
    expect(repo.markRunning('del_1')).toBe(false);
    expect(repo.findById('del_1')!.status).toBe('done');
  });

  it('markFailed() keeps the error text and the row is no longer unfinished', () => {
    repo.create(job('del_1'));
    repo.markRunning('del_1');
    repo.markFailed('del_1', 'EBUSY: resource busy');
    const after = repo.findById('del_1')!;
    expect(after.status).toBe('failed');
    expect(after.error).toContain('EBUSY');
    expect(repo.listUnfinished()).toHaveLength(0);
  });

  it('list() filters by status and honours limit', () => {
    for (let i = 0; i < 5; i++) repo.create(job(`del_${i}`, { createdAt: new Date(Date.now() + i).toISOString() }));
    expect(repo.list(['pending']).length).toBe(5);
    expect(repo.list(['done']).length).toBe(0);
    expect(repo.list(undefined, 2).length).toBe(2);
  });
});
