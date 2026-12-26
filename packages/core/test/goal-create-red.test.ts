/**
 * DEF-1 回归守卫：goal_create 必须把 project_id 透传给 requirementService.create。
 *
 * 事故（2026-12-26 checklist）：goal_create 的 schema 没有 project_id，execute 调
 * requirementService.create 时也不带 projectId，而 create 硬校验 projectId ⇒
 * 任何参数组合都报 "Requirement must be linked to a project"，工具 100% 不可用。
 *
 * 判据：把 goal_create 的 projectId 透传删掉，本文件必红。
 */
import { describe, it, expect, vi } from 'vitest';
import { createAgentTaskTools, type AgentTaskContext } from '../src/tools/task-tools.js';

function ctxWithGoalService() {
  const create = vi.fn(async (data: Record<string, unknown>) => ({ id: 'req_goal_1' }));
  const enableGoalLoop = vi.fn(async () => undefined);
  const ctx = {
    agentId: 'agt_test',
    agentName: 'Test Agent',
    orgId: 'org_default',
    requirementService: {
      create,
      enableGoalLoop,
      disableGoalLoop: vi.fn(async () => undefined),
      getById: vi.fn(() => undefined),
      getActiveGoals: vi.fn(() => []),
    },
  } as unknown as AgentTaskContext;
  return { ctx, create, enableGoalLoop };
}

function findGoalCreate(ctx: AgentTaskContext) {
  const tool = createAgentTaskTools(ctx).find(t => t.name === 'goal_create');
  if (!tool) throw new Error('goal_create not registered (requirementService missing?)');
  return tool;
}

describe('goal_create — project_id 透传（DEF-1 回归）', () => {
  it('schema 声明 project_id 且为 required', () => {
    const { ctx } = ctxWithGoalService();
    const tool = findGoalCreate(ctx);
    const schema = (tool as unknown as { inputSchema?: { properties?: Record<string, unknown>; required?: string[] } }).inputSchema;
    expect(schema?.properties).toHaveProperty('project_id');
    expect(schema?.required).toContain('project_id');
  });

  it('execute 把 project_id 传给 requirementService.create', async () => {
    const { ctx, create } = ctxWithGoalService();
    const tool = findGoalCreate(ctx);
    const result = JSON.parse(
      await tool.execute({
        title: '探针目标',
        description: 'd',
        completion_criteria: 'c',
        project_id: 'proj_1',
      }),
    );
    expect(result.status).toBe('success');
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({ projectId: 'proj_1' });
  });

  it('缺 project_id 时报自解释错（不是 create 层的裸错）', async () => {
    const { ctx, create } = ctxWithGoalService();
    const tool = findGoalCreate(ctx);
    const result = JSON.parse(
      await tool.execute({ title: 't', description: 'd', completion_criteria: 'c' }),
    );
    expect(result.status).toBe('error');
    expect(String(result.error)).toContain('project_id');
    expect(create).not.toHaveBeenCalled();
  });
});