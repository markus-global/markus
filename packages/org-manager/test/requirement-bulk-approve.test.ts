/**
 * 需求级批量批准：**逐条走唯一写者 `approveTask`**，不做第二条审批路径。
 *
 * 这组用例钉住四件事（对应 Owner 2026-10-28 的需求）：
 *   1. 预检（dryRun）只报告、零副作用 —— 弹窗里的数字必须是真的；
 *   2. 真实调用把待批任务逐条批掉（批准即开始执行）；
 *   3. 重复调用幂等：全走"跳过 + 原因"，不报错、不重复批；
 *   4. 不满足条件的（不存在 / 非 pending）**跳过并给原因**，绝不 force。
 */
import { describe, it, expect, vi } from 'vitest';
import { TaskService } from '../src/task-service.js';

function setupService() {
  const ts = new TaskService();
  ts.setAgentManager({ hasAgent: () => true } as never);
  ts.setWSBroadcaster({
    broadcast: vi.fn(),
    broadcastTaskCreate: vi.fn(),
    broadcastTaskUpdate: vi.fn(),
  } as never);
  ts.setGovernancePolicy({ requireRequirement: false } as never);
  // 设了 HITL + creatorRole='worker' 才会走"建卡待批"闸门 → 任务落 pending。
  // 不设的话任务出生即自动执行，批量批准就无从测试（这也是真实链路的行为）。
  ts.setHITLService({
    listApprovals: () => [],
    notify: vi.fn(),
    respondToApproval: vi.fn(),
    cancelApprovalsByDetail: vi.fn(() => 0),
    requestApproval: vi.fn(() => ({ id: 'apr-1' })),
    // 建卡闸会调用它把任务挂起（返回即视为"已发起审批"）
    requestApprovalAndWait: vi.fn(async () => ({ id: 'apr-1', status: 'pending' })),
  } as never);
  return ts;
}

function linkRequirement(ts: TaskService, taskIds: string[]) {
  ts.setRequirementService({
    getRequirement: (id: string) =>
      id === 'req-1'
        ? { id, orgId: 'default', title: 'R', description: '', status: 'in_progress', taskIds }
        : null,
    linkTask: vi.fn(),
    checkCompletion: vi.fn(),
  } as never);
}

function createPendingTask(ts: TaskService, n: number, extra: Record<string, unknown> = {}) {
  return ts.createTask({
    orgId: 'default',
    title: `Task ${n}`,
    description: `d${n}`,
    assignedAgentId: 'agent-a',
    reviewerId: 'agent-b',
    requirementId: 'req-1',
    creatorRole: 'worker',
    ...extra,
  } as Parameters<TaskService['createTask']>[0]);
}

function makeService(extraTaskIds: string[] = []) {
  const ts = setupService();
  const tasks = [1, 2, 3].map((n) => createPendingTask(ts, n));
  const taskIds = [...tasks.map((t) => t.id), ...extraTaskIds];
  linkRequirement(ts, taskIds);
  return { ts, tasks, taskIds };
}

describe('approveRequirementTasks', () => {
  it('dryRun reports what would happen and changes nothing', () => {
    const { ts, tasks } = makeService();

    const preview = ts.approveRequirementTasks('req-1', { dryRun: true });

    expect(preview.approved.map((a) => a.id).sort()).toEqual(tasks.map((t) => t.id).sort());
    expect(preview.skipped).toEqual([]);
    expect(preview.failed).toEqual([]);
    // 零副作用
    for (const task of tasks) {
      expect(ts.getTask(task.id)?.status).toBe('pending');
    }
  });

  it('approves every pending task (approval starts execution)', () => {
    const { ts, tasks } = makeService();

    const result = ts.approveRequirementTasks('req-1');

    expect(result.approved).toHaveLength(3);
    expect(result.failed).toEqual([]);
    for (const task of tasks) {
      expect(ts.getTask(task.id)?.status).toBe('in_progress');
      expect(ts.getTask(task.id)?.approvedVia).toBe('human');
    }
  });

  it('is idempotent: a second call skips everything, with reasons', () => {
    const { ts } = makeService();
    ts.approveRequirementTasks('req-1');

    const second = ts.approveRequirementTasks('req-1');

    expect(second.approved).toEqual([]);
    expect(second.failed).toEqual([]);
    expect(second.skipped).toHaveLength(3);
    for (const skipped of second.skipped) {
      expect(skipped.reason).toMatch(/status is/);
    }
  });

  it('skips ids that no longer exist instead of failing the batch', () => {
    const { ts } = makeService(['tsk_missing']);

    const result = ts.approveRequirementTasks('req-1');

    expect(result.approved).toHaveLength(3);
    expect(result.skipped).toEqual([
      expect.objectContaining({ id: 'tsk_missing', reason: 'task not found' }),
    ]);
  });

  it('throws for an unknown requirement (no silent no-op)', () => {
    const { ts } = makeService();
    expect(() => ts.approveRequirementTasks('req-nope')).toThrow(/Requirement not found/);
  });
});

/**
 * 事故（Owner 2026-12-29 实测，需求 req_86c4785fba4ab087c182d4ba）：
 * 用「批量批准」批了 3 个 **定时** 任务，它们立刻开跑，无视了 `nextRunAt`（周一/周三/周五）。
 * 根因：批量链路把「批准定时任务 = 等原定触发」这一不变量在 4 处各写了一遍，
 * 且极性全部取反（UI 按钮硬编码 runNow: true → api 默认 `!== false` → 路由默认 `!== false`
 * → service 默认 `!== false`）；而单条批准链路的默认是 **等触发**（`runNow === true` 才立即跑）。
 * 修复：批量链路删掉 runNow 选项，改为逐条走 `approveTask` 的默认语义（与单条批准一致），
 * 预检（dryRun）逐条回报 timing，让弹窗说真话。
 */
describe('approveRequirementTasks — scheduled tasks keep their schedule', () => {
  function makeScheduledService() {
    const ts = setupService();
    const standard = createPendingTask(ts, 1);
    const scheduled = createPendingTask(ts, 2, {
      taskType: 'scheduled',
      scheduleConfig: { cron: '0 9 * * 1', timezone: 'Asia/Shanghai' },
    });
    linkRequirement(ts, [standard.id, scheduled.id]);
    return { ts, standard, scheduled };
  }

  it('a scheduled pending task approved in bulk waits for its next trigger (not started now)', () => {
    const { ts, scheduled } = makeScheduledService();
    const nextRunAt = ts.getTask(scheduled.id)!.scheduleConfig!.nextRunAt;
    expect(nextRunAt).toBeTruthy();

    const result = ts.approveRequirementTasks('req-1');

    expect(result.failed).toEqual([]);
    expect(result.approved.map((a) => a.id)).toContain(scheduled.id);
    const after = ts.getTask(scheduled.id)!;
    // 单条 approveTask 的默认：批准 → 等原定触发（completed），绝不 in_progress
    expect(after.status).toBe('completed');
    expect(after.approvedVia).toBe('human');
    expect(after.scheduleConfig?.nextRunAt).toBe(nextRunAt);
    expect(after.notes?.join('\n') ?? '').toMatch(/waiting for next trigger/);
  });

  it('a standard task in the same batch still starts immediately', () => {
    const { ts, standard, scheduled } = makeScheduledService();

    ts.approveRequirementTasks('req-1');

    expect(ts.getTask(standard.id)!.status).toBe('in_progress');
    expect(ts.getTask(scheduled.id)!.status).toBe('completed');
  });

  it('dryRun preview reports per-task timing (now vs scheduled) and changes nothing', () => {
    const { ts, standard, scheduled } = makeScheduledService();
    const nextRunAt = ts.getTask(scheduled.id)!.scheduleConfig!.nextRunAt;

    const preview = ts.approveRequirementTasks('req-1', { dryRun: true });

    const byId = new Map(preview.approved.map((a) => [a.id, a]));
    expect(byId.get(standard.id)).toMatchObject({ timing: 'now' });
    expect(byId.get(scheduled.id)).toMatchObject({ timing: 'scheduled' });
    expect(byId.get(scheduled.id)?.nextRunAt).toBe(nextRunAt);
    // 零副作用
    expect(ts.getTask(standard.id)!.status).toBe('pending');
    expect(ts.getTask(scheduled.id)!.status).toBe('pending');
  });
});
