/**
 * 删除异步化 · DeletionJobService（真实文件系统，不是 mock）
 *
 * 守的核心不变量：
 *   1. 后台删除不阻塞事件循环 —— 用「事件循环延迟探针」量化，并内置 `rmSync` 对照组
 *      证明探针有效（换回同步删除必须变红）。
 *   2. 串行消费是**正确性前提**（team job 与其成员 agent job 的 paths 会重叠）。
 *   3. 幂等 + 重启续跑：只有 durable 行是线索。
 *   4. 僵尸判定只看「进程有没有重启」：启动扫描把 running 全放回 pending，
 *      运行期的 tick 只裁 done，终态写入带 status=running 守卫。
 *   5. `failed` 是终态，唯一出口 `retry()`；labels write-once、fail-open。
 *   6. paths fail-closed：写入前校验，runner 落地前二次校验。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync as rmSyncFs, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import {
  DeletionJobService,
  assertSafeDeletionPaths,
  isSafeDeletionPath,
  UnsafeDeletionPathError,
  type DeletionJobRepoLike,
} from '../src/deletion-job-service.js';
import type { DeletionJobRow } from '@markus/storage';

function row(over: Partial<DeletionJobRow> & { id: string }): DeletionJobRow {
  const ts = new Date().toISOString();
  return {
    orgId: 'default',
    kind: 'team',
    status: 'pending',
    agentIds: [],
    humanUserIds: [],
    paths: [],
    labels: [],
    createdAt: ts,
    updatedAt: ts,
    ...over,
  } as DeletionJobRow;
}

/** In-memory repo: same contract as SqliteDeletionJobRepo (narrow methods, no setters). */
class MemRepo implements DeletionJobRepoLike {
  rows = new Map<string, DeletionJobRow>();

  create(r: DeletionJobRow): void {
    this.rows.set(r.id, { ...r });
  }
  findById(id: string): DeletionJobRow | undefined {
    const r = this.rows.get(id);
    return r ? { ...r } : undefined;
  }
  claimNext(): DeletionJobRow | undefined {
    const r = [...this.rows.values()]
      .filter(x => x.status === 'pending')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    if (!r) return undefined;
    r.status = 'running';
    r.startedAt = r.startedAt ?? new Date().toISOString();
    return { ...r };
  }
  /** Guarded by `status === 'running'` — mirrors the SQL `AND status='running'`. */
  markDone(id: string): boolean {
    const r = this.rows.get(id);
    if (!r || r.status !== 'running') return false;
    r.status = 'done';
    delete r.error;
    r.finishedAt = new Date().toISOString();
    return true;
  }
  markFailed(id: string, error: string): boolean {
    const r = this.rows.get(id);
    if (!r || r.status !== 'running') return false;
    r.status = 'failed';
    r.error = error;
    r.finishedAt = new Date().toISOString();
    return true;
  }
  /** Boot only: every `running` row was left by a dead process. */
  reclaimOrphaned(): number {
    let n = 0;
    for (const r of this.rows.values()) {
      if (r.status !== 'running') continue;
      r.status = 'pending';
      r.error = 'reclaimed: previous process died mid-delete';
      n += 1;
    }
    return n;
  }
  /** Bounded `done` prune; `failed` never pruned. */
  pruneDone(olderThanIso: string, limit = 500): number {
    const victims = [...this.rows.values()]
      .filter(r => r.status === 'done' && r.updatedAt < olderThanIso)
      .slice(0, limit);
    for (const r of victims) this.rows.delete(r.id);
    return victims.length;
  }
  requeue(id: string): boolean {
    const r = this.rows.get(id);
    if (!r || r.status !== 'failed') return false;
    r.status = 'pending';
    delete r.error;
    delete r.finishedAt;
    // labels / paths deliberately untouched — write-once snapshot.
    return true;
  }
  findUnfinishedByTeam(orgId: string, teamId: string): DeletionJobRow | undefined {
    return [...this.rows.values()].find(
      r => r.orgId === orgId && r.teamId === teamId && (r.status === 'pending' || r.status === 'running'),
    );
  }
  list(orgId: string, statuses?: string[], limit = 50): DeletionJobRow[] {
    return [...this.rows.values()]
      .filter(r => r.orgId === orgId && (!statuses || statuses.length === 0 || statuses.includes(r.status)))
      .slice(0, limit);
  }
}

const FILE_COUNT = Number(process.env['HEAVY_DELETE_FILE_COUNT'] ?? 6000);
let root: string;
let allowedRoots: string[];

/** Build `<dir>/` with `count` files across nested dirs (models a worktree). */
function buildBigTree(dir: string, count: number): void {
  const subdirs = 40;
  for (let d = 0; d < subdirs; d++) mkdirSync(join(dir, `d${d}`), { recursive: true });
  for (let i = 0; i < count; i++) writeFileSync(join(dir, `d${i % subdirs}`, `f${i}.txt`), 'x');
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'markus-deljob-'));
  // The only allowed root in tests = the temp tree. Production computes it from
  // `defaultDeletionRoots(agentDataDir)` in one place.
  allowedRoots = [root];
});

afterAll(() => {
  rmSyncFs(root, { recursive: true, force: true });
});

function svcWith(repo: DeletionJobRepoLike, opts: Partial<Parameters<typeof DeletionJobService.prototype.constructor>[0]> = {}) {
  return new DeletionJobService({
    repo,
    allowedRoots,
    removeAgentRuntime: async () => {},
    ...opts,
  } as Parameters<typeof DeletionJobService.prototype.constructor>[0]);
}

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
    const svc = svcWith(repo);

    let jobId = '';
    // 探针在 enqueue 之前就开始采样 —— 否则可能错过删除窗口，测到「什么都没发生」。
    const { p95 } = await measureLoopLag(async () => {
      jobId = svc.enqueue({ orgId: 'default', kind: 'team', teamId: 't-async', paths: [bigDir] })!;
      await svc.whenIdle();
    });
    expect(jobId).toBeTruthy();
    expect(repo.findById(jobId)!.status).toBe('done');
    expect(existsSync(bigDir)).toBe(false);
    expect(p95).toBeLessThan(200);
  }, 120_000);

  it('对照组：把同一个删除换成 rmSync，事件循环必须被按住（证明探针测的是真东西）', async () => {
    // 对照组刻意用 4 倍体量：真机上 196 万文件是 25 秒级暂停；这里只证明
    // 「同步删除 = 事件循环被按住」这一性质，体量不必等于事故规模。
    const bigDir = join(root, 'sync', 'big');
    buildBigTree(bigDir, FILE_COUNT * 4);

    const repo = new MemRepo();
    const svc = svcWith(repo, {
      // 故意退回同步递归删除 —— 历史事故的形态
      removePath: async (p: string) => { rmSyncFs(p, { recursive: true, force: true }); },
    });

    let jobId = '';
    const { p95, max } = await measureLoopLag(async () => {
      jobId = svc.enqueue({ orgId: 'default', kind: 'team', teamId: 't-sync', paths: [bigDir] })!;
      await svc.whenIdle();
    });
    expect(repo.findById(jobId)!.status).toBe('done');
    expect(Math.max(p95, max)).toBeGreaterThan(200);
  }, 120_000);
});

describe('DeletionJobService — 生命周期与单写者', () => {
  it('串行是正确性前提：两个 job 绝不重叠（overlapping paths 才因此良性）', async () => {
    const order: string[] = [];
    let inFlight = 0;
    let overlapped = false;
    const repo = new MemRepo();
    const svc = svcWith(repo, {
      removeAgentRuntime: async (id: string) => {
        inFlight++;
        if (inFlight > 1) overlapped = true;
        await new Promise<void>(r => setTimeout(r, 20));
        order.push(id);
        inFlight--;
      },
    });

    const a = svc.enqueue({ orgId: 'default', kind: 'agent', agentIds: ['a1'], paths: [] })!;
    const b = svc.enqueue({ orgId: 'default', kind: 'agent', agentIds: ['b1'], paths: [] })!;
    await svc.whenIdle();

    expect(overlapped).toBe(false);
    expect(repo.findById(a)!.status).toBe('done');
    expect(repo.findById(b)!.status).toBe('done');
    expect(order).toEqual(['a1', 'b1']);
  });

  it('幂等：目标已不存在时重跑同一 job 仍是 done，不抛错', async () => {
    const gone = join(root, 'already-gone');
    const repo = new MemRepo();
    const svc = svcWith(repo);
    const id = svc.enqueue({ orgId: 'default', kind: 'skill', paths: [gone] })!;
    await svc.whenIdle();
    expect(repo.findById(id)!.status).toBe('done');

    // 模拟重启时行仍是 pending，再续跑一次
    const r = repo.rows.get(id)!;
    r.status = 'pending';
    delete r.finishedAt;
    svc.recover();
    await svc.whenIdle();
    expect(repo.findById(id)!.status).toBe('done');
  });

  it('重启续跑：上个进程死在 running 的行，启动扫描后干完（不留孤儿目录）', async () => {
    const dir = join(root, 'resume', 'dir');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'x.txt'), 'x');

    const repo = new MemRepo();
    // 没有任何租约/attempts 线索，只有「状态是 running」这一个事实
    repo.create(row({ id: 'del_crashed', status: 'running', teamId: 't-crashed', paths: [dir] }));

    const svc = svcWith(repo);
    svc.recover();
    await svc.whenIdle();

    const r = repo.findById('del_crashed')!;
    expect(r.status).toBe('done');
    expect(existsSync(dir)).toBe(false);
  });

  it('部分失败 → failed 并记录失败路径；成功的路径仍需删净', async () => {
    const okDir = join(root, 'partial', 'ok');
    mkdirSync(okDir, { recursive: true });
    const repo = new MemRepo();
    const svc = svcWith(repo, {
      removePath: async (p: string) => {
        if (p.includes('boom')) throw new Error('EACCES: permission denied');
        await rm(p, { recursive: true, force: true });
      },
    });
    const id = svc.enqueue({ orgId: 'default', kind: 'team', paths: [okDir, join(root, 'partial', 'boom')] })!;
    await svc.whenIdle();
    const r = repo.findById(id)!;
    expect(r.status).toBe('failed');
    expect(r.error).toContain('EACCES');
    expect(existsSync(okDir)).toBe(false);
  });

  it('未装配 repo 时 enqueue 返回 undefined（明确表态，不伪造 jobId）', () => {
    const svc = new DeletionJobService({ repo: undefined, allowedRoots, removeAgentRuntime: async () => {} });
    expect(svc.available).toBe(false);
    expect(svc.enqueue({ orgId: 'default', kind: 'team', teamId: 't', paths: [] })).toBeUndefined();
  });

  it('team 去重下推到 repo：findUnfinishedTeamJob 只认同 org 的未完成行', () => {
    const repo = new MemRepo();
    const svc = svcWith(repo);
    repo.create(row({ id: 'del_x', teamId: 't-dup', status: 'pending', orgId: 'org-a' }));
    expect(svc.findUnfinishedTeamJob('org-a', 't-dup')?.id).toBe('del_x');
    // 另一个组织不得被挡住，也不得读到它的 paths
    expect(svc.findUnfinishedTeamJob('org-b', 't-dup')).toBeUndefined();
    // 已完成的行不算「还欠着活」
    repo.rows.get('del_x')!.status = 'done';
    expect(svc.findUnfinishedTeamJob('org-a', 't-dup')).toBeUndefined();
  });
});

describe('DeletionJobService — 僵尸判定只看「进程有没有重启」，不看时钟', () => {
  it('启动扫描：所有 running 行都是上一个进程的遗物 → 回 pending 并续跑干完', async () => {
    const dir = join(root, 'orphan', 'dir');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'x.txt'), 'x');

    const repo = new MemRepo();
    repo.create(row({ id: 'del_orphan', status: 'running', teamId: 't-orphan', paths: [dir] }));

    const svc = svcWith(repo);
    svc.recover(); // 等价于进程重启
    await svc.whenIdle();

    expect(repo.findById('del_orphan')!.status).toBe('done');
    expect(existsSync(dir)).toBe(false);
  });

  it('运行期不回收：慢任务的 running 行不会被 tick 判死（没有租约就没有「疑似死亡」）', async () => {
    const dir = join(root, 'live', 'slow');
    mkdirSync(dir, { recursive: true });

    const repo = new MemRepo();
    const svc = svcWith(repo, {
      removePath: async (p: string) => {
        // 一棵"大目录"：刻意跨过好几个 tick
        await new Promise<void>(r => setTimeout(r, 120));
        await rm(p, { recursive: true, force: true });
      },
    });

    const id = svc.enqueue({ orgId: 'default', kind: 'team', paths: [dir] })!;
    await new Promise<void>(r => setTimeout(r, 40));
    expect(repo.findById(id)!.status).toBe('running');

    // tick 只裁 done，running 一根手指都不碰
    expect(svc.pruneDone()).toBe(0);
    expect(repo.findById(id)!.status).toBe('running');

    await svc.whenIdle();
    expect(repo.findById(id)!.status).toBe('done');
    expect(existsSync(dir)).toBe(false);
  }, 20_000);

  it('终态写入带 status=running 守卫：行被回收后，老持有者 markDone 打不进去（0 changes）', () => {
    const repo = new MemRepo();
    repo.create(row({ id: 'del_lost', status: 'running' }));

    // 上一个进程死了 → 启动扫描把行放回 pending（★证伪点：去掉守卫则下面的断言红）
    expect(repo.reclaimOrphaned()).toBe(1);
    expect(repo.findById('del_lost')!.status).toBe('pending');

    // 老持有者仍以为自己持有它：两种终态写入都必须落 0 changes
    expect(repo.markDone('del_lost')).toBe(false);
    expect(repo.markFailed('del_lost', 'boom')).toBe(false);
    const r = repo.findById('del_lost')!;
    expect(r.status).toBe('pending');
    expect(r.error).toBe('reclaimed: previous process died mid-delete');
  });

  it('pruneDone：只裁「够旧 + done」，failed/pending 永不裁', () => {
    const repo = new MemRepo();
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
    const fresh = new Date().toISOString();
    repo.create(row({ id: 'd-old', status: 'done', updatedAt: old }));
    repo.create(row({ id: 'd-fresh', status: 'done', updatedAt: fresh }));
    repo.create(row({ id: 'f-old', status: 'failed', updatedAt: old }));
    repo.create(row({ id: 'p-old', status: 'pending', updatedAt: old }));

    const svc = svcWith(repo);
    expect(svc.pruneDone()).toBe(1);
    expect(repo.findById('d-old')).toBeUndefined();
    expect(repo.findById('d-fresh')).toBeDefined();
    expect(repo.findById('f-old')).toBeDefined(); // failed 永不裁
    expect(repo.findById('p-old')).toBeDefined(); // pending 永不裁
  });

  it('pruneDone 有界：一次最多 500 条（★证伪点：去掉 LIMIT 500 则 1200 条一次删光，断言红）', () => {
    const repo = new MemRepo();
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
    for (let i = 0; i < 1200; i++) repo.create(row({ id: `bulk-${i}`, status: 'done', updatedAt: old }));

    const svc = svcWith(repo);
    expect(svc.pruneDone()).toBe(500);
    expect(repo.rows.size).toBe(700);
    // 再跑一轮继续推进（批删，不是一次删完）
    expect(svc.pruneDone()).toBe(500);
    expect(repo.rows.size).toBe(200);
  });

  it('pruneDone 失败不污染 tick：repo 抛错只 log，不向上抛', () => {
    const repo = new MemRepo();
    const svc = svcWith(repo);
    (repo as unknown as { pruneDone: () => number }).pruneDone = () => {
      throw new Error('EBUSY: database is locked');
    };
    expect(() => svc.pruneDone()).not.toThrow();
    expect(svc.pruneDone()).toBe(0);
  });
});

describe('DeletionJobService — failed 是终态，唯一出口 retry()', () => {
  it('requeue：failed → pending，error/finishedAt 清空，labels 与 startedAt 原样保留', () => {
    const repo = new MemRepo();
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    repo.create(row({
      id: 'del_f',
      status: 'failed',
      startedAt,
      error: 'EACCES: permission denied',
      finishedAt: new Date().toISOString(),
      labels: ['研发一组'],
      paths: [],
    }));

    // 直接验证 repo 的条件更新语义
    expect(repo.requeue('del_f')).toBe(true);
    const r = repo.findById('del_f')!;
    expect(r.status).toBe('pending');
    expect(r.error).toBeUndefined();
    expect(r.finishedAt).toBeUndefined();
    // started_at = 首次认领时间，重试不刷新
    expect(r.startedAt).toBe(startedAt);
    // write-once 快照：重投不重新读 name（此时 team 行已删），沿用原值
    expect(r.labels).toEqual(['研发一组']);
  });

  it('requeue 只接受 failed：pending / running / done 一律拒绝（不能复活或双跑活任务）', () => {
    const repo = new MemRepo();
    for (const status of ['pending', 'running', 'done']) {
      repo.create(row({ id: `del_${status}`, status }));
      expect(repo.requeue(`del_${status}`)).toBe(false);
      expect(repo.findById(`del_${status}`)!.status).toBe(status);
    }
  });

  it('retry() 走 requeue 并重新入队：failed 的 job 能被显式救回来', async () => {
    const dir = join(root, 'retry', 'dir');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.txt'), 'a');

    const repo = new MemRepo();
    let fail = true;
    const svc = svcWith(repo, {
      removePath: async (p: string) => {
        if (fail) throw new Error('EBUSY: resource busy');
        await rm(p, { recursive: true, force: true });
      },
    });

    const id = svc.enqueue({ orgId: 'default', kind: 'team', paths: [dir] })!;
    await svc.whenIdle();
    expect(repo.findById(id)!.status).toBe('failed');

    fail = false;
    expect(svc.retry(id)).toBe(true);
    await svc.whenIdle();

    const r = repo.findById(id)!;
    expect(r.status).toBe('done');
    expect(existsSync(dir)).toBe(false);
  });

  it('retry() 对非 failed 的 job 返回 false（API 据此回 409）', () => {
    const repo = new MemRepo();
    const svc = svcWith(repo);
    repo.create(row({ id: 'del_ok', status: 'done' }));
    expect(svc.retry('del_ok')).toBe(false);
    expect(svc.retry('del_missing')).toBe(false);
  });
});

describe('DeletionJobService — paths fail-closed（延迟执行的任意目录删除能力）', () => {
  it('合法路径：允许根内的绝对路径通过，并归一化返回', () => {
    const target = join(root, 'safe', 'dir');
    const out = assertSafeDeletionPaths([target], allowedRoots);
    expect(out).toHaveLength(1);
    expect(isSafeDeletionPath(out[0]!, allowedRoots)).toBe(true);
  });

  it('拒绝相对路径', () => {
    expect(() => assertSafeDeletionPaths(['relative/path'], allowedRoots)).toThrow(UnsafeDeletionPathError);
  });

  it('拒绝含 .. 段的路径（不先 resolve 再判断）', () => {
    // 用字面量而不是 join()：join 会先把 `..` 归一化掉，测不到「段级拒绝」这条规则。
    expect(() => assertSafeDeletionPaths([`${root}/../../etc`], allowedRoots)).toThrow(UnsafeDeletionPathError);
  });

  it('拒绝允许根之外的路径', () => {
    expect(() => assertSafeDeletionPaths(['/etc/passwd'], allowedRoots)).toThrow(UnsafeDeletionPathError);
  });

  it('拒绝「等于允许根」与「是允许根的祖先」（宁可删不掉，也不删错）', () => {
    // 等于根：严格位于之内才算安全，根本身不可删
    expect(() => assertSafeDeletionPaths([root], allowedRoots)).toThrow(UnsafeDeletionPathError);
    // 祖先：tmpdir 是 root 的父目录，绝不能被当成「允许根内」
    expect(() => assertSafeDeletionPaths([tmpdir()], allowedRoots)).toThrow(UnsafeDeletionPathError);
  });

  it('enqueue 在写入前就拒：一行不写、目录不动（fail-closed）', () => {
    const repo = new MemRepo();
    const svc = svcWith(repo);
    expect(() =>
      svc.enqueue({ orgId: 'default', kind: 'team', teamId: 't', paths: ['/etc'] }),
    ).toThrow(UnsafeDeletionPathError);
    expect(repo.rows.size).toBe(0);
  });

  it('runner 二次校验（纵深防御）：行被篡改成越界路径 → failed 且一个目录都不删', async () => {
    const victim = join(root, 'victim', 'dir');
    const legit = join(root, 'legit', 'dir');
    mkdirSync(victim, { recursive: true });
    mkdirSync(legit, { recursive: true });

    const repo = new MemRepo();
    // 模拟「库里被手改过」的行：合法 + 越界混在一起
    repo.create(row({ id: 'del_tampered', status: 'pending', paths: [legit, '/etc/passwd'] }));

    const svc = svcWith(repo);
    svc.recover();
    await svc.whenIdle();

    const r = repo.findById('del_tampered')!;
    expect(r.status).toBe('failed');
    expect(r.error).toContain('unsafe path rejected');
    // 关键：整条 job 都不动手 —— 连合法的那条也不删，避免"删了一半再报错"
    expect(existsSync(legit)).toBe(true);
    expect(existsSync(victim)).toBe(true);
  });
});
