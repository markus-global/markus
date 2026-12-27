import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkflowService } from '../src/workflow-service.js';

const VALID_WORKFLOW_YAML = `
name: test-workflow
displayName: Test Workflow
description: A test workflow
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

const SCHEDULED_WORKFLOW_YAML = `
name: scheduled-wf
description: Scheduled
version: "1.0.0"
schedule:
  cron: "0 9 * * 1-5"
steps:
  - id: s1
    name: Run
    role: worker
    prompt: do it
    type: agent_task
`;

function createMockOrgService(teamId = 'team-1') {
  const teams = new Map([
    [teamId, {
      id: teamId,
      orgId: 'org-1',
      name: 'Core',
      memberAgentIds: ['agent-dev', 'agent-writer'],
      humanMemberIds: [],
      managerId: 'agent-dev',
    }],
  ]);
  const agents = {
    'agent-dev': {
      config: { name: 'Researcher Bot', agentRole: 'manager' },
      role: { name: 'Researcher' },
    },
    'agent-writer': {
      config: { name: 'Writer Bot', agentRole: 'worker' },
      role: { name: 'Writer' },
    },
  };
  return {
    getTeam: vi.fn((id: string) => teams.get(id)),
    listTeams: vi.fn(() => [...teams.values()]),
    getAgentManager: vi.fn(() => ({
      getAgent: vi.fn((id: string) => agents[id as keyof typeof agents]),
    })),
  };
}

describe('WorkflowService', () => {
  let service: WorkflowService;
  let teamId: string;
  let tmpHome: string;
  let workflowsDir: string;
  const originalHome = process.env.HOME;

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'markus-wf-'));
    process.env.HOME = tmpHome;
    teamId = `team-${Date.now()}`;
    workflowsDir = join(tmpHome, '.markus', 'teams', teamId, 'workflows');
    mkdirSync(workflowsDir, { recursive: true });
    service = new WorkflowService(createMockOrgService(teamId) as never);
  });

  afterEach(() => {
    process.env.HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  describe('CRUD', () => {
    it('adds, lists, gets, updates, and removes workflows', () => {
      const template = service.addWorkflow(teamId, 'test-workflow', VALID_WORKFLOW_YAML);
      expect(template.name).toBe('test-workflow');

      const listed = service.listWorkflows(teamId);
      expect(listed).toHaveLength(1);
      expect(listed[0]?.stepCount).toBe(2);
      expect(listed[0]?.roles).toContain('researcher');

      const fetched = service.getWorkflow(teamId, 'test-workflow');
      expect(fetched?.displayName).toBe('Test Workflow');

      const updatedYaml = VALID_WORKFLOW_YAML.replace('Test Workflow', 'Updated Workflow');
      const updated = service.updateWorkflow(teamId, 'test-workflow', updatedYaml);
      expect(updated.displayName).toBe('Updated Workflow');

      service.removeWorkflow(teamId, 'test-workflow');
      expect(service.getWorkflow(teamId, 'test-workflow')).toBeNull();
    });

    it('rejects invalid workflow yaml', () => {
      expect(() => service.addWorkflow(teamId, 'bad', 'name: only')).toThrow(/Invalid workflow template/);
    });

    it('rejects duplicate workflow name', () => {
      service.addWorkflow(teamId, 'dup', VALID_WORKFLOW_YAML.replace('name: test-workflow', 'name: dup'));
      expect(() => service.addWorkflow(teamId, 'dup', VALID_WORKFLOW_YAML.replace('name: test-workflow', 'name: dup'))).toThrow(/already exists/);
    });

    /**
     * A workflow has two identities: the file name (how the API addresses it)
     * and the `name:` field inside the YAML (what the parsed template reports,
     * and therefore what the UI shows). Copying a template without renaming the
     * inner field produced two workflows answering to the same name — duplicate
     * cards in the Work page — so the service refuses the mismatch instead of
     * picking a winner.
     */
    it('rejects a template whose YAML name disagrees with the file name', () => {
      expect(() => service.addWorkflow(teamId, 'renamed', VALID_WORKFLOW_YAML)).toThrow(/name mismatch/i);
      expect(service.getWorkflow(teamId, 'renamed')).toBeNull();
    });

    it('rejects renaming a template via update', () => {
      service.addWorkflow(teamId, 'test-workflow', VALID_WORKFLOW_YAML);
      const renamed = VALID_WORKFLOW_YAML.replace('name: test-workflow', 'name: something-else');
      expect(() => service.updateWorkflow(teamId, 'test-workflow', renamed)).toThrow(/name mismatch/i);
      // the original file is untouched
      expect(service.getWorkflow(teamId, 'test-workflow')?.name).toBe('test-workflow');
    });

    it('throws when updating missing workflow', () => {
      expect(() => service.updateWorkflow(teamId, 'missing', VALID_WORKFLOW_YAML)).toThrow(/not found/);
    });
  });

  describe('role resolution', () => {
    beforeEach(() => {
      service.addWorkflow(teamId, 'test-workflow', VALID_WORKFLOW_YAML);
    });

    it('resolves roles to team agents with scores', () => {
      const template = service.getWorkflow(teamId, 'test-workflow')!;
      const candidates = service.resolveRoles(teamId, template);
      expect(candidates).toHaveLength(2);

      const researcher = candidates.find(c => c.role === 'researcher');
      expect(researcher?.candidates.length).toBeGreaterThan(0);
      expect(researcher?.recommended).toBeDefined();
    });

    it('builds default role mapping without duplicate agents', () => {
      const template = service.getWorkflow(teamId, 'test-workflow')!;
      const mapping = service.buildDefaultRoleMapping(teamId, template);
      expect(mapping.researcher).toBeDefined();
      expect(mapping.writer).toBeDefined();
    });

    it('throws when team not found', () => {
      const template = service.getWorkflow(teamId, 'test-workflow')!;
      expect(() => service.resolveRoles('missing', template)).toThrow(/Team not found/);
    });
  });

  describe('scheduled workflows', () => {
    it('lists scheduled workflows for org', () => {
      service.addWorkflow(teamId, 'scheduled-wf', SCHEDULED_WORKFLOW_YAML);
      const scheduled = service.listScheduledWorkflows('org-1');
      expect(scheduled.some(s => s.workflowName === 'scheduled-wf')).toBe(true);
    });
  });

  /**
   * Aggregate read（Workflows tab 的 13+3 → 1 收口）。
   * 锁三件事：① 每个 workflow 带 teamId + 自己的 runs，跨团队同名不互吞；
   * ② runs 仍是 runner 的读口，按 (teamId, name, limit) 原样调用 —— 不重写语义；
   * ③ runs 读失败必须抛（200 + runs:[] 会把「读挂了」说成「没有运行」）。
   */
  describe('listWorkflowsForTeams (aggregate read)', () => {
    let teamId2: string;

    beforeEach(() => {
      teamId2 = `team2-${Date.now()}`;
      mkdirSync(join(tmpHome, '.markus', 'teams', teamId2, 'workflows'), { recursive: true });
      service.addWorkflow(teamId, 'test-workflow', VALID_WORKFLOW_YAML);
      // 第二个团队里故意放同名 workflow：聚合行必须靠 teamId 区分，不能只按 name。
      service.addWorkflow(teamId2, 'test-workflow', VALID_WORKFLOW_YAML);
    });

    it('flattens every team template with its teamId and runs, in team order', async () => {
      const runByKey: Record<string, unknown[]> = {
        [`${teamId}/test-workflow`]: [{ id: 'run-a1' }],
        [`${teamId2}/test-workflow`]: [{ id: 'run-a2' }, { id: 'run-a3' }],
      };
      const listRuns = vi.fn(async (tid: string, name: string) => (runByKey[`${tid}/${name}`] ?? []) as never);

      const out = await service.listWorkflowsForTeams([teamId, teamId2], 5, listRuns);

      expect(out).toHaveLength(2);
      expect(out[0]?.teamId).toBe(teamId);
      expect(out[1]?.teamId).toBe(teamId2);
      expect(out[0]?.runs).toEqual([{ id: 'run-a1' }]);
      expect(out[1]?.runs).toEqual([{ id: 'run-a2' }, { id: 'run-a3' }]);
      // producer 字段一字不改：除 teamId/runs 外与 listWorkflows 逐字段相等。
      const { teamId: _t, runs: _r, ...item } = out[0]!;
      expect(item).toEqual(service.listWorkflows(teamId)[0]);
      // runner 读口按 (teamId, name, limit) 原样调用，一处语义不复制。
      expect(listRuns.mock.calls).toEqual([
        [teamId, 'test-workflow', 5],
        [teamId2, 'test-workflow', 5],
      ]);
    });

    it('propagates a runs-read failure instead of answering with an empty runs list', async () => {
      const listRuns = vi.fn(async () => { throw new Error('db unavailable'); });
      await expect(service.listWorkflowsForTeams([teamId], 5, listRuns)).rejects.toThrow('db unavailable');
    });

    it('returns an empty array for teams without a workflows directory', async () => {
      const listRuns = vi.fn(async () => []);
      const out = await service.listWorkflowsForTeams(['team-missing'], 5, listRuns);
      expect(out).toEqual([]);
      expect(listRuns).not.toHaveBeenCalled();
    });
  });
});
