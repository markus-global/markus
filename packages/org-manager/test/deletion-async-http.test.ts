/**
 * 删除异步化 · HTTP 契约 + 请求路径「只记账」的真实行为（真实 SQLite + 真实目录）
 *
 * 两组断言：
 *   A. 路由契约：DELETE 团队/成员返回 202 + jobId；任务查询接口可轮询；未知团队 404。
 *   B. 真实 deleteTeam：**返回时目录还在**（证明请求路径没有同步删文件），
 *      事务里已经写好了 job 行并清掉 DB 引用；后台跑完后目录消失、DB 与磁盘一致。
 *
 * 判据（证伪）：把 deleteTeam 换回 `rmSync` ⇒ B 的第一条（返回时目录仍在）必红。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// 本文件测的是删除路径的契约与行为，不是鉴权：关掉 auth 走匿名 owner（既有测试同款）。
process.env['AUTH_ENABLED'] = 'false';

import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTestServer, request } from './api-server-test-helpers.js';
import { createMockAgentManager } from './api-server-test-helpers.js';
import { OrganizationService } from '../src/org-service.js';
import { DeletionJobService, defaultDeletionRoots } from '../src/deletion-job-service.js';
import { initStorage } from '../src/storage-bridge.js';
import type { DeletionJobRow } from '@markus/storage';

class MemRepo {
  rows = new Map<string, DeletionJobRow>();
  create(row: DeletionJobRow): void { this.rows.set(row.id, { ...row }); }
  findById(id: string): DeletionJobRow | undefined {
    const r = this.rows.get(id);
    return r ? { ...r } : undefined;
  }
  claimNext(): DeletionJobRow | undefined {
    const r = [...this.rows.values()].find(x => x.status === 'pending');
    if (!r) return undefined;
    r.status = 'running';
    r.startedAt = r.startedAt ?? new Date().toISOString();
    return { ...r };
  }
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
    return true;
  }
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
    return true;
  }
  findUnfinishedByTeam(orgId: string, teamId: string): DeletionJobRow | undefined {
    return [...this.rows.values()].find(
      r => r.orgId === orgId && r.teamId === teamId && (r.status === 'pending' || r.status === 'running'),
    );
  }
  list(orgId: string, statuses?: string[], limit = 50): DeletionJobRow[] {
    return [...this.rows.values()]
      .filter(r => r.orgId === orgId)
      .filter(r => !statuses || statuses.length === 0 || statuses.includes(r.status))
      .slice(0, limit);
  }
}

describe('DELETE 契约：202 + jobId + 任务查询', () => {
  it('DELETE /api/teams/:id → 202 { jobId, status: pending }，不再 200 等整棵目录', async () => {
    const ctx = createTestServer();
    ctx.server.setStorage({ ...ctx.storage, deletionJobRepo: new MemRepo() } as never);
    const deleteTeam = vi.fn(async () => ({ jobId: 'del_team_1' }));
    (ctx.server.orgService as unknown as { deleteTeam: unknown }).deleteTeam = deleteTeam;

    const res = await request(ctx.server, 'DELETE', '/api/teams/team-1?deleteMembers=true&purgeFiles=true', {});
    expect(res.status).toBe(202);
    expect(res.json['jobId']).toBe('del_team_1');
    expect(res.json['status']).toBe('pending');
    expect(res.json['deleted']).toBe(true);
    expect(deleteTeam).toHaveBeenCalledWith('team-1', true, { purgeFiles: true });
  });

  it('删除不存在的团队 → 404（不再静默 200）', async () => {
    const ctx = createTestServer();
    ctx.server.setStorage({ ...ctx.storage, deletionJobRepo: new MemRepo() } as never);
    (ctx.server.orgService as unknown as { deleteTeam: unknown }).deleteTeam = vi.fn(async () => {
      const err = new Error('Team not found: nope') as Error & { code?: string };
      err.code = 'TEAM_NOT_FOUND';
      throw err;
    });
    const res = await request(ctx.server, 'DELETE', '/api/teams/nope?deleteMembers=true', {});
    expect(res.status).toBe(404);
  });

  it('DELETE /api/agents/:id?purgeFiles=true → 202；不带 purgeFiles 仍是 200（没有文件活）', async () => {
    const ctx = createTestServer();
    ctx.server.setStorage({ ...ctx.storage, deletionJobRepo: new MemRepo() } as never);
    (ctx.server.orgService as unknown as { requestAgentDeletion: unknown }).requestAgentDeletion =
      vi.fn(async () => ({ jobId: 'del_agent_1' }));
    (ctx.server.orgService as unknown as { fireAgent: unknown }).fireAgent = vi.fn(async () => {});

    const withPurge = await request(ctx.server, 'DELETE', '/api/agents/agent-a?purgeFiles=true', {});
    expect(withPurge.status).toBe(202);
    expect(withPurge.json['jobId']).toBe('del_agent_1');

    const withoutPurge = await request(ctx.server, 'DELETE', '/api/agents/agent-a', {});
    expect(withoutPurge.status).toBe(200);
  });

  it('GET /api/deletion-jobs/:id 可轮询；未知 job 404；列表可按状态过滤', async () => {
    const ctx = createTestServer();
    const repo = new MemRepo();
    ctx.server.setStorage({ ...ctx.storage, deletionJobRepo: repo } as never);
    repo.create({
      id: 'del_x', orgId: 'default', kind: 'team', status: 'done', teamId: 'team-1',
      agentIds: [], humanUserIds: [], paths: [], labels: [],
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });

    const one = await request(ctx.server, 'GET', '/api/deletion-jobs/del_x');
    expect(one.status).toBe(200);
    expect((one.json['job'] as DeletionJobRow).status).toBe('done');

    const missing = await request(ctx.server, 'GET', '/api/deletion-jobs/del_missing');
    expect(missing.status).toBe(404);

    const listing = await request(ctx.server, 'GET', '/api/deletion-jobs?status=done&limit=10');
    expect(listing.status).toBe(200);
    expect((listing.json['jobs'] as DeletionJobRow[]).map(j => j.id)).toEqual(['del_x']);

    const emptyListing = await request(ctx.server, 'GET', '/api/deletion-jobs?status=pending');
    expect((emptyListing.json['jobs'] as DeletionJobRow[])).toHaveLength(0);
  });
});

describe('真实 deleteTeam：请求路径只记账，重活在后台', () => {
  let tmp: string;
  let teamDir: string;
  let teamId: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'markus-delhttp-'));
    teamId = `del-test-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    // 团队目录按生产约定落在 ~/.markus/teams/<teamId>（deleteTeam 里写死的路径）
    teamDir = join(process.env['HOME'] ?? tmpdir(), '.markus', 'teams', teamId);
  });

  afterEach(() => {
    rmSync(teamDir, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  });

  it('返回时目录还在 + job 行已落库 + DB 引用已清；后台跑完后目录消失、状态 done', async () => {
    // 造一个体量足以证明「异步」的目录（worktree 形态）
    for (let d = 0; d < 20; d++) {
      const sub = join(teamDir, `d${d}`);
      mkdirSync(sub, { recursive: true });
      for (let i = 0; i < 150; i++) writeFileSync(join(sub, `f${i}.txt`), 'x');
    }
    expect(existsSync(teamDir)).toBe(true);

    const bridge = await initStorage(`sqlite:${join(tmp, 'test.db')}`);
    expect(bridge).not.toBeNull();
    const am = createMockAgentManager() as unknown as Record<string, unknown>;
    am['removeAgent'] = vi.fn(async () => {});
    (am['getDataDir'] as () => string) = () => join(tmp, 'agents');
    const orgService = new OrganizationService(am as never, undefined, bridge as never);

    const repo = (bridge as unknown as { deletionJobRepo: MemRepo & { findById(id: string): DeletionJobRow | undefined } }).deletionJobRepo;
    const svc = new DeletionJobService({
      repo: bridge!.deletionJobRepo,
      // 生产里由 defaultDeletionRoots(agentDataDir) 一处定义；这里同源取用，
      // 保证「团队目录 ~/.markus/teams/<id>」在允许根内（否则 fail-closed 会拒）。
      allowedRoots: defaultDeletionRoots(join(tmp, 'agents')),
      removeAgentRuntime: async () => {},
    });
    orgService.setDeletionJobService(svc);

    // 直接种内存态：一条团队 + 一个成员 agent（不依赖 createTeam 的其它装配）
    (orgService as unknown as { teams: Map<string, unknown> }).teams.set(teamId, {
      id: teamId, orgId: 'default', name: 'Del Team', memberAgentIds: ['agent-a'], humanMemberIds: [],
    });
    // teams.org_id 是外键 → 先建组织行，否则 INSERT 直接被拒（真实 schema 行为）
    bridge!.orgRepo.createOrg({ id: 'default', name: 'Default Org', ownerId: 'owner-1' });
    bridge!.teamRepo.create({ id: teamId, orgId: 'default', name: 'Del Team' });

    const t0 = Date.now();
    const { jobId } = await orgService.deleteTeam(teamId, true, { purgeFiles: true });
    const elapsed = Date.now() - t0;

    // ── 请求路径只记账的三条硬证据 ─────────────────────────────────────────
    expect(elapsed).toBeLessThan(1000);
    expect(jobId).toBeTruthy();
    expect(existsSync(teamDir)).toBe(true); // ← rmSync 会在这里变红
    expect(repo.findById(jobId!)!.status === 'pending' || repo.findById(jobId!)!.status === 'running').toBe(true);
    // DB 引用已清、内存团队已消失（⇒ 后续团队操作 404）
    expect(bridge!.teamRepo.findById(teamId)).toBeUndefined();
    expect(orgService.getTeam(teamId)).toBeFalsy();

    // ── 后台跑完：磁盘与 DB 一致 ──────────────────────────────────────────
    await svc.whenIdle();
    expect(repo.findById(jobId!)!.status).toBe('done');
    expect(existsSync(teamDir)).toBe(false);

    // 重复删除同一团队 → TEAM_NOT_FOUND（路由据此回 404）
    await expect(orgService.deleteTeam(teamId, true, { purgeFiles: true })).rejects.toMatchObject({
      code: 'TEAM_NOT_FOUND',
    });
  }, 60_000);
});

describe('删除响应契约：不得有恒定值或撒谎字段', () => {
  const iso = () => new Date().toISOString();

  it('GET /api/deletion-jobs/:id 与 retry 按 org 收口：跨组织 → 404（不泄露「这条 job 存在」）', async () => {
    const ctx = createTestServer();
    const repo = new MemRepo();
    ctx.server.setStorage({ ...ctx.storage, deletionJobRepo: repo } as never);
    repo.create({
      id: 'del_owned', orgId: 'default', kind: 'team', status: 'failed', teamId: 't-1',
      agentIds: [], humanUserIds: [], paths: ['/Users/someone/.markus/agents/agt_secret'],
      labels: ['研发一组'], error: 'EBUSY', createdAt: iso(), updatedAt: iso(),
    });

    const auth = ctx.server as unknown as { requireAuth: unknown };
    auth.requireAuth = async () => ({ userId: 'u-foreign', orgId: 'org-b', role: 'owner' });

    // ★证伪点：去掉 org 校验后这两条会变 200 / 409（后者等于承认「这条 job 存在」）
    expect((await request(ctx.server, 'GET', '/api/deletion-jobs/del_owned')).status).toBe(404);
    expect((await request(ctx.server, 'POST', '/api/deletion-jobs/del_owned/retry', {})).status).toBe(404);

    // 自己的组织照常可读
    auth.requireAuth = async () => ({ userId: 'u-owner', orgId: 'default', role: 'owner' });
    expect((await request(ctx.server, 'GET', '/api/deletion-jobs/del_owned')).status).toBe(200);
  });

  it('DELETE /api/teams/:id：有 jobId 才带 status；jobId=null 时该字段不存在（不谎报 pending）', async () => {
    const ctx = createTestServer();
    ctx.server.setStorage({ ...ctx.storage, deletionJobRepo: new MemRepo() } as never);
    const svc = ctx.server.orgService as unknown as { deleteTeam: unknown };

    svc.deleteTeam = vi.fn(async () => ({ jobId: 'del_t' }));
    const withJob = await request(ctx.server, 'DELETE', '/api/teams/t1?deleteMembers=true&purgeFiles=true', {});
    expect(withJob.status).toBe(202);
    expect(withJob.json['jobId']).toBe('del_t');
    expect(withJob.json['status']).toBe('pending');

    // 降级路径：没有 job（例如 job 服务未装配）⇒ 不得出现 status
    svc.deleteTeam = vi.fn(async () => ({}));
    const noJob = await request(ctx.server, 'DELETE', '/api/teams/t2?deleteMembers=true&purgeFiles=true', {});
    expect(noJob.status).toBe(202);
    expect(noJob.json['jobId']).toBeNull();
    expect(noJob.json).not.toHaveProperty('status');
  });

  it('DELETE /api/agents/:id?purgeFiles=true：同一口径（有 job 才 pending）', async () => {
    const ctx = createTestServer();
    ctx.server.setStorage({ ...ctx.storage, deletionJobRepo: new MemRepo() } as never);
    const svc = ctx.server.orgService as unknown as { requestAgentDeletion: unknown; fireAgent: unknown };
    svc.fireAgent = vi.fn(async () => {});

    svc.requestAgentDeletion = vi.fn(async () => ({ jobId: 'del_a' }));
    const withJob = await request(ctx.server, 'DELETE', '/api/agents/agent-a?purgeFiles=true', {});
    expect(withJob.status).toBe(202);
    expect(withJob.json['jobId']).toBe('del_a');
    expect(withJob.json['status']).toBe('pending');

    svc.requestAgentDeletion = vi.fn(async () => ({}));
    const noJob = await request(ctx.server, 'DELETE', '/api/agents/agent-b?purgeFiles=true', {});
    expect(noJob.status).toBe(202);
    expect(noJob.json['jobId']).toBeNull();
    expect(noJob.json).not.toHaveProperty('status');
  });

  it('DELETE /api/skills/installed/:name → 202 {deleted,name,jobId,removedFromAgents}；deletedFs/status 已删', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'markus-skill-home-'));
    const prevHome = process.env['HOME'];
    process.env['HOME'] = tmp;
    try {
      mkdirSync(join(tmp, '.markus', 'skills', 'demo-skill'), { recursive: true });
      const ctx = createTestServer();
      ctx.server.setStorage({ ...ctx.storage, deletionJobRepo: new MemRepo() } as never);
      (ctx.server.orgService as unknown as { requestPathDeletion: unknown }).requestPathDeletion =
        vi.fn(() => 'del_skill_1');

      const res = await request(ctx.server, 'DELETE', '/api/skills/installed/demo-skill', {});
      expect(res.status).toBe(202);
      expect(res.json['deleted']).toBe(true);
      expect(res.json['jobId']).toBe('del_skill_1');
      // ★证伪点：把 deletedFs / status 加回来，这两条断言必红
      expect(res.json).not.toHaveProperty('deletedFs');
      expect(res.json).not.toHaveProperty('status');
    } finally {
      if (prevHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = prevHome;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('POST /api/builder/artifacts/skills/:name/uninstall → 202 带 jobId（以前丢弃返回值、恒回 200）', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'markus-uninstall-home-'));
    const prevHome = process.env['HOME'];
    process.env['HOME'] = tmp;
    try {
      mkdirSync(join(tmp, '.markus', 'skills', 'demo'), { recursive: true });
      const ctx = createTestServer();
      ctx.server.setStorage({ ...ctx.storage, deletionJobRepo: new MemRepo() } as never);
      (ctx.server.orgService as unknown as { requestPathDeletion: unknown }).requestPathDeletion =
        vi.fn(() => 'del_un_1');

      const res = await request(ctx.server, 'POST', '/api/builder/artifacts/skills/demo/uninstall', {});
      expect(res.status).toBe(202);
      expect(res.json['jobId']).toBe('del_un_1');
      expect(res.json['uninstalled']).toBe(true);
      expect(res.json['type']).toBe('skill');
      expect(res.json).not.toHaveProperty('status');
    } finally {
      if (prevHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = prevHome;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
