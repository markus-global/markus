/**
 * 删除异步化 · DeletionJobService（真实文件系统，不是 mock）
 *
 * 这一组测试守的是**核心不变量**：
 *   1. 后台删除不阻塞事件循环 —— 用「事件循环延迟探针」直接量化，并内置
 *      `rmSync` 对照组证明探针有效（换回同步删除必须变红）。
 *   2. 单写者：runner 串行消费，两个 job 不会重叠。
 *   3. 幂等：对已删净的目标重跑是 no-op。
 *   4. 重启续跑：只有 durable 行是线索，新进程 recover() 能把活干完。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync as rmSyncFs, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { DeletionJobService, type DeletionJobRepoLike } from '../src/deletion-job-service.js';
import type { DeletionJobRow } from '@markus/storage';

/** In-memory repo: identical contract to SqliteDeletionJobRepo, no DB. */
class MemRepo implements DeletionJobRepoLike {
  rows = new Map<string, DeletionJobRow>();
  create(row: DeletionJobRow): void {
    this.rows.set(row.id, { ...row });
  }
  findById(id: string): DeletionJobRow | undefined {
    const r = this.rows.get(id);
    return r ? { ...r } : undefined;
  }
  markRunning(id: string): boolean {
    const r = this.rows.get(id);
    if (!r || !['pending', 'running'].includes(r.status)) return false;
    r.status = 'running';
    r.attempts += 1;
    r.startedAt = new Date().toISOString();
    return true;
  }
  markDone(id: string): void {
    const r = this.rows.get(id);
    if (!r) return;
    r.status = 'done';
    delete r.error;
    r.finishedAt = new Date().toISOString();
  }
  markFailed(id: string, error: string): void {
    const r = this.rows.get(id);
    if (!r) return;
    r.status = 'failed';
    r.error = error;
    r.finishedAt = new Date().toISOString();
  }
  listUnfinished(): DeletionJobRow[] {
    return [...this.rows.values()].filter(r => r.status === 'pending' || r.status === 'running').map(r => ({ ...r }));
  }
  list(statuses?: string[], limit = 50): DeletionJobRow[] {
    const all = [...this.rows.values()].filter(r => !statuses || statuses.length === 0 || statuses.includes(r.status));
    return all.slice(0, limit).map(r => ({ ...r }));
  }
}

const FILE_COUNT = Number(process.env['HEAVY_DELETE_FILE_COUNT'] ?? 6000);

let root: string;

/** Build `<root>/big/` with FILE_COUNT files across nested dirs (models a worktree). */
function buildBigTree(dir: string, count: number): void {
  const subdirs = 40;
  for (let d = 0; d < subdirs; d++) mkdirSync(join(dir, `d${d}`), { recursive: true });
  for (let i = 0; i < count; i++) {
    writeFileSync(join(dir, `d${i % subdirs}`, `f${i}.txt`), 'x');
  }
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'markus-deljob-'));
});

afterAll(() => {
  rmSyncFs(root, { recursive: true, force: true });
});

/** Sample event-loop lag while `work()` runs. Returns p95/max lag in ms. */
async function measureLoopLag(work: () => Promise<void>): Promise<{ p95: number; max: number }> {
  const samples: number[] = [];
  let stop = false;
  const tick = (): void => {
    if (stop) return;
    const t0 = performance.now();
    setImmediate(() => {
      samples.push(performance.now() - t0);
      tick();
    });
  };
  tick();
  await work();
  stop = true;
  await new Promise<void>(r => setImmediate(r));
  samples.sort((a, b) => a - b);
  const p95 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))] ?? 0;
  const max = samples[samples.length - 1] ?? 0;
  return { p95, max };
}

describe('DeletionJobService — 不阻塞事件循环', () => {
  it(`异步删除 ${FILE_COUNT} 个文件时事件循环 p95 延迟 < 200ms，且目标是真删掉的`, async () => {
    const bigDir = join(root, 'async', 'big');
    buildBigTree(bigDir, FILE_COUNT);
    expect(statSync(bigDir).isDirectory()).toBe(true);

    const repo = new MemRepo();
    const svc = new DeletionJobService({
      repo,
      removeAgentRuntime: async () => {},
    });

    let jobId = '';
    // 探针在 enqueue 之前就开始采样 —— 否则可能错过删除窗口，测到「什么都没发生」。
    const { p95 } = await measureLoopLag(async () => {
      jobId = svc.enqueue({ kind: 'team', teamId: 't-async', paths: [bigDir] })!;
      await svc.whenIdle();
    });
    expect(jobId).toBeTruthy();
    expect(repo.findById(jobId)!.status).toBe('done');
    expect(existsSync(bigDir)).toBe(false);
    expect(p95).toBeLessThan(200);
  }, 120_000);

  it('对照组：把同一个删除换成 rmSync，事件循环必须被按住（证明探针测的是真东西）', async () => {
    // 对照组刻意用 4 倍体量：真机上 196 万文件的目录是 25 秒级的暂停；
    // 这里只要证明「同步删除 = 事件循环被按住」这一性质，体量不必等于事故规模。
    const bigDir = join(root, 'sync', 'big');
    buildBigTree(bigDir, FILE_COUNT * 4);

    const repo = new MemRepo();
    const svc = new DeletionJobService({
      repo,
      removeAgentRuntime: async () => {},
      // 故意退回到同步递归删除 —— 历史事故的形态
      removePath: async (p: string) => { rmSyncFs(p, { recursive: true, force: true }); },
    });

    let jobId = '';
    const { p95, max } = await measureLoopLag(async () => {
      jobId = svc.enqueue({ kind: 'team', teamId: 't-sync', paths: [bigDir] })!;
      await svc.whenIdle();
    });
    expect(repo.findById(jobId)!.status).toBe('done');
    // 同步删除把事件循环按住，探针必然观察到远大于 200ms 的暂停。
    expect(Math.max(p95, max)).toBeGreaterThan(200);
  }, 120_000);
});

describe('DeletionJobService — 生命周期', () => {
  it('单写者：两个 job 串行执行，绝不重叠', async () => {
    const order: string[] = [];
    let inFlight = 0;
    let overlapped = false;
    const repo = new MemRepo();
    const svc = new DeletionJobService({
      repo,
      removeAgentRuntime: async (id: string) => {
        inFlight++;
        if (inFlight > 1) overlapped = true;
        await new Promise<void>(r => setTimeout(r, 20));
        order.push(id);
        inFlight--;
      },
    });

    const a = svc.enqueue({ kind: 'agent', agentIds: ['a1'], paths: [] })!;
    const b = svc.enqueue({ kind: 'agent', agentIds: ['b1'], paths: [] })!;
    await svc.whenIdle();

    expect(overlapped).toBe(false);
    expect(repo.findById(a)!.status).toBe('done');
    expect(repo.findById(b)!.status).toBe('done');
    expect(order).toEqual(['a1', 'b1']);
  });

  it('幂等：目标已不存在时重跑同一 job 仍是 done，不抛错', async () => {
    const gone = join(root, 'already-gone');
    const repo = new MemRepo();
    const svc = new DeletionJobService({ repo, removeAgentRuntime: async () => {} });
    const id = svc.enqueue({ kind: 'skill', paths: [gone] })!;
    await svc.whenIdle();
    expect(repo.findById(id)!.status).toBe('done');

    // 手工把行改回 pending（模拟重启时行仍是 pending）再续跑
    const row = repo.rows.get(id)!;
    row.status = 'pending';
    delete row.finishedAt;
    svc.recover();
    await svc.whenIdle();
    expect(repo.findById(id)!.status).toBe('done');
  });

  it('重启续跑：只有 durable 行是线索，新进程 recover() 把 pending/running 干完', async () => {
    const dir = join(root, 'resume', 'dir');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'x.txt'), 'x');

    // 上一个进程写下的行（pending，没来得及跑），新进程只有这条线索
    const repo = new MemRepo();
    repo.create({
      id: 'del_crashed',
      kind: 'team',
      status: 'running', // 中途崩溃：停在 running
      teamId: 't-crashed',
      agentIds: [],
      humanUserIds: [],
      paths: [dir],
      attempts: 1,
      createdAt: new Date().toISOString(),
    });

    const svc = new DeletionJobService({ repo, removeAgentRuntime: async () => {} });
    svc.recover();
    await svc.whenIdle();

    const row = repo.findById('del_crashed')!;
    expect(row.status).toBe('done');
    expect(row.attempts).toBe(2);
    expect(existsSync(dir)).toBe(false);
  });

  it('部分失败 → failed 并记录失败路径；成功的路径仍需删净', async () => {
    const okDir = join(root, 'partial', 'ok');
    mkdirSync(okDir, { recursive: true });
    const repo = new MemRepo();
    const svc = new DeletionJobService({
      repo,
      removeAgentRuntime: async () => {},
      removePath: async (p: string) => {
        if (p.includes('boom')) throw new Error('EACCES: permission denied');
        await rm(p, { recursive: true, force: true });
      },
    });
    const id = svc.enqueue({ kind: 'team', paths: [okDir, join(root, 'partial', 'boom')] })!;
    await svc.whenIdle();
    const row = repo.findById(id)!;
    expect(row.status).toBe('failed');
    expect(row.error).toContain('EACCES');
    expect(existsSync(okDir)).toBe(false);
  });

  it('enqueue 对同一 team 幂等：重复 DELETE 不叠加第二个 job', () => {
    const repo = new MemRepo();
    const svc = new DeletionJobService({ repo, removeAgentRuntime: async () => {} });
    // 模拟「上一次 DELETE 已落库但还没跑完」的行：此时再删同一团队必须复用它。
    repo.create({
      id: 'del_existing',
      kind: 'team',
      status: 'pending',
      teamId: 't-dup',
      agentIds: [],
      humanUserIds: [],
      paths: [],
      attempts: 0,
      createdAt: new Date().toISOString(),
    });
    const id2 = svc.enqueue({ kind: 'team', teamId: 't-dup', paths: [] });
    expect(id2).toBe('del_existing');
    expect([...repo.rows.keys()].filter(k => k !== 'del_existing')).toHaveLength(0);
  });

  it('未装配 repo 时 enqueue 返回 undefined（明确表态，不伪造 jobId）', () => {
    const svc = new DeletionJobService({ repo: undefined, removeAgentRuntime: async () => {} });
    expect(svc.available).toBe(false);
    expect(svc.enqueue({ kind: 'team', teamId: 't', paths: [] })).toBeUndefined();
  });
});
