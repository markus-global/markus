/**
 * 删除失败必须「被记录」，不是在测试里断言「没崩」。
 *
 * 判据（卡面第 2 项）：降级路径（无 job 服务）的删除失败只在 log 里被吞、没有 job
 * 行可查 —— 所以本卡要求：失败留下来**可查的事实**（runner 把 path + 原因写进
 * job 行，`list()`/`get()` 能读到），而不是只断言「进程没崩」（那种断言永远为真，
 * 是一条假绿）。
 *
 * 证伪：把 runJob 里的 `errors.push(...)` / `markFailed(job.id, errors.join(...))` 删掉，
 * 让失败路径静默收成 done ⇒ 本用例红。
 *
 * 边界（诚实登记）：`log.warn('Deletion: path removal failed', { path, error })` 在代码里
 * 存在，但 `@markus/shared` 被 vitest 外置（`vi.mock` 拦不住模块级 logger），所以本用例
 * 不拦日志行，只拦 durable 记录 —— 记录是操作员真正能查到的那份。
 */
import { describe, it, expect } from 'vitest';
import { DeletionJobService, type DeletionJobRepoLike } from '../src/deletion-job-service.js';
import type { DeletionJobRow } from '@markus/storage';

/** 最小内存 repo（窄方法，与 SQL 版同语义）。 */
class MemRepo implements DeletionJobRepoLike {
  rows = new Map<string, DeletionJobRow>();
  create(r: DeletionJobRow): void { this.rows.set(r.id, { ...r }); }
  findById(id: string): DeletionJobRow | undefined {
    const r = this.rows.get(id);
    return r ? { ...r } : undefined;
  }
  claimNext(): DeletionJobRow | undefined {
    const r = [...this.rows.values()].find(x => x.status === 'pending');
    if (!r) return undefined;
    r.status = 'running';
    return { ...r };
  }
  markDone(id: string): boolean {
    const r = this.rows.get(id);
    if (!r || r.status !== 'running') return false;
    r.status = 'done';
    return true;
  }
  markFailed(id: string, error: string): boolean {
    const r = this.rows.get(id);
    if (!r || r.status !== 'running') return false;
    r.status = 'failed';
    r.error = error;
    return true;
  }
  reclaimOrphaned(): number { return 0; }
  pruneDone(): number { return 0; }
  requeue(id: string): boolean { return this.rows.get(id)?.status === 'failed'; }
  findUnfinishedByTeam(): DeletionJobRow | undefined { return undefined; }
  list(orgId: string): DeletionJobRow[] {
    return [...this.rows.values()].filter(r => r.orgId === orgId);
  }
}

describe('删除失败的可观测性（runner 路径）', () => {
  it('removePath 抛错 ⇒ job 记 failed 且 error 带 path + 原因（操作员可查），不是静默 done', async () => {
    const repo = new MemRepo();
    const root = '/tmp/markus-del-fail-test';
    const target = `${root}/skills/boom`;

    const svc = new DeletionJobService({
      repo,
      allowedRoots: [root],
      removeAgentRuntime: async () => {},
      // 注意：paths 在入队前已被归一化（最近存在祖先 + realpath，macOS 上 /tmp →
      // /private/tmp），所以这里不要拿字面量 target 比较「是不是同一个路径」。
      removePath: async () => {
        // ★证伪点：这里抛错后若 runJob 静默收成 done，下面的断言必红
        throw new Error('EACCES: permission denied');
      },
    });

    const jobId = svc.enqueue({ orgId: 'default', kind: 'skill', paths: [target] })!;
    expect(jobId).toBeTruthy();
    await svc.whenIdle();

    // durable 行：失败留下了可查的事实（不是只有一行日志，也不是静默 done）
    const row = repo.findById(jobId)!;
    expect(row.status).toBe('failed');
    // 失败记录里带着「哪个目录」（归一化后的真实路径，末尾仍是 boom）
    expect(row.error).toContain('boom');
    expect(row.error).toContain('EACCES');

    // 同一个事实也能从「操作员真正会用的入口」读到：list / 服务 get
    expect(svc.list('default', ['failed']).map(j => j.id)).toEqual([jobId]);
    expect(svc.get(jobId)!.error).toContain('boom');
  });
});
