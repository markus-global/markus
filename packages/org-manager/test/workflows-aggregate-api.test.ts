/**
 * GET /api/workflow-templates —— Workflows tab 的聚合读口（13+3 请求 → 1 个）。
 * （不复用 /api/workflows：那条路径被「legacy engine 路由已删除」回归测试锁 404。）
 *
 * 契约：
 *   - 一次返回会话所在 org 的全部 workflow 模板，每个带 `teamId` 与它的
 *     `runs`（默认 limit 5 = Workflows tab 的预览深度）；`teamIds=a,b` 只收
 *     该 org 内这些团队，外 org / 不存在的 id 一律丢弃（零泄漏）。
 *   - 条目形状 = 按团队单拉的 WorkflowInfo 原样 + `teamId` + `runs`；
 *     runs 来自注入的 runner 读口，按 (teamId, name, limit) 原样调用。
 *   - 鉴权走全局 deny-by-default 闸：无会话 401；错方法 405。
 *   - runs 读失败是 500，不是 200 + `runs: []`（空数组会说谎「没有运行」）。
 *
 * 用真 WorkflowService（临时 HOME 下的真 YAML 文件）+ 真 APIServer；只把
 * runner 的 `listRuns` 与 org 团队表换成受控 stub。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkflowService } from '../src/workflow-service.js';
import { signToken } from '../src/middleware/auth.js';
import { createTestServer, request, type TestContext } from './api-server-test-helpers.js';

const TEST_JWT_SECRET = 'workflows-aggregate-test-secret-0a1b2c3d';
const ORG_A = 'org-a';
const ORG_B = 'org-b';
const TEAM_A1 = 'team-a1';
const TEAM_A2 = 'team-a2';
const TEAM_B1 = 'team-b1';

const wfYaml = (name: string) => `
name: ${name}
displayName: ${name} display
description: aggregate test template
version: "1.0.0"
params:
  - name: topic
    type: string
    required: true
steps:
  - id: step-1
    name: Research
    role: researcher
    prompt: Research {{topic}}
    type: agent_task
  - id: step-2
    name: Write
    role: writer
    prompt: Write about {{topic}}
    type: agent_task
    depends_on:
      - step-1
`;

const nowSec = () => Math.floor(Date.now() / 1000);
const cookieFor = async (orgId: string, role = 'member') =>
  `markus_token=${await signToken({ userId: 'user-1', orgId, role, exp: nowSec() + 3600 }, TEST_JWT_SECRET)}`;

const RUNS: Record<string, unknown[]> = {
  [`${TEAM_A1}/wf-a1`]: [
    { id: 'run-a1-2', teamId: TEAM_A1, workflowName: 'wf-a1', runNumber: 2, status: 'completed' },
    { id: 'run-a1-1', teamId: TEAM_A1, workflowName: 'wf-a1', runNumber: 1, status: 'completed' },
  ],
  [`${TEAM_A2}/wf-shared`]: [
    { id: 'run-a2-1', teamId: TEAM_A2, workflowName: 'wf-shared', runNumber: 1, status: 'running' },
  ],
  [`${TEAM_B1}/wf-shared`]: [
    { id: 'run-b1-1', teamId: TEAM_B1, workflowName: 'wf-shared', runNumber: 1, status: 'completed' },
  ],
};

let tmpHome: string;
let originalHome: string | undefined;
let ctx: TestContext;
let listRuns: ReturnType<typeof vi.fn>;

beforeEach(() => {
  originalHome = process.env.HOME;
  tmpHome = mkdtempSync(join(tmpdir(), 'markus-wf-agg-'));
  process.env.HOME = tmpHome;
  // 认证开着：否则 loopback 会拿到 owner 身份，401 那一格永远打不到。
  vi.stubEnv('AUTH_ENABLED', 'true');
  vi.stubEnv('JWT_SECRET', TEST_JWT_SECRET);

  ctx = createTestServer();

  vi.mocked(ctx.server.orgService.listTeams).mockImplementation((orgId: string) => {
    if (orgId === ORG_A) {
      return [
        { id: TEAM_A1, name: 'A1', orgId: ORG_A, memberAgentIds: [] },
        { id: TEAM_A2, name: 'A2', orgId: ORG_A, memberAgentIds: [] },
      ] as never;
    }
    if (orgId === ORG_B) return [{ id: TEAM_B1, name: 'B1', orgId: ORG_B, memberAgentIds: [] }] as never;
    return [] as never;
  });

  const wfService = new WorkflowService(ctx.server.orgService);
  wfService.addWorkflow(TEAM_A1, 'wf-a1', wfYaml('wf-a1'));
  wfService.addWorkflow(TEAM_A2, 'wf-shared', wfYaml('wf-shared'));
  // B 队与 A2 同名：聚合行必须靠 teamId 区分，不能按 name 互吞。
  wfService.addWorkflow(TEAM_B1, 'wf-shared', wfYaml('wf-shared'));
  ctx.server.setWorkflowService(wfService);

  listRuns = vi.fn(async (teamId: string, workflowName: string) => RUNS[`${teamId}/${workflowName}`] ?? []);
  ctx.server.setWorkflowRunner({ listRuns } as never);
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  vi.unstubAllEnvs();
  rmSync(tmpHome, { recursive: true, force: true });
});

interface AggItem {
  teamId: string;
  name: string;
  runs: Array<{ id: string }>;
  [k: string]: unknown;
}

async function getAgg(path: string, cookie?: string) {
  const headers: Record<string, string> = cookie ? { cookie } : {};
  const res = await request(ctx.server, 'GET', path, undefined, headers);
  return { ...res, workflows: (res.json['workflows'] ?? []) as AggItem[] };
}

describe('GET /api/workflow-templates — Workflows tab 聚合读口', () => {
  it('无会话 ⇒ 401（不是 200/404）', async () => {
    const res = await request(ctx.server, 'GET', '/api/workflow-templates');
    expect(res.status).toBe(401);
    expect(listRuns).not.toHaveBeenCalled();
  });

  it('一次返回本 org 全部团队：条目带 teamId + runs，外 org 团队不出现', async () => {
    const cookie = await cookieFor(ORG_A);
    const res = await getAgg('/api/workflow-templates', cookie);

    expect(res.status).toBe(200);
    expect(res.workflows.map(w => `${w.teamId}/${w.name}`).sort()).toEqual([
      `${TEAM_A1}/wf-a1`,
      `${TEAM_A2}/wf-shared`,
    ]);
    expect(res.workflows.some(w => w.teamId === TEAM_B1)).toBe(false);
    // 同名 workflow 各带自己的 runs，不互吞。
    expect(res.workflows.find(w => w.teamId === TEAM_A2)?.runs.map(r => r.id)).toEqual(['run-a2-1']);
    expect(res.workflows.find(w => w.teamId === TEAM_A1)?.runs.map(r => r.id)).toEqual(['run-a1-2', 'run-a1-1']);
    // 默认 runsLimit = 5，且只对本 org 的团队读 runs。
    expect(listRuns.mock.calls).toEqual([
      [TEAM_A1, 'wf-a1', 5],
      [TEAM_A2, 'wf-shared', 5],
    ]);
  });

  it('条目形状 = 按团队单拉的 WorkflowInfo 原样 + teamId + runs', async () => {
    const cookie = await cookieFor(ORG_A);
    const agg = await getAgg('/api/workflow-templates', cookie);
    const own = await request(ctx.server, 'GET', `/api/teams/${TEAM_A1}/workflows`, undefined, { cookie });
    expect(own.status).toBe(200);
    const ownItem = (own.json['workflows'] as Array<Record<string, unknown>>).find(w => w['name'] === 'wf-a1')!;
    const aggItem = agg.workflows.find(w => w.name === 'wf-a1')!;
    const { teamId: _teamId, runs: _runs, ...rest } = aggItem;
    expect(rest).toEqual(ownItem);
    expect(aggItem.teamId).toBe(TEAM_A1);
  });

  it('teamIds 过滤：只留本 org 内请求的团队；外 org / 未知 id 静默丢弃（零泄漏）', async () => {
    const cookie = await cookieFor(ORG_A);

    const onlyA2 = await getAgg(`/api/workflow-templates?teamIds=${TEAM_A2}`, cookie);
    expect(onlyA2.workflows.map(w => `${w.teamId}/${w.name}`)).toEqual([`${TEAM_A2}/wf-shared`]);

    const mixed = await getAgg(`/api/workflow-templates?teamIds=${TEAM_A1},${TEAM_B1}`, cookie);
    expect(mixed.workflows.map(w => w.teamId)).toEqual([TEAM_A1]);

    listRuns.mockClear();
    const foreignOnly = await getAgg(`/api/workflow-templates?teamIds=${TEAM_B1}`, cookie);
    expect(foreignOnly.status).toBe(200);
    expect(foreignOnly.workflows).toEqual([]);
    expect(listRuns).not.toHaveBeenCalled();

    // teamId 单数别名（Workflows tab 的团队筛选是一次只选一个队）
    const alias = await getAgg(`/api/workflow-templates?teamId=${TEAM_A1}`, cookie);
    expect(alias.workflows.map(w => w.teamId)).toEqual([TEAM_A1]);
  });

  it('runsLimit 透传并夹在 0..50；非法值回落 5', async () => {
    const cookie = await cookieFor(ORG_A);

    await getAgg('/api/workflow-templates?runsLimit=2', cookie);
    expect(listRuns.mock.calls[0]?.[2]).toBe(2);

    listRuns.mockClear();
    await getAgg('/api/workflow-templates?runsLimit=999', cookie);
    expect(listRuns.mock.calls[0]?.[2]).toBe(50);

    listRuns.mockClear();
    await getAgg('/api/workflow-templates?runsLimit=abc', cookie);
    expect(listRuns.mock.calls[0]?.[2]).toBe(5);

    listRuns.mockClear();
    await getAgg('/api/workflow-templates?runsLimit=-3', cookie);
    expect(listRuns.mock.calls[0]?.[2]).toBe(0);
  });

  it('org-b 会话只看到 org-b 的团队', async () => {
    const cookie = await cookieFor(ORG_B);
    const res = await getAgg('/api/workflow-templates', cookie);
    expect(res.workflows.map(w => `${w.teamId}/${w.name}`)).toEqual([`${TEAM_B1}/wf-shared`]);
  });

  it('workflowRunner 缺席 ⇒ 200 且 runs: []', async () => {
    ctx.server.setWorkflowRunner(undefined as never);
    const cookie = await cookieFor(ORG_A);
    const res = await getAgg('/api/workflow-templates', cookie);
    expect(res.status).toBe(200);
    expect(res.workflows).toHaveLength(2);
    expect(res.workflows.every(w => w.runs.length === 0)).toBe(true);
  });

  it('listRuns 抛错 ⇒ 500（不伪装成 runs: []）', async () => {
    listRuns.mockRejectedValueOnce(new Error('db unavailable'));
    const cookie = await cookieFor(ORG_A);
    const res = await getAgg('/api/workflow-templates', cookie);
    expect(res.status).toBe(500);
    expect(res.json['error']).toMatch(/Failed to list workflows/);
  });

  it('workflowService 缺席 ⇒ 200 且 workflows: []', async () => {
    ctx.server.setWorkflowService(undefined as never);
    const cookie = await cookieFor(ORG_A);
    const res = await getAgg('/api/workflow-templates', cookie);
    expect(res.status).toBe(200);
    expect(res.workflows).toEqual([]);
  });

  it('POST /api/workflow-templates ⇒ 405 Method Not Allowed，Allow: GET', async () => {
    const cookie = await cookieFor(ORG_A);
    const res = await request(ctx.server, 'POST', '/api/workflow-templates', {}, { cookie });
    expect(res.status).toBe(405);
    // MockServerResponse keeps header names as set (`Allow`), Node's real
    // ServerResponse folds them to lowercase on the wire.
    expect(res.headers['Allow'] ?? res.headers['allow']).toBe('GET');
  });

  it('legacy /api/workflows 仍 404（本次没顺手复活被删的旧引擎路由）', async () => {
    const cookie = await cookieFor(ORG_A);
    const res = await request(ctx.server, 'GET', '/api/workflows', undefined, { cookie });
    expect(res.status).toBe(404);
  });
});
