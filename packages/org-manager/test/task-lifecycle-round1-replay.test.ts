/**
 * 回放：tsk_02cc4bef round1 的日志形态（2026-12-26）——
 * 9 个 run × 0 条工具条目 × 每个 run 3 个提醒回合 → 8 strikes → 2.5 分钟判 failed。
 *
 * 对应 tsk_133c17e14181541c0898fc98 的验收 ③：用 round1 的**日志形态**做等效断言，
 * 证明同形态在修复后不再判死，同时守卫生效（真的零产出仍必须判死 —— 不许靠放宽
 * 契约让测试变绿）。
 *
 * 现场读数（data.db task_logs，tsk_02cc4bef227d3aab5af8a099，execution_round=1）：
 *   status 18 条（started / resumed / execution_finished 交替）、text 31 条、
 *   **tool_start 0 条 / tool_end 0 条**；
 *   9 个 run 的 execution_finished 落在 11:47:09 → 11:49:38（2.5 分钟）→ failed。
 *
 * 修复后同一个 run 形态多出 submit 提醒阶段的 tool_start/tool_end（core：
 * runSubmitPhaseToolCalls 与主循环同口径 emit）→ 零产出守卫判 workedRun →
 * 不扣 no-submit 预算。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { TaskService } from '../src/task-service.js';
import { TASK_RETRY_DELAYS_MS, TASK_MAX_NO_SUBMIT_RETRIES } from '@markus/shared';

const AGENT_A = 'agent-a';
const REVIEWER = 'reviewer-1';
const ORG = 'org-1';

type LogEntry = { type: string; content: string; persist?: boolean; metadata?: Record<string, unknown> };

function createDefaults(overrides: Record<string, unknown> = {}) {
  return {
    orgId: ORG,
    title: 'Task',
    description: 'Do something',
    assignedAgentId: AGENT_A,
    reviewerId: REVIEWER,
    ...overrides,
  };
}

function createMockAgentManager(executionHandler: (
  taskId: string,
  log: (entry: LogEntry) => Promise<void>,
  cancelToken: { cancelled: boolean },
) => Promise<void>) {
  const agents = new Set([AGENT_A, REVIEWER]);
  const makeAgent = (id: string) => ({
    config: { name: id, orgId: ORG, agentRole: id === REVIEWER ? 'manager' : 'worker' },
    enqueueToMailbox: vi.fn(),
    sendMessage: vi.fn().mockResolvedValue(undefined),
    injectUserMessage: vi.fn(),
    sendSessionReply: vi.fn().mockResolvedValue('ok'),
    dropStaleStatusUpdates: vi.fn(),
    getState: vi.fn(() => ({ status: 'busy', activeTaskCount: 1 })),
    sendTaskExecution: vi.fn(async (
      taskId: string,
      _desc: string,
      logFn: (entry: LogEntry) => Promise<void>,
      cancelToken: { cancelled: boolean },
    ) => {
      await executionHandler(taskId, logFn, cancelToken);
    }),
  });
  const agentMap = new Map([
    [AGENT_A, makeAgent(AGENT_A)],
    [REVIEWER, makeAgent(REVIEWER)],
  ]);
  return {
    hasAgent: vi.fn((id: string) => agents.has(id)),
    getAgent: vi.fn((id: string) => {
      const a = agentMap.get(id);
      if (!a) throw new Error(`Agent not found: ${id}`);
      return a;
    }),
    listAgents: vi.fn(() => [{ id: AGENT_A }, { id: REVIEWER }]),
  };
}

function makeSvc(executionHandler: Parameters<typeof createMockAgentManager>[0]) {
  const manager = createMockAgentManager(executionHandler);
  const svc = new TaskService();
  svc.setAgentManager(manager as never);
  svc.setGovernancePolicy({
    enabled: false,
    defaultTier: 'auto',
    maxPendingTasksPerAgent: 100,
    maxTotalActiveTasks: 100,
    requireApprovalForPriority: [],
    requireRequirement: false,
    rules: [],
  });
  return { svc, manager };
}

afterEach(() => {
  vi.useRealTimers();
});

/**
 * 启动一个任务（只派发**一次**）：`approveTask` 自己会排 auto-start（setImmediate），
 * 再手动 `runTask` 会变成双派发 —— 用假时钟把 auto-start 的一次性 immediate 跑掉。
 */
async function startTask(svc: TaskService, taskId: string) {
  svc.approveTask(taskId, 'user-1');
  await vi.advanceTimersByTimeAsync(0);
}

describe('replay: tsk_02cc4bef round1 log shape', () => {
  it('round1 shape (0 tool entries per run) still fails — the guard contract is not relaxed', async () => {
    vi.useFakeTimers();
    const runStarts: number[] = [];
    let runs = 0;
    const { svc } = makeSvc(async (_taskId, logFn) => {
      runs += 1;
      runStarts.push(Date.now());
      await logFn({ type: 'status', content: runs === 1 ? 'started' : 'resumed', persist: true });
      // 每个 run 3 个提醒回合（文字），没有任何工具条目 —— round1 的原样。
      for (let i = 0; i < 3; i += 1) {
        await logFn({ type: 'text', content: `reminder turn ${i}`, persist: true });
      }
      await logFn({ type: 'status', content: 'execution_finished', persist: true });
    });

    const task = svc.createTask(createDefaults({ creatorRole: 'human' }) as never);
    await startTask(svc, task.id);

    for (let i = 0; i < 90; i += 1) await vi.advanceTimersByTimeAsync(60_000);

    const after = svc.getTask(task.id)!;
    expect(after.status).toBe('failed');
    expect(runs).toBe(TASK_MAX_NO_SUBMIT_RETRIES);
    expect(after.notes.join('\n')).toContain('Task marked as failed');
  });

  it('the same number of strikes is spread by the declared backoff (not burned in 2.5 minutes)', async () => {
    vi.useFakeTimers();
    const runStarts: number[] = [];
    let runs = 0;
    const { svc } = makeSvc(async (_taskId, logFn) => {
      runs += 1;
      runStarts.push(Date.now());
      await logFn({ type: 'status', content: runs === 1 ? 'started' : 'resumed', persist: true });
      await logFn({ type: 'status', content: 'execution_finished', persist: true });
    });

    const task = svc.createTask(createDefaults({ creatorRole: 'human' }) as never);
    await startTask(svc, task.id);

    for (let i = 0; i < 90; i += 1) await vi.advanceTimersByTimeAsync(60_000);

    expect(svc.getTask(task.id)!.status).toBe('failed');
    expect(runStarts.length).toBe(TASK_MAX_NO_SUBMIT_RETRIES);

    // 每次重试的间隔必须 ≥ 声明退避档位的下界（withJitter ±20%）。
    for (let i = 0; i + 1 < runStarts.length; i += 1) {
      const base = TASK_RETRY_DELAYS_MS[Math.min(i, TASK_RETRY_DELAYS_MS.length - 1)]!;
      const gap = runStarts[i + 1]! - runStarts[i]!;
      expect(gap, `strike ${i + 1} → strike ${i + 2} 的间隔必须 ≥ ${base}ms 的退避下界`).toBeGreaterThanOrEqual(
        Math.floor(base * 0.8) - 1,
      );
    }

    // 事故读数：8 strikes 全落在 2.5 分钟（150_000ms）内。
    const total = runStarts[runStarts.length - 1]! - runStarts[0]!;
    expect(total, '8 strikes 不得再在 2.5 分钟内耗尽').toBeGreaterThan(150_000);
  });

  it('the fixed stream (submit-phase tool_start/tool_end present) is judged as a worked run — never fails', async () => {
    vi.useFakeTimers();
    let runs = 0;
    const { svc } = makeSvc(async (_taskId, logFn) => {
      runs += 1;
      await logFn({ type: 'status', content: runs === 1 ? 'started' : 'resumed', persist: true });
      for (let i = 0; i < 3; i += 1) {
        await logFn({ type: 'text', content: `reminder turn ${i}`, persist: true });
      }
      // 修复后：提醒阶段执行的工具（core emit 同口径）进入流内。
      await logFn({ type: 'tool_start', content: 'file_read', persist: true });
      await logFn({ type: 'tool_end', content: 'file_read', persist: true });
      await logFn({ type: 'status', content: 'execution_finished', persist: true });
    });

    const task = svc.createTask(createDefaults({ creatorRole: 'human' }) as never);
    await startTask(svc, task.id);

    for (let i = 0; i < 30; i += 1) await vi.advanceTimersByTimeAsync(60_000);

    const after = svc.getTask(task.id)!;
    expect(after.status, '有产出的 run 不得被判零产出致死').toBe('in_progress');
    expect(runs).toBeGreaterThan(TASK_MAX_NO_SUBMIT_RETRIES);
    const notes = after.notes.join('\n');
    expect(notes).toContain('did work');
    expect(notes).not.toContain('Task marked as failed');
    expect(notes).not.toContain('did not call task_submit_review');
  });
});
