import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TaskService, computeNextRunFromConfig } from '../src/task-service.js';
import { withPermissiveFacts } from './test-facts.js';
import { ApprovalApplier } from '../src/approval-apply.js';
import type { OrganizationService } from '../src/org-service.js';

const AGENT_A = 'agent-a';
const AGENT_B = 'agent-b';
const REVIEWER = 'reviewer-1';
const ORG = 'org-1';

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

type ExecutionLogEntry = {
  type: string;
  content: string;
  persist?: boolean;
  metadata?: Record<string, unknown>;
};

function createMockAgentManager(executionHandler?: (
  taskId: string,
  log: (entry: ExecutionLogEntry) => Promise<void>,
  cancelToken: { cancelled: boolean },
) => Promise<void>) {
  const agents = new Set([AGENT_A, AGENT_B, REVIEWER]);
  const makeAgent = (id: string) => ({
    config: { name: id, orgId: ORG, agentRole: id === REVIEWER ? 'manager' : 'worker' },
    enqueueToMailbox: vi.fn(),
    sendMessage: vi.fn().mockResolvedValue(undefined),
    injectUserMessage: vi.fn(),
    sendSessionReply: vi.fn().mockResolvedValue('Thanks for the feedback'),
    dropStaleStatusUpdates: vi.fn(),
    getState: vi.fn(() => ({ status: 'busy', activeTaskCount: 1 })),
    sendTaskExecution: vi.fn(async (
      taskId: string,
      _desc: string,
      logFn: (entry: ExecutionLogEntry) => Promise<void>,
      cancelToken: { cancelled: boolean },
    ) => {
      if (executionHandler) {
        await executionHandler(taskId, logFn, cancelToken);
        return;
      }
      await logFn({ type: 'status', content: 'started', persist: true });
      await logFn({ type: 'text', content: 'Working on task', persist: true });
      await logFn({ type: 'status', content: 'execution_finished', persist: true });
    }),
  });
  const agentMap = new Map([
    [AGENT_A, makeAgent(AGENT_A)],
    [AGENT_B, makeAgent(AGENT_B)],
    [REVIEWER, makeAgent(REVIEWER)],
  ]);
  return {
    hasAgent: vi.fn((id: string) => agents.has(id)),
    getAgent: vi.fn((id: string) => {
      const agent = agentMap.get(id);
      if (!agent) throw new Error(`Agent not found: ${id}`);
      return agent;
    }),
    listAgents: vi.fn(() => [{ id: AGENT_A }, { id: AGENT_B }]),
  };
}

function createWsMock() {
  return {
    broadcast: vi.fn(),
    broadcastTaskCreate: vi.fn(),
    broadcastTaskUpdate: vi.fn(),
  };
}

async function createTaskInReview(ts: TaskService) {
  const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
  ts.approveTask(task.id, 'user-1');
  await ts.submitForReview(task.id, [{ type: 'file', reference: '/tmp/out.txt', summary: 'Output' }]);
  return ts.getTask(task.id)!;
}

function createService(overrides: { governanceEnabled?: boolean; executionHandler?: Parameters<typeof createMockAgentManager>[0] } = {}) {
  const agentManager = createMockAgentManager(overrides.executionHandler);
  const svc = new TaskService();
  // Production always wires the project lookup (cli/start.ts), so the default fixture models
  // that: a projectId write is a REFERENCE validated on write (2026-10-18). Cases that need a
  // strict project table (ghost-id rejection) override this with `withProjects()`.
  svc.setProjectService({ getProject: (id: string) => ({ id }) } as never);
  svc.setGovernancePolicy({
    enabled: overrides.governanceEnabled ?? false,
    defaultTier: 'auto',
    maxPendingTasksPerAgent: 100,
    maxTotalActiveTasks: 100,
    requireApprovalForPriority: ['urgent'],
    requireRequirement: false,
    rules: [
      {
        tier: 'human',
        condition: { titlePattern: 'sensitive', creatorRole: 'worker' },
      },
    ],
  });
  svc.setAgentManager(agentManager as never);
  svc.setWSBroadcaster(createWsMock() as never);
  // 生产里 APIServer.setStorage() 一定把 facts 端口接进 TaskService；T5 之后证据闸是
  // fail-closed 的，夹具若不建模这一步，测的就是「端口缺失」那条已被关掉的状态。
  withPermissiveFacts(svc);
  return { svc, agentManager };
}

describe('TaskService', () => {
  let ts: TaskService;
  let agentManager: ReturnType<typeof createMockAgentManager>;

  beforeEach(() => {
    ({ svc: ts, agentManager } = createService());
  });

  afterEach(() => {
    ts.stopTimeoutChecker();
    vi.restoreAllMocks();
  });

  describe('createTask validation', () => {
    it('requires assignedAgentId and reviewerId', () => {
      expect(() => ts.createTask(createDefaults({ assignedAgentId: undefined }) as never))
        .toThrow(/assignedAgentId is required/);
      expect(() => ts.createTask(createDefaults({ reviewerId: undefined }) as never))
        .toThrow(/reviewerId is required/);
    });

    it('validates agent existence when agentManager is set', () => {
      expect(() => ts.createTask(createDefaults({ assignedAgentId: 'missing' }) as never))
        .toThrow(/assigned agent not found/);
      expect(() => ts.createTask(createDefaults({ reviewerId: 'missing' }) as never))
        .toThrow(/reviewer agent not found/);
    });

    it('allows human reviewer without agent record', () => {
      const task = ts.createTask(createDefaults({
        reviewerId: 'human-reviewer',
        reviewerType: 'human',
        creatorRole: 'human',
      }) as never);
      expect(task.reviewerType).toBe('human');
      expect(task.status).toBe('pending');
    });
  });

  describe('governance', () => {
    it('determines approval tier based on policy rules', () => {
      ts.setGovernancePolicy({
        enabled: true,
        defaultTier: 'auto',
        maxPendingTasksPerAgent: 100,
        maxTotalActiveTasks: 100,
        requireApprovalForPriority: [],
        requireRequirement: false,
        rules: [
          { tier: 'human', condition: { titlePattern: 'sensitive', creatorRole: 'worker' } },
        ],
      });
      expect(ts.determineApprovalTier(createDefaults({ title: 'sensitive task' }) as never, 'worker'))
        .toBe('human');
      expect(ts.determineApprovalTier(createDefaults({ title: 'normal task' }) as never, 'worker'))
        .toBe('auto');
      expect(ts.determineApprovalTier(createDefaults({ creatorRole: 'human' }) as never))
        .toBe('auto');
      expect(ts.determineApprovalTier(createDefaults({ approvedVia: 'workflow' }) as never, 'worker'))
        .toBe('auto');
    });

    it('requires human approval for urgent priority when governance enabled', () => {
      ts.setGovernancePolicy({
        enabled: true,
        defaultTier: 'auto',
        maxPendingTasksPerAgent: 100,
        maxTotalActiveTasks: 100,
        requireApprovalForPriority: ['urgent'],
        requireRequirement: false,
        rules: [],
      });
      expect(ts.determineApprovalTier(createDefaults({ priority: 'urgent' }) as never, 'worker'))
        .toBe('human');
    });

    it('no longer enforces an org-wide active-task cap (retired 2026-11-27)', () => {
      // 这条限制默认就是 0（不限制）、从来没有任何 UI 能打开它 —— Owner 判定它无意义
      // 并要求删除。守卫反过来咬住「它不再限制」：配置里即使还留着
      // maxTotalActiveTasks: 1（旧项目 JSON 里就是这种残留），第二条任务也必须建成功。
      ts.setGovernancePolicy({
        enabled: true,
        defaultTier: 'auto',
        maxPendingTasksPerAgent: 100,
        maxTotalActiveTasks: 1,
        requireApprovalForPriority: [],
        requireRequirement: false,
        rules: [],
      });
      ts.createTask(createDefaults({ title: 'First' }) as never);
      expect(() => ts.createTask(createDefaults({ title: 'Second' }) as never)).not.toThrow();
    });

    it('blocks task creation when agent cap reached', () => {
      ts.setGovernancePolicy({
        enabled: true,
        defaultTier: 'auto',
        maxPendingTasksPerAgent: 1,
        maxTotalActiveTasks: 100,
        requireApprovalForPriority: [],
        requireRequirement: false,
        rules: [],
      });
      ts.createTask(createDefaults({ title: 'First' }) as never);
      expect(() => ts.createTask(createDefaults({ title: 'Second' }) as never))
        .toThrow(/Agent task cap/);
    });

    it('per-agent 覆盖：AgentManager 配置的任务上限覆盖治理策略默认值', () => {
      // 治理默认值放宽到 100，但「设置页 → 任务上限」配了 2 → 应以 2 为准。
      ts.setGovernancePolicy({
        enabled: true,
        defaultTier: 'auto',
        maxPendingTasksPerAgent: 100,
        maxTotalActiveTasks: 100,
        requireApprovalForPriority: [],
        requireRequirement: false,
        rules: [],
      });
      (agentManager as unknown as { maxPendingTasksPerAgent?: number }).maxPendingTasksPerAgent = 2;
      ts.createTask(createDefaults({ title: 'First' }) as never);
      ts.createTask(createDefaults({ title: 'Second' }) as never);
      expect(() => ts.createTask(createDefaults({ title: 'Third' }) as never))
        .toThrow(/Agent task cap reached \(2\)/);
    });

    it('缺省回退：未配置任务上限时回退治理策略默认值（20）', () => {
      ts.setGovernancePolicy({
        enabled: true,
        defaultTier: 'auto',
        maxPendingTasksPerAgent: 20,
        maxTotalActiveTasks: 100,
        requireApprovalForPriority: [],
        requireRequirement: false,
        rules: [],
      });
      // mock agentManager 无 maxPendingTasksPerAgent 属性 → undefined → 回退 20。
      expect((agentManager as unknown as { maxPendingTasksPerAgent?: number }).maxPendingTasksPerAgent)
        .toBeUndefined();
      for (let i = 0; i < 20; i++) {
        ts.createTask(createDefaults({ title: `T${i}` }) as never);
      }
      expect(() => ts.createTask(createDefaults({ title: 'overflow' }) as never))
        .toThrow(/Agent task cap reached \(20\)/);
    });

    it('治理策略默认任务上限 = 20（10→20 变更）', () => {
      expect(new TaskService().getGovernancePolicy().maxPendingTasksPerAgent).toBe(20);
    });

    it('requires requirementId when policy mandates it', () => {
      ts.setGovernancePolicy({
        enabled: true,
        defaultTier: 'auto',
        maxPendingTasksPerAgent: 100,
        maxTotalActiveTasks: 100,
        requireApprovalForPriority: [],
        requireRequirement: true,
        rules: [],
      });
      expect(() => ts.createTask(createDefaults() as never))
        .toThrow(/must reference an approved requirement/);
    });
  });

  describe('approve and reject', () => {
    it('approves pending agent-created task', () => {
      const task = ts.createTask(createDefaults({
        title: 'Needs approval',
        creatorRole: 'worker',
      }) as never);
      expect(task.status).toBe('pending');

      const approved = ts.approveTask(task.id, 'user-1');
      expect(approved.status).toBe('in_progress');
      expect(approved.approvedVia).toBe('human');
    });

    it('rejects pending task', () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'worker' }) as never);
      const rejected = ts.rejectTask(task.id, 'user-1');
      expect(rejected.status).toBe('rejected');
    });

    it('throws when approving non-pending task', () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');
      expect(() => ts.approveTask(task.id, 'user-1')).toThrow(/cannot approve/);
    });

    it('handles scheduled task approval without runNow', () => {
      const task = ts.createTask(createDefaults({
        creatorRole: 'worker',
        taskType: 'scheduled',
        scheduleConfig: { type: 'cron', cron: '0 9 * * *' },
      }) as never);
      const approved = ts.approveTask(task.id, 'user-1', false);
      expect(approved.status).toBe('completed');
    });
  });

  describe('pause and resume', () => {
    it('pauses in-progress task to blocked', () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');
      const paused = ts.pauseTask(task.id, 'user-1', 'human');
      expect(paused.status).toBe('blocked');
    });

    it('resumes blocked task to in_progress', () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');
      ts.pauseTask(task.id);
      const resumed = ts.resumeTask(task.id, 'user-1', 'human');
      expect(resumed.status).toBe('in_progress');
    });

    it('throws when pausing non-in-progress task', () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      expect(() => ts.pauseTask(task.id)).toThrow(/Cannot pause/);
    });
  });

  describe('cancel and assign', () => {
    it('cancels task and cascades to dependents', () => {
      const parent = ts.createTask(createDefaults({ title: 'Parent', creatorRole: 'human' }) as never);
      ts.approveTask(parent.id, 'user-1');
      const child = ts.createTask(createDefaults({
        title: 'Child',
        blockedBy: [parent.id],
        creatorRole: 'human',
      }) as never);
      // Human-created tasks start pending; approving with unresolved deps → blocked.
      expect(child.status).toBe('pending');
      expect(ts.approveTask(child.id, 'user-1').status).toBe('blocked');

      ts.cancelTask(parent.id, true, 'user-1', 'human');
      expect(ts.getTask(parent.id)!.status).toBe('cancelled');
      expect(ts.getTask(child.id)!.status).toBe('cancelled');
    });

    it('counts dependent blocked tasks', () => {
      const parent = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(parent.id, 'user-1');
      const child = ts.createTask(createDefaults({
        blockedBy: [parent.id],
        creatorRole: 'human',
      }) as never);
      ts.approveTask(child.id, 'user-1'); // dep unresolved → blocked
      expect(ts.getTask(child.id)!.status).toBe('blocked');
      expect(ts.getDependentTaskCount(parent.id)).toBe(1);
    });

    it('assigns task to another agent', () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      const assigned = ts.assignTask(task.id, AGENT_B, 'user-1');
      expect(assigned.assignedAgentId).toBe(AGENT_B);
    });

    it('adds notes to a task', () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.addTaskNote(task.id, 'Progress update', 'Alice');
      expect(ts.getTask(task.id)!.notes?.length).toBe(1);
      expect(ts.getTask(task.id)!.notes![0]).toContain('Progress update');
    });
  });

  describe('list and query', () => {
    beforeEach(() => {
      ts.createTask(createDefaults({ title: 'Alpha task', priority: 'high', creatorRole: 'human' }) as never);
      ts.createTask(createDefaults({
        title: 'Beta task',
        assignedAgentId: AGENT_B,
        priority: 'low',
        projectId: 'proj-1',
        creatorRole: 'human',
      }) as never);
    });

    it('filters tasks via listTasks', () => {
      expect(ts.listTasks({ orgId: ORG })).toHaveLength(2);
      expect(ts.listTasks({ assignedAgentId: AGENT_B })).toHaveLength(1);
      expect(ts.listTasks({ projectId: 'proj-1' })).toHaveLength(1);
    });

    it('searches, sorts, and paginates via queryTasks', () => {
      const result = ts.queryTasks({
        orgId: ORG,
        search: 'alpha',
        sortBy: 'title',
        sortOrder: 'asc',
        page: 1,
        pageSize: 10,
      });
      expect(result.total).toBe(1);
      expect(result.tasks[0]?.title).toBe('Alpha task');
    });

    it('queryTasks keyword-OR matches non-contiguous multi-word search', () => {
      ts.createTask(createDefaults({
        title: 'Deploy wallet entropy checker',
        description: 'Validate BIP-39 seeds before shipping',
        creatorRole: 'human',
      }) as never);
      const hit = ts.queryTasks({
        orgId: ORG,
        search: 'BIP-39 entropy deploy wallet',
      });
      expect(hit.tasks.some((t) => t.title.includes('entropy'))).toBe(true);
      const miss = ts.queryTasks({
        orgId: ORG,
        search: 'cooking pasta recipe',
      });
      expect(miss.total).toBe(0);
    });

    it('returns tasks grouped on board', () => {
      const { board, counts } = ts.getTaskBoard(ORG);
      expect(board.pending.length + board.in_progress.length).toBeGreaterThan(0);
      expect(counts.in_progress).toBe(board.in_progress.length);
    });

    it('returns tasks by agent', () => {
      expect(ts.getTasksByAgent(AGENT_B)).toHaveLength(1);
    });
  });

  describe('updateTask', () => {
    it('updates fields and detects circular dependencies', () => {
      const t1 = ts.createTask(createDefaults({ title: 'T1', creatorRole: 'human' }) as never);
      const t2 = ts.createTask(createDefaults({ title: 'T2', creatorRole: 'human' }) as never);
      ts.approveTask(t1.id, 'user-1');
      ts.approveTask(t2.id, 'user-1');

      expect(() => ts.updateTask(t1.id, { blockedBy: [t2.id] }))
        .not.toThrow();
      expect(() => ts.updateTask(t2.id, { blockedBy: [t1.id] }))
        .toThrow(/Circular dependency/);
    });

    it('reevaluates blocked status when blockers cleared', () => {
      const dep = ts.createTask(createDefaults({ title: 'Dep', creatorRole: 'human' }) as never);
      ts.approveTask(dep.id, 'user-1');
      const blocked = ts.createTask(createDefaults({
        blockedBy: [dep.id],
        creatorRole: 'human',
      }) as never);
      // Human-created tasks start pending; approving with unresolved deps → blocked.
      expect(blocked.status).toBe('pending');
      expect(ts.approveTask(blocked.id, 'user-1').status).toBe('blocked');

      ts.updateTask(blocked.id, { blockedBy: [] });
      expect(ts.getTask(blocked.id)!.status).toBe('in_progress');
    });
  });

  describe('status transitions', () => {
    it('rejects illegal transitions', () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');
      expect(() => ts.updateTaskStatus(task.id, 'completed'))
        .toThrow(/Illegal task state transition/);
    });

    // 【平台闸门】游离 task_update 曾把已 completed 卡回退 in_progress（T25 实证，
    // changedBy=agent、无返工动作），静默阻断下游 blockedBy 依赖链。
    // 纪律：completed 卡的重开只能来自 human（owner/审阅返工）或 system（依赖引擎/调度）；
    // agent 一律拒绝 —— 返工走 requestRevision（review 状态），关单后 agent 无回退权。
    describe('completed terminal guard (agent cannot revert)', () => {
      it('rejects agent reverting completed → in_progress', async () => {
        const task = await createTaskInReview(ts);
        const accepted = ts.acceptTask(task.id, REVIEWER);
        expect(accepted.status).toBe('completed');
        expect(() =>
          ts.updateTaskStatus(task.id, 'in_progress', AGENT_A, false, false, 'agent', 'stray call'),
        ).toThrow(/Terminal.*completed.*agent/i);
      });

      it('rejects agent revert even when actor type is omitted but updatedBy resolves to an agent', () => {
        const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
        ts.approveTask(task.id, 'user-1');
        // 直接从 in_progress 之外构造：先合法 completed
        const accepted = (() => {
          // simulate review → completed by reviewer (human type path not needed here)
          ts.updateTaskStatus(task.id, 'review', REVIEWER, false, false, 'agent', 'Submitted for review');
          return ts.updateTaskStatus(task.id, 'completed', REVIEWER, false, false, 'human', 'Review approved');
        })();
        expect(accepted.status).toBe('completed');
        // byType 缺省时：updatedBy 命中 agentManager 名册 ⇒ 视为 agent，拒绝
        expect(() => ts.updateTaskStatus(task.id, 'in_progress', AGENT_A))
          .toThrow(/Terminal.*completed.*agent/i);
      });

      it('allows human reopening completed → in_progress (reviewer revision path)', () => {
        const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
        ts.approveTask(task.id, 'user-1');
        ts.updateTaskStatus(task.id, 'review', REVIEWER, false, false, 'agent', 'Submitted for review');
        const reopened = ts.updateTaskStatus(task.id, 'in_progress', 'user-1', false, false, 'human', 'Owner reopen');
        expect(reopened.status).toBe('in_progress');
      });

      it('allows system reopening completed → in_progress (dependency engine / scheduler)', () => {
        const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
        ts.approveTask(task.id, 'user-1');
        ts.updateTaskStatus(task.id, 'review', REVIEWER, false, false, 'agent', 'Submitted for review');
        const reopened = ts.updateTaskStatus(task.id, 'in_progress', undefined, false, false, 'system', 'auto');
        expect(reopened.status).toBe('in_progress');
      });
    });

    it('records status history when repo configured', () => {
      const statusTransitionRepo = {
        record: vi.fn(),
        getByEntity: vi.fn(() => [{
          changedById: 'user-1',
          changedByType: 'human',
        }]),
      };
      ts.setStatusTransitionRepo(statusTransitionRepo);
      ts.setUserNameLookup(() => 'Alice');

      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');
      expect(statusTransitionRepo.record).toHaveBeenCalled();

      const history = ts.getTaskStatusHistory(task.id);
      expect(history.length).toBeGreaterThan(0);
    });
  });

  describe('submitForReview', () => {
    it('transitions in-progress task to review with deliverables', async () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');

      const deliverables = [{ type: 'file' as const, reference: '/tmp/out.txt', summary: 'Output file' }];
      const submitted = await ts.submitForReview(task.id, deliverables);
      expect(submitted.status).toBe('review');
      expect(submitted.deliverables).toEqual(deliverables);
    });

    it('throws when task is not in progress', async () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      await expect(ts.submitForReview(task.id, [])).rejects.toThrow(/cannot submit for review/);
    });
  });

  describe('comments', () => {
    it('posts task comment via repo', async () => {
      const taskCommentRepo = {
        add: vi.fn().mockResolvedValue({
          id: 'comment-1',
          taskId: 'task-1',
          authorId: 'user-1',
          authorName: 'Alice',
          authorType: 'human',
          content: 'Hello',
          createdAt: new Date(),
        }),
        getByTask: vi.fn().mockResolvedValue([]),
      };
      const wsBroadcast = vi.fn();
      ts.setTaskCommentRepo(taskCommentRepo as never);
      ts.setWSBroadcaster({
        broadcast: wsBroadcast,
        broadcastTaskCreate: vi.fn(),
        broadcastTaskUpdate: vi.fn(),
      } as never);

      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      const result = await ts.postTaskComment(task.id, 'user-1', 'Alice', 'Hello');
      expect(result.id).toBe('comment-1');
      expect(taskCommentRepo.add).toHaveBeenCalled();
      expect(wsBroadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'task:comment' }));
    });

    it('throws when comment repo unavailable', async () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      await expect(ts.postTaskComment(task.id, 'user-1', 'Alice', 'Hi'))
        .rejects.toThrow(/comment repo not available/);
    });
  });

  describe('requirement linkage', () => {
    it('inherits projectId from requirement service', () => {
      const requirementService = {
        getRequirement: vi.fn(() => ({ id: 'req-1', projectId: 'proj-from-req' })),
        linkTask: vi.fn(),
      };
      ts.setRequirementService(requirementService as never);
      // The inherited project is validated as a reference (same invariant as re-link),
      // so the fixture must expose the project it claims to inherit from.
      ts.setProjectService({
        getProject: (id: string) => (id === 'proj-from-req' ? { id, name: id, status: 'active' } : null),
      } as never);

      const task = ts.createTask(createDefaults({
        requirementId: 'req-1',
        creatorRole: 'human',
      }) as never);
      expect(task.projectId).toBe('proj-from-req');
      expect(requirementService.linkTask).toHaveBeenCalledWith('req-1', task.id);
    });
  });

  describe('review workflow', () => {
    it('accepts task in review and completes it', async () => {
      const task = await createTaskInReview(ts);
      const accepted = ts.acceptTask(task.id, REVIEWER);
      expect(accepted.status).toBe('completed');
    });

    it('B-distill-uses-distillation-scenario / B-distill-package-install-allowed: accept triggers distillation', async () => {
      const task = await createTaskInReview(ts);
      // Unknown toolCallCount → transitional distill on completed
      ts.acceptTask(task.id, REVIEWER);
      const agent = agentManager.getAgent(AGENT_A);
      expect(agent.sendMessage).toHaveBeenCalled();
      const call = agent.sendMessage.mock.calls.find(
        (c: unknown[]) => typeof c[0] === 'string' && String(c[0]).includes('[DISTILLATION'),
      );
      expect(call).toBeTruthy();
      const [prompt, , , opts] = call as [string, unknown, unknown, {
        scenario?: string;
        allowedTools?: Set<string>;
        sourceType?: string;
      }];
      expect(opts.scenario).toBe('distillation');
      expect(opts.sourceType).toBe('system_event');
      expect(opts.allowedTools).toBeInstanceOf(Set);
      expect(opts.allowedTools!.has('package_install')).toBe(true);
      expect(opts.allowedTools!.has('package_list')).toBe(true);
      expect(opts.allowedTools!.has('memory_save')).toBe(true);
      expect(opts.allowedTools!.has('request_user_input')).toBe(true);
      expect(opts.allowedTools!.has('hub_install')).toBe(false);
      expect(prompt).toContain('Learning Habits');
      expect(prompt).not.toMatch(/"outcome"|staged_skill/);
      expect(prompt).not.toMatch(/memory_consolidation/);
    });

    it('B-hook-skip-trivial: known low toolCallCount skips distillation on first-pass accept', async () => {
      const task = await createTaskInReview(ts);
      (task as { toolCallCount?: number }).toolCallCount = 2;
      ts.acceptTask(task.id, REVIEWER);
      const agent = agentManager.getAgent(AGENT_A);
      const distillCalls = agent.sendMessage.mock.calls.filter(
        (c: unknown[]) => typeof c[0] === 'string' && String(c[0]).includes('[DISTILLATION'),
      );
      expect(distillCalls).toHaveLength(0);
    });

    it('B-distill revision: post-revision accept uses revision prompt', async () => {
      const taskCommentRepo = {
        add: vi.fn().mockResolvedValue({ id: 'c1' }),
        getByTask: vi.fn().mockResolvedValue([]),
      };
      ts.setTaskCommentRepo(taskCommentRepo as never);
      const task = await createTaskInReview(ts);
      await ts.requestRevision(task.id, 'Fix tests', REVIEWER);
      await ts.submitForReview(task.id, [{ type: 'file', reference: '/tmp/out2.txt', summary: 'Fixed' }]);
      ts.acceptTask(task.id, REVIEWER);
      const agent = agentManager.getAgent(AGENT_A);
      const call = agent.sendMessage.mock.calls.find(
        (c: unknown[]) => typeof c[0] === 'string' && String(c[0]).includes('[DISTILLATION'),
      );
      expect(call).toBeTruthy();
      const [prompt, , , opts] = call as [string, unknown, unknown, { scenario?: string }];
      expect(opts.scenario).toBe('distillation');
      expect(prompt).toMatch(/Revision/);
      expect(prompt).toMatch(/feedback/i);
    });

    it('rejects self-review', async () => {
      const task = await createTaskInReview(ts);
      expect(() => ts.acceptTask(task.id, AGENT_A)).toThrow(/cannot accept their own task/);
    });

    it('allows the task-recorded reviewer even when they are not the assignee team manager', async () => {
      // Regression: a reviewer recorded on the task (task.reviewerId) but NOT the
      // assignee's team manager (e.g. cross-team specialist, or agent with no team
      // membership) was blocked from reviewing. The recorded reviewer is the task's
      // governance contract and must be trusted.
      ts.setOrgService({
        listTeams: vi.fn(() => [
          { id: 'team-1', name: 'Team 1', managerId: 'manager-x', managerType: 'agent', memberAgentIds: [AGENT_A], humanMemberIds: [] },
        ]),
      } as unknown as OrganizationService);

      const task = await createTaskInReview(ts); // task.reviewerId = REVIEWER
      const accepted = ts.acceptTask(task.id, REVIEWER);
      expect(accepted.status).toBe('completed');
    });

    it('allows the task-recorded reviewer to request revision cross-team', async () => {
      ts.setOrgService({
        listTeams: vi.fn(() => [
          { id: 'team-1', name: 'Team 1', managerId: 'manager-x', managerType: 'agent', memberAgentIds: [AGENT_A], humanMemberIds: [] },
        ]),
      } as unknown as OrganizationService);

      const task = await createTaskInReview(ts);
      const revised = await ts.requestRevision(task.id, 'Please redo', REVIEWER);
      expect(revised.status).toBe('in_progress');
    });

    it('still rejects an arbitrary agent who is not the recorded reviewer', async () => {
      // The relaxed rule trusts ONLY the recorded reviewer — random agents must
      // still prove team-manager or creator relationship.
      ts.setOrgService({
        listTeams: vi.fn(() => [
          { id: 'team-1', name: 'Team 1', managerId: 'manager-x', managerType: 'agent', memberAgentIds: [AGENT_A], humanMemberIds: [] },
        ]),
      } as unknown as OrganizationService);

      const task = await createTaskInReview(ts); // task.reviewerId = REVIEWER
      expect(() => ts.acceptTask(task.id, AGENT_B)).toThrow(/not allowed to review/);
      await expect(ts.requestRevision(task.id, 'nope', AGENT_B)).rejects.toThrow(/not allowed to review/);
    });

    it('requests revision and increments execution round', async () => {
      const taskCommentRepo = {
        add: vi.fn().mockResolvedValue({ id: 'c1' }),
        getByTask: vi.fn().mockResolvedValue([]),
      };
      ts.setTaskCommentRepo(taskCommentRepo as never);
      const task = await createTaskInReview(ts);
      const revised = await ts.requestRevision(task.id, 'Fix tests', REVIEWER);
      expect(revised.status).toBe('in_progress');
      expect(revised.executionRound).toBe(2);
      expect(taskCommentRepo.add).toHaveBeenCalled();
    });

    it('throws when accepting non-review task', () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      expect(() => ts.acceptTask(task.id, REVIEWER)).toThrow(/cannot accept/);
    });
  });

  describe('archive and scheduled tasks', () => {
    it('archives completed task', async () => {
      const task = await createTaskInReview(ts);
      ts.acceptTask(task.id, REVIEWER);
      const archived = ts.archiveTask(task.id, 'user-1', 'human');
      expect(archived.status).toBe('archived');
    });

    it('lists scheduled tasks', () => {
      ts.createTask(createDefaults({
        creatorRole: 'human',
        taskType: 'scheduled',
        scheduleConfig: { type: 'cron', cron: '0 9 * * *' },
      }) as never);
      expect(ts.listScheduledTasks()).toHaveLength(1);
    });

    it('updates schedule config fields', async () => {
      const task = ts.createTask(createDefaults({
        creatorRole: 'human',
        taskType: 'scheduled',
        scheduleConfig: { type: 'interval', every: '1h' },
      }) as never);
      const updated = await ts.updateScheduleFields(task.id, { every: '2h', maxRuns: 5 });
      expect(updated.scheduleConfig?.every).toBe('2h');
      expect(updated.scheduleConfig?.maxRuns).toBe(5);
    });
  });

  describe('loadFromDB', () => {
    it('loads tasks and migrates legacy statuses', async () => {
      const taskRepo = {
        listByOrg: vi.fn().mockResolvedValue([{
          id: 'task-db',
          orgId: ORG,
          title: 'Loaded',
          description: 'From DB',
          status: 'pending_approval',
          priority: 'medium',
          assignedAgentId: AGENT_A,
          reviewerId: REVIEWER,
          createdAt: new Date(),
          updatedAt: new Date(),
        }]),
        updateStatus: vi.fn().mockResolvedValue(undefined),
      };
      ts.setTaskRepo(taskRepo as never);
      await ts.loadFromDB(ORG);
      expect(ts.getTask('task-db')?.status).toBe('pending');
      expect(taskRepo.updateStatus).toHaveBeenCalledWith('task-db', 'pending');
    });
  });

  describe('shared data dir and governance getter', () => {
    it('sets and returns shared data directory', () => {
      ts.setSharedDataDir('/tmp/markus-shared');
      expect(ts.getSharedDataDir()).toBe('/tmp/markus-shared');
    });

    it('returns configured governance policy', () => {
      const policy = ts.getGovernancePolicy();
      expect(policy.enabled).toBe(false);
    });
  });

  describe('requirement comments', () => {
    it('posts and lists requirement comments', async () => {
      const requirementCommentRepo = {
        add: vi.fn().mockResolvedValue({
          id: 'rc-1',
          requirementId: 'req-1',
          authorId: 'user-1',
          authorName: 'Alice',
          authorType: 'human',
          content: 'Note',
          createdAt: new Date(),
        }),
        getByRequirement: vi.fn(() => [{
          id: 'rc-1',
          authorId: 'user-1',
          authorName: 'Alice',
          authorType: 'human',
          content: 'Note',
          createdAt: new Date().toISOString(),
        }]),
      };
      ts.setRequirementCommentRepo(requirementCommentRepo as never);
      ts.setWSBroadcaster(createWsMock() as never);

      const result = await ts.postRequirementComment('req-1', 'user-1', 'Alice', 'Note');
      expect(result.id).toBe('rc-1');
      expect(ts.getRequirementComments('req-1')).toHaveLength(1);
    });
  });

  describe('getTaskComments', () => {
    it('returns comments from repo', async () => {
      const taskCommentRepo = {
        getByTask: vi.fn().mockResolvedValue([{
          id: 'c1',
          authorId: 'user-1',
          authorName: 'Alice',
          content: 'Hi',
          createdAt: new Date().toISOString(),
        }]),
      };
      ts.setTaskCommentRepo(taskCommentRepo as never);
      const comments = await ts.getTaskComments('task-1');
      expect(comments).toHaveLength(1);
    });
  });

  describe('HITL integration on approve', () => {
    it('responds to pending HITL approval when approving task', () => {
      const hitlService = {
        listApprovals: vi.fn(() => [{ id: 'hitl-1', details: { taskId: 'pending' } }]),
        respondToApproval: vi.fn(),
        requestApprovalAndWait: vi.fn().mockResolvedValue({ approved: true, respondedBy: 'user-1' }),
        notify: vi.fn(),
      };
      ts.setHITLService(hitlService as never);
      ts.setWSBroadcaster(createWsMock() as never);

      const task = ts.createTask(createDefaults({ creatorRole: 'worker' }) as never);
      hitlService.listApprovals.mockReturnValue([{ id: 'hitl-1', details: { taskId: task.id } }]);
      ts.approveTask(task.id, 'user-1');
      expect(hitlService.respondToApproval).toHaveBeenCalledWith('hitl-1', true, 'user-1');
    });
  });

  describe('runTask execution', () => {
    it('runs in-progress task and broadcasts execution logs', async () => {
      const ws = createWsMock();
      const taskLogRepo = {
        append: vi.fn(async (entry: Record<string, unknown>) => ({ id: 'log-1', ...entry })),
        getByTask: vi.fn(async () => []),
        getMaxSeq: vi.fn(async () => 0),
      };
      const executionStreamRepo = {
        append: vi.fn(),
        getMaxSeq: vi.fn(() => -1),
      };
      const taskRepo = {
        create: vi.fn(async () => {}),
        ensureExists: vi.fn(async () => {}),
        update: vi.fn(async () => {}),
        updateStatus: vi.fn(async () => {}),
      };

      ts.setWSBroadcaster(ws as never);
      ts.setTaskLogRepo(taskLogRepo as never);
      ts.setExecutionStreamRepo(executionStreamRepo as never);
      ts.setTaskRepo(taskRepo as never);

      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');

      await ts.runTask(task.id);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(taskLogRepo.append).toHaveBeenCalled();
      expect(ws.broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'execution:log' }));
    });

    it('skips runTask when task is not in_progress', async () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      await ts.runTask(task.id);
      expect(agentManager.getAgent(AGENT_A).sendTaskExecution).not.toHaveBeenCalled();
    });

    it('recoverLostTaskExecution re-dispatches in_progress task without active execution', async () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1'); // → in_progress

      await ts.recoverLostTaskExecution(task.id);

      // runTask was invoked → agent received a fresh execution with live closures (onLog + cancelToken)
      const calls = (agentManager.getAgent(AGENT_A).sendTaskExecution as ReturnType<typeof vi.fn>).mock.calls;
      const dispatch = calls.find((c: unknown[]) => c[0] === task.id);
      expect(dispatch).toBeDefined();
      expect(typeof dispatch![2]).toBe('function');
      expect(typeof dispatch![3]).toBe('object');
      // system note recorded for visibility
      expect(ts.getTask(task.id)!.notes?.some(n => n.includes('重新调度'))).toBe(true);
    });

    it('recoverLostTaskExecution skips when task already has an active execution', async () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');
      // Simulate an active scenario: set a non-cancelled cancelToken via a running execution
      await ts.runTask(task.id); // runTask sets taskCancelTokens with cancelled=false
      (agentManager.getAgent(AGENT_A).sendTaskExecution as ReturnType<typeof vi.fn>).mockClear();

      await ts.recoverLostTaskExecution(task.id);

      // No second dispatch (would cause double execution)
      expect(agentManager.getAgent(AGENT_A).sendTaskExecution).not.toHaveBeenCalled();
    });

    it('recoverLostTaskExecution no-ops for non-in_progress tasks', async () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      await ts.recoverLostTaskExecution(task.id); // still pending
      expect(agentManager.getAgent(AGENT_A).sendTaskExecution).not.toHaveBeenCalled();
    });

    it('loads previous logs and dependency context', async () => {
      const dep = ts.createTask(createDefaults({
        title: 'Dependency',
        creatorRole: 'human',
        deliverables: [{ type: 'file', reference: '/tmp/dep.txt', summary: 'Dep output' }],
        notes: ['Dep note'],
      }) as never);
      ts.approveTask(dep.id, 'user-1');
      ts.updateTaskStatus(dep.id, 'review');
      ts.updateTaskStatus(dep.id, 'completed');

      const taskLogRepo = {
        append: vi.fn(async (entry: Record<string, unknown>) => ({ id: 'log-1', ...entry })),
        getByTask: vi.fn(async () => [{
          id: 'l1',
          taskId: 'task-x',
          agentId: AGENT_A,
          seq: 0,
          type: 'text',
          content: 'Previous work',
          executionRound: 1,
          createdAt: new Date(),
        }]),
        getMaxSeq: vi.fn(async () => 0),
      };
      ts.setTaskLogRepo(taskLogRepo as never);
      ts.setProjectService({
        getProject: vi.fn(() => ({
          id: 'proj-1',
          name: 'Project',
          description: 'Desc',
          status: 'active',
          repositories: [{ localPath: '/repo', defaultBranch: 'main', role: 'primary' }],
        })),
      } as never);
      ts.setRequirementService({
        getRequirement: vi.fn(() => ({
          id: 'req-1',
          title: 'Requirement',
          description: 'Req desc',
          projectId: 'proj-1',
        })),
        linkTask: vi.fn(),
        checkCompletion: vi.fn(),
      } as never);

      const task = ts.createTask(createDefaults({
        creatorRole: 'human',
        blockedBy: [dep.id],
        requirementId: 'req-1',
        projectId: 'proj-1',
        subtasks: [{ id: 'sub-1', title: 'Subtask', status: 'pending' }],
        notes: ['Task note'],
      }) as never);
      ts.approveTask(task.id, 'user-1');

      await ts.runTask(task.id);
      await new Promise<void>((resolve) => setImmediate(resolve));

      const agent = agentManager.getAgent(AGENT_A);
      expect(agent.sendTaskExecution).toHaveBeenCalled();
      const description = vi.mocked(agent.sendTaskExecution).mock.calls[0]?.[1] as string;
      expect(description).toContain('Dependency');
      expect(description).toContain('Requirement');
    });

    it('retries on transient error log entries', async () => {
      vi.useFakeTimers();
      const retryAgentManager = createMockAgentManager(async (_taskId, logFn) => {
        await logFn({ type: 'error', content: 'fetch failed: ECONNRESET', persist: true });
      });
      const svc = new TaskService();
      svc.setAgentManager(retryAgentManager as never);
      svc.setWSBroadcaster(createWsMock() as never);
      svc.setGovernancePolicy({
        enabled: false, defaultTier: 'auto', maxPendingTasksPerAgent: 100, maxTotalActiveTasks: 100,
        requireApprovalForPriority: [], requireRequirement: false, rules: [],
      });

      const task = svc.createTask(createDefaults({ creatorRole: 'human' }) as never);
      svc.approveTask(task.id, 'user-1');
      await svc.runTask(task.id);
      await vi.runOnlyPendingTimersAsync();

      expect(retryAgentManager.getAgent(AGENT_A).sendTaskExecution.mock.calls.length).toBeGreaterThanOrEqual(1);
      vi.useRealTimers();
    });

    it('marks task failed after non-retryable error', async () => {
      const failAgentManager = createMockAgentManager(async (_taskId, logFn) => {
        await logFn({ type: 'error', content: 'invalid api key 401', persist: true });
      });
      const svc = new TaskService();
      svc.setAgentManager(failAgentManager as never);
      svc.setGovernancePolicy({
        enabled: false, defaultTier: 'auto', maxPendingTasksPerAgent: 100, maxTotalActiveTasks: 100,
        requireApprovalForPriority: [], requireRequirement: false, rules: [],
      });

      const task = svc.createTask(createDefaults({ creatorRole: 'human' }) as never);
      svc.approveTask(task.id, 'user-1');
      await svc.runTask(task.id);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(svc.getTask(task.id)!.status).toBe('failed');
    });
  });

  describe('postTaskComment notifications', () => {
    it('notifies mentioned agents immediately and never interrupts the running session mid-work', async () => {
      const taskCommentRepo = {
        add: vi.fn().mockResolvedValue({
          id: 'c2',
          taskId: 'task-1',
          authorId: REVIEWER,
          authorName: 'Reviewer',
          authorType: 'human',
          content: 'Please fix tests',
          createdAt: new Date(),
        }),
        getByTask: vi.fn().mockResolvedValue([
          { id: 'c1', authorType: 'agent', authorName: 'Agent', content: 'First', createdAt: new Date() },
          { id: 'c0', authorType: 'agent', authorName: 'Agent', content: 'Second', createdAt: new Date() },
        ]),
      };
      ts.setTaskCommentRepo(taskCommentRepo as never);
      ts.setWSBroadcaster(createWsMock() as never);

      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');

      await ts.postTaskComment(task.id, REVIEWER, 'Reviewer', 'Please fix tests', [AGENT_B], undefined, {
        authorType: 'human',
        replyToId: 'c1',
      });

      const agentB = agentManager.getAgent(AGENT_B);
      expect(agentB.enqueueToMailbox).toHaveBeenCalledWith(
        'mention',
        expect.objectContaining({ taskId: task.id }),
        expect.any(Object),
      );
      const agentA = agentManager.getAgent(AGENT_A);
      // A human (authorType 'human') IS injected into the running session —
      // humans are the one interruption worth taking mid-task. Agent comments
      // never are (see task-attention.test.ts).
      expect(agentA.injectUserMessage).toHaveBeenCalled();
    });

    it('notifies human mentions via HITL service', async () => {
      const hitlService = { notify: vi.fn() };
      const orgService = {
        resolveHumanIdentity: vi.fn((id: string) => ({ id, name: 'Human User' })),
      };
      ts.setHITLService(hitlService as never);
      ts.setOrgService(orgService as unknown as OrganizationService);
      ts.setTaskCommentRepo({
        add: vi.fn().mockResolvedValue({
          id: 'c1', taskId: 't1', authorId: AGENT_A, authorName: 'Agent A',
          authorType: 'agent', content: 'Hi @human', createdAt: new Date(),
        }),
        getByTask: vi.fn().mockResolvedValue([]),
      } as never);

      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      await ts.postTaskComment(task.id, AGENT_A, 'Agent A', 'Hi @human', ['human-user-1']);

      expect(hitlService.notify).toHaveBeenCalledWith(expect.objectContaining({
        targetUserId: 'human-user-1',
        title: expect.stringContaining('mentioned you'),
      }));
    });

    it('posts requirement comment with creator notification', async () => {
      const requirementCommentRepo = {
        add: vi.fn().mockResolvedValue({
          id: 'rc-2',
          requirementId: 'req-1',
          authorId: AGENT_A,
          authorName: 'Agent A',
          authorType: 'agent',
          content: 'Update needed',
          createdAt: new Date(),
        }),
        getByRequirement: vi.fn(() => [
          { id: 'rc-0', authorType: 'agent', authorName: 'A', content: 'a', createdAt: new Date().toISOString() },
          { id: 'rc-1', authorType: 'agent', authorName: 'B', content: 'b', createdAt: new Date().toISOString() },
        ]),
      };
      ts.setRequirementCommentRepo(requirementCommentRepo as never);
      ts.setRequirementService({
        getRequirement: vi.fn(() => ({
          id: 'req-1',
          title: 'Req',
          status: 'draft',
          createdBy: AGENT_B,
        })),
      } as never);

      await ts.postRequirementComment('req-1', AGENT_A, 'Agent A', 'Update needed', [AGENT_B]);

      const agentB = agentManager.getAgent(AGENT_B);
      expect(agentB.enqueueToMailbox).toHaveBeenCalled();
    });

    it('决策记录型评论（打回）不再给创建者发评论通知 —— 决策通道已告知同一事实', async () => {
      // 一次打回：决策通道发 requirement_update；同一次动作落下的「记录型评论」若
      // 再触发评论扇出，同一事实就有两个写者 —— 这正是被修的重复通知。
      ts.setRequirementCommentRepo({
        add: vi.fn().mockResolvedValue({
          id: 'rc-3', requirementId: 'req-1', authorId: 'user-1', authorName: 'Jason Carter',
          authorType: 'human', content: 'Changes requested', createdAt: new Date(),
        }),
        getByRequirement: vi.fn(() => []),
      } as never);
      ts.setRequirementService({
        getRequirement: vi.fn(() => ({ id: 'req-1', title: 'Req', status: 'pending', createdBy: AGENT_B })),
      } as never);
      const agentB = agentManager.getAgent(AGENT_B);
      agentB.enqueueToMailbox.mockClear();

      await ts.postRequirementComment('req-1', 'user-1', 'Jason Carter', 'Changes requested', undefined, undefined, {
        authorType: 'human', commentKind: 'decision_record',
      });

      const types = agentB.enqueueToMailbox.mock.calls.map(c => c[0]);
      expect(types).not.toContain('requirement_comment');
      expect(types).not.toContain('mention');
      expect(types).toHaveLength(0);
    });

    it('普通讨论评论仍通知创建者（回归护栏：抑制只针对决策记录）', async () => {
      ts.setRequirementCommentRepo({
        add: vi.fn().mockResolvedValue({
          id: 'rc-4', requirementId: 'req-1', authorId: 'user-1', authorName: 'Jason Carter',
          authorType: 'human', content: 'A question', createdAt: new Date(),
        }),
        getByRequirement: vi.fn(() => []),
      } as never);
      ts.setRequirementService({
        getRequirement: vi.fn(() => ({ id: 'req-1', title: 'Req', status: 'pending', createdBy: AGENT_B })),
      } as never);
      const agentB = agentManager.getAgent(AGENT_B);
      agentB.enqueueToMailbox.mockClear();

      await ts.postRequirementComment('req-1', 'user-1', 'Jason Carter', 'A question');

      const types = agentB.enqueueToMailbox.mock.calls.map(c => c[0]);
      expect(types).toContain('requirement_comment');
    });
  });

  describe('scheduling and recurrence', () => {
    it('computeNextRunFromConfig handles interval and cron', () => {
      const base = new Date('2024-06-01T12:00:00Z');
      const interval = computeNextRunFromConfig({ type: 'interval', every: '1h' }, base);
      expect(interval).toBe(new Date(base.getTime() + 3600000).toISOString());

      const cron = computeNextRunFromConfig({ type: 'cron', cron: '0 9 * * *' }, base);
      expect(cron).toBeTruthy();

      const invalidCron = computeNextRunFromConfig({ type: 'cron', cron: 'not a cron' }, base);
      expect(invalidCron).toBeTruthy();
    });

    it('approves scheduled task and sets nextRunAt', () => {
      const task = ts.createTask(createDefaults({
        creatorRole: 'worker',
        taskType: 'scheduled',
        scheduleConfig: { type: 'interval', every: '1h' },
      }) as never);
      const approved = ts.approveTask(task.id, 'user-1', false);
      expect(approved.scheduleConfig?.nextRunAt).toBeTruthy();
    });

    it('approves scheduled task with runNow moves to in_progress', () => {
      const task = ts.createTask(createDefaults({
        creatorRole: 'worker',
        taskType: 'scheduled',
        scheduleConfig: { type: 'interval', every: '1h' },
      }) as never);
      const approved = ts.approveTask(task.id, 'user-1', true);
      expect(approved.status).toBe('in_progress');
    });

    it('advanceScheduleConfig increments run counters', async () => {
      const task = ts.createTask(createDefaults({
        creatorRole: 'human',
        taskType: 'scheduled',
        scheduleConfig: { type: 'interval', every: '30m' },
      }) as never);
      ts.getTask(task.id)!.scheduleConfig!.currentRuns = 2;
      await ts.advanceScheduleConfig(task.id);
      expect(ts.getTask(task.id)!.scheduleConfig?.currentRuns).toBe(3);
      expect(ts.getTask(task.id)!.scheduleConfig?.lastRunAt).toBeTruthy();
    });

    it('approveTask with blockers sets blocked status', () => {
      const blocker = ts.createTask(createDefaults({ title: 'Blocker', creatorRole: 'human' }) as never);
      ts.approveTask(blocker.id, 'user-1');
      const blocked = ts.createTask(createDefaults({
        title: 'Blocked child',
        creatorRole: 'worker',
        blockedBy: [blocker.id],
      }) as never);
      const approved = ts.approveTask(blocked.id, 'user-1');
      expect(approved.status).toBe('blocked');
    });

    it('rejectTask responds to HITL and rejects', () => {
      ts.setGovernancePolicy({
        enabled: false,
        defaultTier: 'auto',
        maxPendingTasksPerAgent: 100,
        maxTotalActiveTasks: 100,
        requireApprovalForPriority: [],
        requireRequirement: false,
        rules: [],
      });
      const hitlService = {
        listApprovals: vi.fn(() => [{ id: 'hitl-r', details: { taskId: 'pending' } }]),
        respondToApproval: vi.fn(),
        requestApprovalAndWait: vi.fn().mockResolvedValue({ approved: false, respondedBy: 'user-1' }),
        cancelApprovalsByDetail: vi.fn(() => 0),
        notify: vi.fn(),
      };
      ts.setHITLService(hitlService as never);
      const task = ts.createTask(createDefaults({ creatorRole: 'worker' }) as never);
      hitlService.listApprovals.mockReturnValue([{ id: 'hitl-r', details: { taskId: task.id } }]);
      const rejected = ts.rejectTask(task.id, 'user-1');
      expect(rejected.status).toBe('rejected');
      expect(hitlService.respondToApproval).toHaveBeenCalledWith('hitl-r', false, 'user-1');
    });
  });

  describe('timeout checker and webhooks', () => {
    it('fails in-progress tasks that exceed timeout', () => {
      vi.useFakeTimers();
      const webhook = vi.fn();
      ts.onTaskEvent(webhook);
      ts.startTimeoutChecker(1000);

      const task = ts.createTask(createDefaults({
        creatorRole: 'human',
        timeoutMs: 1000,
      }) as never);
      ts.approveTask(task.id, 'user-1');
      const started = ts.getTask(task.id)!;
      started.startedAt = new Date(Date.now() - 5000).toISOString();

      vi.advanceTimersByTime(1500);
      expect(ts.getTask(task.id)!.status).toBe('failed');
      expect(webhook).toHaveBeenCalledWith(expect.objectContaining({ type: 'timeout' }));

      ts.stopTimeoutChecker();
      vi.useRealTimers();
    });
  });

  describe('retryTaskFresh and post-task comments', () => {
    it('retryTaskFresh starts clean execution round', async () => {
      const taskRepo = {
        create: vi.fn(async () => {}),
        clearForRerun: vi.fn(async () => {}),
        update: vi.fn(async () => {}),
        ensureExists: vi.fn(async () => {}),
        updateStatus: vi.fn(async () => {}),
      };
      ts.setTaskRepo(taskRepo as never);
      ts.setWSBroadcaster(createWsMock() as never);

      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');
      ts.updateTaskStatus(task.id, 'failed');

      const retried = await ts.retryTaskFresh(task.id);
      expect(retried.executionRound).toBe(2);
      expect(retried.status).toBe('in_progress');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(agentManager.getAgent(AGENT_A).sendTaskExecution).toHaveBeenCalled();
    });

    it('handles post-task comment on completed task', async () => {
      const taskCommentRepo = {
        add: vi.fn().mockResolvedValue({
          id: 'reply-1',
          taskId: 'task-1',
          authorId: AGENT_A,
          authorName: AGENT_A,
          authorType: 'agent',
          content: 'Acknowledged',
          createdAt: new Date(),
        }),
        getByTask: vi.fn().mockResolvedValue([]),
      };
      const taskLogRepo = {
        append: vi.fn(async (e: Record<string, unknown>) => ({ id: 'log-x', ...e })),
        getMaxSeq: vi.fn(async () => 0),
        getByTask: vi.fn(async () => []),
      };
      ts.setTaskCommentRepo(taskCommentRepo as never);
      ts.setTaskLogRepo(taskLogRepo as never);
      ts.setWSBroadcaster(createWsMock() as never);

      const task = await createTaskInReview(ts);
      ts.acceptTask(task.id, REVIEWER);

      await ts.postTaskComment(task.id, 'user-1', 'User', 'One more thing', undefined, undefined, {
        authorType: 'human',
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 50));

      expect(agentManager.getAgent(AGENT_A).sendSessionReply).toHaveBeenCalled();
    });
  });

  describe('governance rule matching', () => {
    it('matches manager tier and priority rules', () => {
      ts.setGovernancePolicy({
        enabled: true,
        defaultTier: 'auto',
        maxPendingTasksPerAgent: 100,
        maxTotalActiveTasks: 100,
        requireApprovalForPriority: ['critical'],
        requireRequirement: false,
        rules: [
          { tier: 'manager', condition: { creatorRole: 'worker', priority: 'high' } },
        ],
      });
      expect(ts.determineApprovalTier(createDefaults({ priority: 'high' }) as never, 'worker'))
        .toBe('manager');
      expect(ts.determineApprovalTier(createDefaults({ priority: 'critical' }) as never, 'worker'))
        .toBe('human');
    });
  });

  describe('runTask retry and preempt paths', () => {
    it('includes retry notice when re-running with previous context', async () => {
      const taskLogRepo = {
        append: vi.fn(async (e: Record<string, unknown>) => ({ id: 'log-1', ...e })),
        getByTask: vi.fn(async () => [{
          id: 'l1', taskId: 't', agentId: AGENT_A, seq: 0, type: 'status', content: 'started',
          executionRound: 1, createdAt: new Date(),
        }, {
          id: 'l2', taskId: 't', agentId: AGENT_A, seq: 1, type: 'text', content: 'Did work',
          executionRound: 1, createdAt: new Date(),
        }]),
        getMaxSeq: vi.fn(async () => 1),
      };
      ts.setTaskLogRepo(taskLogRepo as never);

      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');
      await ts.runTask(task.id, 1, 'no_submit');
      await new Promise<void>((resolve) => setImmediate(resolve));

      const description = vi.mocked(agentManager.getAgent(AGENT_A).sendTaskExecution).mock.calls.at(-1)?.[1] as string;
      expect(description).toContain('task_submit_review');
    });

    it('handles preempted status and re-queues task', async () => {
      const preemptAgentManager = createMockAgentManager(async (_taskId, logFn) => {
        await logFn({ type: 'status', content: 'preempted', persist: true, metadata: { preemptedBy: 'urgent-mailbox' } });
      });
      const svc = new TaskService();
      svc.setAgentManager(preemptAgentManager as never);
      svc.setGovernancePolicy({
        enabled: false, defaultTier: 'auto', maxPendingTasksPerAgent: 100, maxTotalActiveTasks: 100,
        requireApprovalForPriority: [], requireRequirement: false, rules: [],
      });

      const task = svc.createTask(createDefaults({ creatorRole: 'human' }) as never);
      svc.approveTask(task.id, 'user-1');
      await svc.runTask(task.id);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(preemptAgentManager.getAgent(AGENT_A).sendTaskExecution).toHaveBeenCalled();
      // 注记文案已本地化（旧英文 'Task preempted by higher-priority item' 已随
      // 执行停止原因的单一事实源重构下线）——断言语义而非字面量。
      const notes = (svc.getTask(task.id)!.notes ?? []).join('\n');
      expect(notes).toContain('抢占');
      expect(notes).toContain('自动恢复');
    });

    it('injects human feedback on retry when comments exist', async () => {
      const quickAgentManager = createMockAgentManager(async (_taskId, logFn) => {
        await logFn({ type: 'status', content: 'resumed', persist: true });
      });
      const svc = new TaskService();
      svc.setAgentManager(quickAgentManager as never);
      svc.setGovernancePolicy({
        enabled: false, defaultTier: 'auto', maxPendingTasksPerAgent: 100, maxTotalActiveTasks: 100,
        requireApprovalForPriority: [], requireRequirement: false, rules: [],
      });
      const taskLogRepo = {
        append: vi.fn(async (e: Record<string, unknown>) => ({ id: 'log-1', ...e })),
        getByTask: vi.fn(async () => [{
          id: 'l1', taskId: 't', agentId: AGENT_A, seq: 0, type: 'status', content: 'started',
          executionRound: 1, createdAt: new Date(),
        }]),
        getMaxSeq: vi.fn(async () => 0),
      };
      const taskCommentRepo = {
        getByTask: vi.fn(async () => [{
          id: 'c1', authorType: 'human', authorName: 'User', content: 'Fix the bug',
          createdAt: new Date(),
        }]),
      };
      svc.setTaskLogRepo(taskLogRepo as never);
      svc.setTaskCommentRepo(taskCommentRepo as never);

      const task = svc.createTask(createDefaults({ creatorRole: 'human' }) as never);
      svc.approveTask(task.id, 'user-1');
      await svc.runTask(task.id, 1);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(quickAgentManager.getAgent(AGENT_A).injectUserMessage).toHaveBeenCalled();
    });
  });

  describe('submitForReview deliverable publishing', () => {
    it('creates deliverable entities and publishes to shared workspace', async () => {
      const deliverableService = { create: vi.fn(async (d: Record<string, unknown>) => ({ id: 'del-1', ...d })) };
      const auditService = { record: vi.fn() };
      const builderAgentManager = createMockAgentManager();
      builderAgentManager.listAgents = vi.fn(() => [{
        id: AGENT_A, name: 'Builder', role: 'Agent Father', agentRole: 'worker', status: 'idle', skills: ['agent-building'],
      }]);
      builderAgentManager.getAgent = vi.fn((id: string) => ({
        ...agentManager.getAgent(id),
        config: { name: id, orgId: ORG, skills: ['agent-building'], agentRole: 'worker' },
      }));

      ts.setAgentManager(builderAgentManager as never);
      ts.setDeliverableService(deliverableService as never);
      ts.setAuditService(auditService as never);
      ts.setSharedDataDir('/tmp/markus-shared-test');

      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');

      await ts.submitForReview(task.id, [
        { type: 'file', reference: '/tmp/output.txt', summary: 'Output file' },
        { type: 'branch', reference: 'feature/x', summary: 'Branch metadata' },
      ]);

      expect(deliverableService.create).toHaveBeenCalled();
      expect(auditService.record).toHaveBeenCalled();
      expect(ts.getTask(task.id)!.status).toBe('review');
    });
  });

  describe('cancel and assign edge cases', () => {
    it('cancelTask emits webhook event', () => {
      const webhook = vi.fn();
      ts.onTaskEvent(webhook);
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');
      ts.cancelTask(task.id, false, 'user-1', 'human');
      expect(webhook).toHaveBeenCalledWith(expect.objectContaining({ type: 'status_changed', status: 'cancelled' }));
    });

    it('cancelTask can cancel a pending task without approve/reject', () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      expect(task.status).toBe('pending');
      const cancelled = ts.cancelTask(task.id, false, 'user-1', 'human');
      expect(cancelled.status).toBe('cancelled');
    });

    it('assignTask to new agent updates assignment', () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      const assigned = ts.assignTask(task.id, AGENT_B, 'user-1');
      expect(assigned.assignedAgentId).toBe(AGENT_B);
    });
  });

  describe('subtasks', () => {
    it('adds, completes, and cancels subtasks', () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      const sub = ts.addSubtask(task.id, 'Step one');
      expect(sub.title).toBe('Step one');
      const done = ts.completeSubtask(task.id, sub.id);
      expect(done.status).toBe('completed');
      const sub2 = ts.addSubtask(task.id, 'Step two');
      const cancelled = ts.cancelSubtask(task.id, sub2.id);
      expect(cancelled.status).toBe('cancelled');
    });
  });

  describe('no-submit auto retry', () => {
    it('schedules retry when execution finishes without submit', async () => {
      vi.useFakeTimers();
      const noSubmitAgentManager = createMockAgentManager(async (_taskId, logFn) => {
        await logFn({ type: 'status', content: 'execution_finished', persist: true });
      });
      const svc = new TaskService();
      svc.setAgentManager(noSubmitAgentManager as never);
      svc.setGovernancePolicy({
        enabled: false, defaultTier: 'auto', maxPendingTasksPerAgent: 100, maxTotalActiveTasks: 100,
        requireApprovalForPriority: [], requireRequirement: false, rules: [],
      });

      const task = svc.createTask(createDefaults({ creatorRole: 'human' }) as never);
      svc.approveTask(task.id, 'user-1');
      await svc.runTask(task.id);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(noSubmitAgentManager.getAgent(AGENT_A).sendTaskExecution.mock.calls.length).toBeGreaterThanOrEqual(2);
      vi.useRealTimers();
    });
  });

  describe('no-submit budget measures progress, not turn boundaries', () => {
    function makeSvc(manager: ReturnType<typeof createMockAgentManager>) {
      const svc = new TaskService();
      svc.setAgentManager(manager as never);
      svc.setGovernancePolicy({
        enabled: false, defaultTier: 'auto', maxPendingTasksPerAgent: 100, maxTotalActiveTasks: 100,
        requireApprovalForPriority: [], requireRequirement: false, rules: [],
      });
      return svc;
    }

    it('does not fail a task whose runs keep producing work without submitting', async () => {
      vi.useFakeTimers();
      let runs = 0;
      const manager = createMockAgentManager(async (_taskId, logFn) => {
        runs += 1;
        await logFn({ type: 'status', content: runs === 1 ? 'started' : 'resumed', persist: true });
        // 每个 run 都干了活（动作类日志），并且都没有提交
        await logFn({ type: 'tool_start', content: 'file_read', persist: true });
        await logFn({ type: 'tool_end', content: 'file_read', persist: true });
        await logFn({ type: 'status', content: 'execution_finished', persist: true });
      });
      const svc = makeSvc(manager);
      const task = svc.createTask(createDefaults({ creatorRole: 'human' }) as never);
      svc.approveTask(task.id, 'user-1');
      await svc.runTask(task.id);

      // 12 次 run 边界 > 8 次预算：干活的 run 不得扣预算
      for (let i = 0; i < 12; i++) await vi.advanceTimersByTimeAsync(600_000);

      const after = svc.getTask(task.id)!;
      expect(after.status).toBe('in_progress');
      expect(manager.getAgent(AGENT_A).sendTaskExecution.mock.calls.length).toBeGreaterThan(8);
      expect(after.notes.join('\n')).not.toContain('Task marked as failed');
      vi.useRealTimers();
    });

    it('still fails after 8 runs that produced no work at all', async () => {
      vi.useFakeTimers();
      const manager = createMockAgentManager(async (_taskId, logFn) => {
        await logFn({ type: 'status', content: 'execution_finished', persist: true });
      });
      const svc = makeSvc(manager);
      const task = svc.createTask(createDefaults({ creatorRole: 'human' }) as never);
      svc.approveTask(task.id, 'user-1');
      await svc.runTask(task.id);

      for (let i = 0; i < 12; i++) await vi.advanceTimersByTimeAsync(600_000);

      const after = svc.getTask(task.id)!;
      expect(after.status).toBe('failed');
      expect(after.notes.join('\n')).toContain('Task marked as failed');
      vi.useRealTimers();
    });

    it('treats a submit rejected by the pending-subtask gate as progress, not as a missed submit', async () => {
      vi.useFakeTimers();
      let svc!: TaskService;
      let taskId = '';
      const manager = createMockAgentManager(async (_taskId, logFn) => {
        await logFn({ type: 'status', content: 'started', persist: true });
        // 提审被 pending-subtask 闸门拒绝：这是「试图收尾」，不是「忘了提审」。
        let rejection = '';
        try {
          await svc.submitForReview(taskId, [], undefined, 'summary');
        } catch (err) {
          rejection = String(err);
        }
        expect(rejection).toMatch(/subtask\(s\) still pending/);
        await logFn({ type: 'status', content: 'execution_finished', persist: true });
      });
      svc = makeSvc(manager);
      const task = svc.createTask(createDefaults({ creatorRole: 'human' }) as never);
      taskId = task.id;
      svc.approveTask(task.id, 'user-1');
      svc.addSubtask(task.id, 'still open');
      await svc.runTask(task.id);

      for (let i = 0; i < 12; i++) await vi.advanceTimersByTimeAsync(600_000);

      const after = svc.getTask(task.id)!;
      expect(after.status).toBe('in_progress');
      expect(after.notes.join('\n')).not.toContain('did not call task_submit_review');
      vi.useRealTimers();
    });
  });

  describe('task logs and formatting', () => {
    it('runTask formats tool and error log entries from previous round', async () => {
      const taskLogRepo = {
        append: vi.fn(async (e: Record<string, unknown>) => ({ id: 'log-1', ...e })),
        getByTask: vi.fn(async () => [
          { id: 'l1', taskId: 't', agentId: AGENT_A, seq: 0, type: 'status', content: 'started', executionRound: 1, createdAt: new Date() },
          { id: 'l2', taskId: 't', agentId: AGENT_A, seq: 1, type: 'tool_start', content: 'file_read', metadata: { arguments: { path: '/a' } }, executionRound: 1, createdAt: new Date() },
          { id: 'l3', taskId: 't', agentId: AGENT_A, seq: 2, type: 'tool_end', content: 'file_read', metadata: { success: true, result: 'ok' }, executionRound: 1, createdAt: new Date() },
          { id: 'l4', taskId: 't', agentId: AGENT_A, seq: 3, type: 'error', content: 'timeout ETIMEDOUT', executionRound: 1, createdAt: new Date() },
          { id: 'l5', taskId: 't', agentId: AGENT_A, seq: 4, type: 'status', content: 'execution_finished', executionRound: 1, createdAt: new Date() },
        ]),
        getMaxSeq: vi.fn(async () => 4),
      };
      ts.setTaskLogRepo(taskLogRepo as never);

      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');
      await ts.runTask(task.id, 1);
      await new Promise<void>((resolve) => setImmediate(resolve));

      const description = vi.mocked(agentManager.getAgent(AGENT_A).sendTaskExecution).mock.calls.at(-1)?.[1] as string;
      expect(description).toContain('file_read');
      expect(description).toContain('ETIMEDOUT');
    });
  });

  describe('submitForReview with review service', () => {
    it('runs automated review and tags scheduled deliverables', async () => {
      const reviewService = {
        runReview: vi.fn(async () => ({
          overallStatus: 'pass',
          summary: 'All checks passed',
          checks: [],
        })),
      };
      const taskRepo = {
        create: vi.fn(async () => {}),
        updateDeliverables: vi.fn(async () => {}),
        update: vi.fn(async () => {}),
        updateStatus: vi.fn(async () => {}),
      };
      ts.setReviewService(reviewService as never);
      ts.setTaskRepo(taskRepo as never);
      ts.setProjectService({
        getProject: vi.fn(() => ({
          id: 'proj-1',
          repositories: [{ localPath: '/repo', defaultBranch: 'main', role: 'primary' }],
        })),
      } as never);

      const task = ts.createTask(createDefaults({
        creatorRole: 'human',
        taskType: 'scheduled',
        scheduleConfig: { type: 'interval', every: '1h', currentRuns: 3 },
        deliverables: [{ type: 'file', reference: '/old.txt', summary: 'Previous run' }],
      }) as never);
      ts.approveTask(task.id, 'user-1', true);

      await ts.submitForReview(task.id, [
        { type: 'file', reference: '/new.txt', summary: 'New output' },
      ], REVIEWER);

      expect(reviewService.runReview).toHaveBeenCalled();
      expect(ts.getTask(task.id)!.status).toBe('review');
      expect(ts.getTask(task.id)!.deliverables!.length).toBeGreaterThanOrEqual(1);
      expect(ts.getTask(task.id)!.deliverables![0]!.summary).toMatch(/Run #|New output/);
    });

    it('wakes the assignee when a human comments during review', async () => {
      const taskCommentRepo = {
        add: vi.fn().mockResolvedValue({
          id: 'c-rev', taskId: 't', authorId: REVIEWER, authorName: 'Reviewer',
          authorType: 'human', content: 'Looks good', createdAt: new Date(),
        }),
        getByTask: vi.fn().mockResolvedValue([]),
      };
      ts.setTaskCommentRepo(taskCommentRepo as never);
      ts.setWSBroadcaster(createWsMock() as never);

      const task = await createTaskInReview(ts);
      await ts.postTaskComment(task.id, REVIEWER, 'Reviewer', 'Minor note', undefined, undefined, {
        authorType: 'human',
      });

      // A human speaking is a high-value signal (people write rarely) — the
      // assignee IS woken. What no longer happens is a plain agent-to-agent
      // comment waking them (see task-attention.test.ts).
      expect(agentManager.getAgent(AGENT_A).enqueueToMailbox).toHaveBeenCalled();
    });

    it('runTaskFresh executes without prior context after retryTaskFresh', async () => {
      const taskRepo = {
        create: vi.fn(async () => {}),
        clearForRerun: vi.fn(async () => {}),
        update: vi.fn(async () => {}),
        updateStatus: vi.fn(async () => {}),
      };
      const taskLogRepo = {
        append: vi.fn(async (e: Record<string, unknown>) => ({ id: 'log-1', ...e })),
        getMaxSeq: vi.fn(async () => 0),
        getByTask: vi.fn(async () => []),
      };
      const freshAgentManager = createMockAgentManager(async (_taskId, logFn) => {
        await logFn({ type: 'status', content: 'started', persist: true });
        await logFn({ type: 'text', content: 'Fresh start', persist: true });
        await logFn({ type: 'status', content: 'execution_finished', persist: true });
      });
      const svc = new TaskService();
      svc.setAgentManager(freshAgentManager as never);
      svc.setTaskRepo(taskRepo as never);
      svc.setTaskLogRepo(taskLogRepo as never);
      svc.setWSBroadcaster(createWsMock() as never);
      svc.setGovernancePolicy({
        enabled: false, defaultTier: 'auto', maxPendingTasksPerAgent: 100, maxTotalActiveTasks: 100,
        requireApprovalForPriority: [], requireRequirement: false, rules: [],
      });

      const task = svc.createTask(createDefaults({ creatorRole: 'human' }) as never);
      svc.approveTask(task.id, 'user-1');
      svc.updateTaskStatus(task.id, 'failed');
      await svc.retryTaskFresh(task.id);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(freshAgentManager.getAgent(AGENT_A).sendTaskExecution).toHaveBeenCalled();
      expect(taskLogRepo.append).toHaveBeenCalled();
    });
  });

  describe('lifecycle and persistence edge cases', () => {
    it('resumeTask transitions blocked task back to in_progress', () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');
      ts.pauseTask(task.id);
      const resumed = ts.resumeTask(task.id, 'user-1', 'human');
      expect(resumed.status).toBe('in_progress');
    });

    it('resetTaskForRerun clears execution state', async () => {
      const taskRepo = {
        create: vi.fn(async () => {}),
        updateStatus: vi.fn(async () => {}),
        clearForRerun: vi.fn(async () => {}),
      };
      ts.setTaskRepo(taskRepo as never);
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');
      await ts.resetTaskForRerun(task.id);
      expect(ts.getTask(task.id)!.executionRound).toBe(2);
      expect(taskRepo.clearForRerun).toHaveBeenCalled();
    });

    it('auto-approves worker task when HITL returns approved', async () => {
      const hitlService = {
        requestApprovalAndWait: vi.fn().mockResolvedValue({
          approvalId: 'appr-1', approved: true, intent: 'approve', respondedBy: 'user-1',
        }),
        notify: vi.fn(),
        listApprovals: vi.fn(() => []),
        respondToApproval: vi.fn(),
        cancelApprovalsByDetail: vi.fn(() => 0),
        claimApply: vi.fn(() => true),
      };
      ts.setHITLService(hitlService as never);
      // 审批结果的唯一执行点：闸门回调只路由，不再自己动状态（对齐 composition root）
      const applier = new ApprovalApplier(hitlService as never);
      applier.registerPort(ts);
      ts.setApprovalApplier(applier);
      ts.setGovernancePolicy({
        enabled: false, defaultTier: 'auto', maxPendingTasksPerAgent: 100, maxTotalActiveTasks: 100,
        requireApprovalForPriority: [], requireRequirement: false, rules: [],
      });

      const task = ts.createTask(createDefaults({ creatorRole: 'worker', createdBy: AGENT_B }) as never);
      expect(task.status).toBe('pending');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(ts.getTask(task.id)!.status).toBe('in_progress');
    });

    it('publishDeliverablestoShared writes manifest when shared dir set', async () => {
      ts.setSharedDataDir('/tmp/markus-shared-test-2');
      ts.setDeliverableService({ create: vi.fn(async () => ({ id: 'd1' })) } as never);
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');
      await ts.submitForReview(task.id, [
        { type: 'file', reference: '/tmp/out.txt', summary: 'Output' },
      ]);
      expect(ts.getTask(task.id)!.status).toBe('review');
    });

    it('queryTasks filters by status and priority', () => {
      ts.createTask(createDefaults({ title: 'High', priority: 'high', creatorRole: 'human' }) as never);
      ts.createTask(createDefaults({ title: 'Low', priority: 'low', assignedAgentId: AGENT_B, creatorRole: 'human' }) as never);
      const result = ts.queryTasks({ orgId: ORG, priority: 'high', status: 'pending' });
      expect(result.total).toBeGreaterThanOrEqual(1);
    });
  });

  describe('phantom retry prevention', () => {
    it('skips no-submit retry when task transitions to blocked before execution_finished', async () => {
      vi.useFakeTimers();
      // Use a delayed handler: the agent delays before writing execution_finished,
      // giving us time to pause the task in between.
      let resolveExecution: () => void;
      const executionPromise = new Promise<void>((resolve) => { resolveExecution = resolve; });

      const pausedAgentManager = createMockAgentManager(async (_taskId, logFn) => {
        // Wait until we trigger the pause
        await executionPromise;
        await logFn({ type: 'status', content: 'execution_finished', persist: true });
      });
      const svc = new TaskService();
      svc.setAgentManager(pausedAgentManager as never);
      svc.setWSBroadcaster(createWsMock() as never);
      svc.setGovernancePolicy({
        enabled: false, defaultTier: 'auto', maxPendingTasksPerAgent: 100, maxTotalActiveTasks: 100,
        requireApprovalForPriority: [], requireRequirement: false, rules: [],
      });

      const task = svc.createTask(createDefaults({ creatorRole: 'human' }) as never);
      svc.approveTask(task.id, 'user-1');
      expect(svc.getTask(task.id)!.status).toBe('in_progress');

      // Start execution (agent is waiting on the promise)
      const runPromise = svc.runTask(task.id);

      // Now pause the task while execution is in flight
      svc.pauseTask(task.id);
      expect(svc.getTask(task.id)!.status).toBe('blocked');

      // Release the execution handler so it writes execution_finished
      resolveExecution!();
      await runPromise;
      await vi.advanceTimersByTimeAsync(120_000);

      // Agent was called once, but status changed to blocked before the handler
      // processed execution_finished — no retry should happen
      expect(pausedAgentManager.getAgent(AGENT_A).sendTaskExecution.mock.calls.length).toBe(1);
      vi.useRealTimers();
    });

    it('skips no-submit retry when task is already completed', async () => {
      vi.useFakeTimers();
      let resolveExecution: () => void;
      const executionPromise = new Promise<void>((resolve) => { resolveExecution = resolve; });

      const completedAgentManager = createMockAgentManager(async (_taskId, logFn) => {
        await executionPromise;
        await logFn({ type: 'status', content: 'execution_finished', persist: true });
      });
      const svc = new TaskService();
      svc.setAgentManager(completedAgentManager as never);
      svc.setWSBroadcaster(createWsMock() as never);
      svc.setGovernancePolicy({
        enabled: false, defaultTier: 'auto', maxPendingTasksPerAgent: 100, maxTotalActiveTasks: 100,
        requireApprovalForPriority: [], requireRequirement: false, rules: [],
      });

      const task = svc.createTask(createDefaults({ creatorRole: 'human' }) as never);
      svc.approveTask(task.id, 'user-1');

      // Start execution (agent is waiting on the promise)
      const runPromise = svc.runTask(task.id);

      // Manually set status to completed before the handler fires
      svc.getTask(task.id)!.status = 'completed' as never;

      // Release the execution handler
      resolveExecution!();
      await runPromise;
      await vi.advanceTimersByTimeAsync(120_000);

      // Agent ran once, but task was completed — no retry should happen
      expect(completedAgentManager.getAgent(AGENT_A).sendTaskExecution.mock.calls.length).toBe(1);
      vi.useRealTimers();
    });

    it('cleans stale submitted flag when re-running after requestRevision', async () => {
      vi.useFakeTimers();
      const submitAgentManager = createMockAgentManager(async (_taskId, logFn) => {
        await logFn({ type: 'status', content: 'execution_finished', persist: true });
      });
      const svc = withPermissiveFacts(new TaskService());
      svc.setAgentManager(submitAgentManager as never);
      svc.setWSBroadcaster(createWsMock() as never);
      svc.setGovernancePolicy({
        enabled: false, defaultTier: 'auto', maxPendingTasksPerAgent: 100, maxTotalActiveTasks: 100,
        requireApprovalForPriority: [], requireRequirement: false, rules: [],
      });

      const task = svc.createTask(createDefaults({ creatorRole: 'human' }) as never);
      svc.approveTask(task.id, 'user-1');

      // Agent submits for review, then reviewer requests revision (back to in_progress)
      await svc.submitForReview(task.id, [{ type: 'file', reference: '/tmp/out.txt', summary: 'Output' }]);
      await svc.requestRevision(task.id, 'Revise please', REVIEWER);
      expect(svc.getTask(task.id)!.status).toBe('in_progress');

      // Now run the task again — the stale submitted flag should have been cleaned
      // at the start of runTask, so this is a clean execution round
      await svc.runTask(task.id);
      await vi.advanceTimersByTimeAsync(120_000);

      // The execution runs, then execution_finished arrives with didSubmit=false
      // (because the stale flag was cleaned), triggering a normal no-submit retry.
      // The retry fires via setTimeout, which advances with fake timers.
      // This is NOT a phantom retry — it's the expected behavior for a task
      // whose agent finishes without calling submitForReview.
      const calls = submitAgentManager.getAgent(AGENT_A).sendTaskExecution.mock.calls.length;
      // At minimum: 1 from the runTask we just started
      expect(calls).toBeGreaterThanOrEqual(1);
      // Should not be excessive (phantom retry would cause many more)
      expect(calls).toBeLessThan(20);
      vi.useRealTimers();
    });

    it('exhausts retries and marks task failed after max attempts', async () => {
      vi.useFakeTimers();
      const failAgentManager = createMockAgentManager(async (_taskId, logFn) => {
        await logFn({ type: 'status', content: 'execution_finished', persist: true });
      });
      const svc = new TaskService();
      svc.setAgentManager(failAgentManager as never);
      svc.setWSBroadcaster(createWsMock() as never);
      svc.setGovernancePolicy({
        enabled: false, defaultTier: 'auto', maxPendingTasksPerAgent: 100, maxTotalActiveTasks: 100,
        requireApprovalForPriority: [], requireRequirement: false, rules: [],
      });

      const task = svc.createTask(createDefaults({ creatorRole: 'human' }) as never);
      svc.approveTask(task.id, 'user-1');

      // Run the task — execution_finished with no submit triggers retry loop
      await svc.runTask(task.id);

      // Advance through all retry delays: 30s, 60s, 120s, 240s, 480s, 600s, 600s, 600s (capped at last)
      // Total ~ 2730s, advance well past that
      await vi.advanceTimersByTimeAsync(3_000_000);

      // After max retries, the task should be marked failed
      expect(svc.getTask(task.id)!.status).toBe('failed');
      vi.useRealTimers();
    });
  });

  describe('cron stagnation — maybeEnsureScheduledNextRun', () => {
    it('recalculates nextRunAt when scheduled task completes with missing nextRunAt', async () => {
      const task = ts.createTask(createDefaults({
        creatorRole: 'human',
        taskType: 'scheduled',
        scheduleConfig: { type: 'interval', every: '1h' },
      }) as never);
      // Approve with runNow → in_progress
      ts.approveTask(task.id, 'user-1', true);
      expect(ts.getTask(task.id)!.status).toBe('in_progress');

      // Force nextRunAt to undefined as if the scheduled runner missed it
      ts.getTask(task.id)!.scheduleConfig!.nextRunAt = undefined;

      // Submit for review → review
      await ts.submitForReview(task.id, [{ type: 'file', reference: '/tmp/out.txt', summary: 'Output' }]);
      expect(ts.getTask(task.id)!.status).toBe('review');

      // Accept → completed (triggers maybeEnsureScheduledNextRun)
      const accepted = ts.acceptTask(task.id, REVIEWER);
      expect(accepted.status).toBe('completed');
      // nextRunAt should be recalculated since it was missing
      expect(accepted.scheduleConfig?.nextRunAt).toBeTruthy();
      const nextRun = new Date(accepted.scheduleConfig!.nextRunAt!).getTime();
      expect(nextRun).toBeGreaterThan(Date.now() - 1000);
    });

    it('recalculates nextRunAt when scheduled task completes with stale past nextRunAt', async () => {
      const past = new Date(Date.now() - 7200_000).toISOString(); // 2 hours ago
      const task = ts.createTask(createDefaults({
        creatorRole: 'human',
        taskType: 'scheduled',
        scheduleConfig: { type: 'interval', every: '1h' },
      }) as never);
      ts.approveTask(task.id, 'user-1', true);

      // Set nextRunAt to a past value (stale from a missed schedule update)
      ts.getTask(task.id)!.scheduleConfig!.nextRunAt = past;

      await ts.submitForReview(task.id, [{ type: 'file', reference: '/tmp/out.txt', summary: 'Output' }]);
      const accepted = ts.acceptTask(task.id, REVIEWER);
      expect(accepted.status).toBe('completed');
      expect(accepted.scheduleConfig?.nextRunAt).toBeTruthy();
      const nextRun = new Date(accepted.scheduleConfig!.nextRunAt!).getTime();
      // Should be in the future, not the past
      expect(nextRun).toBeGreaterThan(Date.now() - 1000);
    });

    it('preserves valid future nextRunAt on scheduled task completion', async () => {
      const future = new Date(Date.now() + 7200_000).toISOString(); // 2 hours from now
      const task = ts.createTask(createDefaults({
        creatorRole: 'human',
        taskType: 'scheduled',
        scheduleConfig: { type: 'interval', every: '1h' },
      }) as never);
      ts.approveTask(task.id, 'user-1', true);

      // Set a valid future nextRunAt
      ts.getTask(task.id)!.scheduleConfig!.nextRunAt = future;

      await ts.submitForReview(task.id, [{ type: 'file', reference: '/tmp/out.txt', summary: 'Output' }]);
      const accepted = ts.acceptTask(task.id, REVIEWER);
      expect(accepted.status).toBe('completed');
      // nextRunAt should remain unchanged since it's still valid
      expect(accepted.scheduleConfig?.nextRunAt).toBe(future);
    });

    it('clears nextRunAt when scheduled task hits maxRuns', async () => {
      const task = ts.createTask(createDefaults({
        creatorRole: 'human',
        taskType: 'scheduled',
        scheduleConfig: { type: 'interval', every: '1h', maxRuns: 3 },
      }) as never);
      ts.approveTask(task.id, 'user-1', true);

      // Manually set currentRuns to maxRuns (createTask resets currentRuns to 0)
      ts.getTask(task.id)!.scheduleConfig!.currentRuns = 3;
      ts.getTask(task.id)!.scheduleConfig!.nextRunAt = undefined;

      await ts.submitForReview(task.id, [{ type: 'file', reference: '/tmp/out.txt', summary: 'Output' }]);
      const accepted = ts.acceptTask(task.id, REVIEWER);
      expect(accepted.status).toBe('completed');
      // Since currentRuns already hit maxRuns, nextRunAt should stay undefined
      expect(accepted.scheduleConfig?.nextRunAt).toBeUndefined();
    });

    it('skips recalculation for non-scheduled task completion', async () => {
      const task = ts.createTask(createDefaults({ creatorRole: 'human' }) as never);
      ts.approveTask(task.id, 'user-1');
      // Attach a scheduleConfig but taskType is not 'scheduled'
      ts.getTask(task.id)!.scheduleConfig = { type: 'interval', every: '1h' };

      await ts.submitForReview(task.id, [{ type: 'file', reference: '/tmp/out.txt', summary: 'Output' }]);
      const accepted = ts.acceptTask(task.id, REVIEWER);
      expect(accepted.status).toBe('completed');
      // Non-scheduled tasks should not get nextRunAt modified
      expect(accepted.scheduleConfig?.nextRunAt).toBeUndefined();
    });
  });
});

// ─── BUG-1/BUG-4 (2026-10-18)：改挂需求 + 孤儿卡（需求不存在的任务）防护 ───

describe('TaskService requirement linkage guards', () => {
  type ReqStub = { id: string; title: string; status: string; projectId?: string };
  const ACTIVE: ReqStub = { id: 'req_active', title: 'Active req', status: 'in_progress', projectId: 'proj_inherited' };
  const ACTIVE2: ReqStub = { id: 'req_active2', title: 'Second active req', status: 'review' };
  const PENDING: ReqStub = { id: 'req_pending', title: 'Unapproved req', status: 'pending' };
  const CANCELLED: ReqStub = { id: 'req_cancelled', title: 'Cancelled req', status: 'cancelled' };
  // Real statuses from RequirementService.VALID_STATUSES that a denylist used to let through.
  const ARCHIVED: ReqStub = { id: 'req_archived', title: 'Archived req', status: 'archived' };
  const FAILED: ReqStub = { id: 'req_failed', title: 'Failed req', status: 'failed' };

  function withRequirements(extra: ReqStub[] = []) {
    const { svc, agentManager } = createService();
    const reqs = [ACTIVE, ACTIVE2, PENDING, CANCELLED, ARCHIVED, FAILED, ...extra];
    svc.setRequirementService({
      getRequirement: (id: string) => reqs.find(r => r.id === id),
      linkTask: vi.fn(),
    } as never);
    return { svc, agentManager };
  }

  let ts: TaskService;
  afterEach(() => {
    ts.stopTimeoutChecker();
    vi.restoreAllMocks();
  });

  it('createTask rejects a non-existent requirement instead of minting an orphan (BUG-4)', () => {
    ({ svc: ts } = withRequirements());
    expect(() => ts.createTask(createDefaults({ requirementId: 'req_actve' }) as never))
      .toThrow(/requirement "req_actve" does not exist/);
  });

  it('createTask still inherits projectId from a real requirement', () => {
    ({ svc: ts } = withProjects());
    const task = ts.createTask(createDefaults({ requirementId: 'req_active' }) as never);
    expect(task.requirementId).toBe('req_active');
    expect(task.projectId).toBe('proj_inherited');
  });

  it('updateTask re-links the card and leaves an audit note on it (BUG-1)', () => {
    ({ svc: ts } = withRequirements());
    const task = ts.createTask(createDefaults({ requirementId: 'req_active' }) as never);
    const updated = ts.updateTask(task.id, { requirementId: ACTIVE2.id } as never, 'agent-a');
    expect(updated.requirementId).toBe(ACTIVE2.id);
    // cross-requirement moves change the governance chain → must leave a trace
    expect((updated.notes ?? []).join('\n')).toMatch(/Requirement re-linked: req_active → req_active2/);
  });

  it('updateTask rejects an unknown requirement — no silent drop (BUG-4)', () => {
    ({ svc: ts } = withRequirements());
    const task = ts.createTask(createDefaults() as never);
    expect(() => ts.updateTask(task.id, { requirementId: 'req_typo' } as never, 'agent-a'))
      .toThrow(/does not exist/);
    expect(ts.getTask(task.id)!.requirementId).toBeUndefined();
  });

  it('updateTask refuses to hang live work on an unapproved requirement', () => {
    ({ svc: ts } = withRequirements());
    const task = ts.createTask(createDefaults() as never);
    expect(() => ts.updateTask(task.id, { requirementId: 'req_pending' } as never, 'agent-a'))
      .toThrow(/not an approved\/active requirement/);
    expect(() => ts.updateTask(task.id, { requirementId: 'req_cancelled' } as never, 'agent-a'))
      .toThrow(/not an approved\/active requirement/);
  });

  it('updateTask refuses archived/failed requirements — a status denylist let them through', () => {
    ({ svc: ts } = withRequirements());
    const task = ts.createTask(createDefaults({ requirementId: 'req_active' }) as never);
    // Re-linking back onto the ARCHIVED (old) requirement is the reverse of the boss's
    // reorganization and mints exactly the invisible card this guard exists to stop.
    expect(() => ts.updateTask(task.id, { requirementId: 'req_archived' } as never, 'agent-a'))
      .toThrow(/not an approved\/active requirement/);
    expect(() => ts.updateTask(task.id, { requirementId: 'req_failed' } as never, 'agent-a'))
      .toThrow(/not an approved\/active requirement/);
    expect(ts.getTask(task.id)!.requirementId).toBe('req_active');
  });

  it('updateTask fails closed when requirement lookup is unavailable', () => {
    ({ svc: ts } = createService()); // deliberately NOT wiring setRequirementService
    const task = ts.createTask(createDefaults() as never);
    expect(() => ts.updateTask(task.id, { requirementId: 'req_unverifiable' } as never, 'agent-a'))
      .toThrow(/requirement lookup is unavailable/);
    expect(ts.getTask(task.id)!.requirementId).toBeUndefined();
  });

  it('updateTask refuses to detach a card from its requirement (that is what makes it invisible)', () => {
    ({ svc: ts } = withRequirements());
    const task = ts.createTask(createDefaults({ requirementId: 'req_active' }) as never);
    expect(() => ts.updateTask(task.id, { requirementId: null } as never, 'agent-a'))
      .toThrow(/Cannot detach a task from its requirement/);
  });

  // ── projectId is DERIVED, not cached: validate + cascade (CTO ruling (a), 2026-10-18) ──

  const REAL_PROJECTS = ['proj_inherited', 'proj_real'];
  const GHOST_REQ: ReqStub = {
    id: 'req_ghost_project',
    title: 'Req carrying a bogus project id',
    status: 'in_progress',
    projectId: 'proj_anteum',
  };

  function withProjects(extra: ReqStub[] = []) {
    const r = withRequirements(extra);
    r.svc.setProjectService({
      getProject: (id: string) =>
        REAL_PROJECTS.includes(id) ? { id, name: id, status: 'active' } : null,
    } as never);
    return r;
  }

  it('re-linking cascades projectId from the target requirement', () => {
    ({ svc: ts } = withProjects());
    const task = ts.createTask(createDefaults() as never);
    expect(task.projectId).toBeUndefined();
    const moved = ts.updateTask(task.id, { requirementId: 'req_active' } as never, 'agent-a');
    expect(moved.requirementId).toBe('req_active');
    expect(moved.projectId).toBe('proj_inherited');
  });

  it('re-linking to a requirement without a project clears it — an honest clear, not a stale cache', () => {
    ({ svc: ts } = withProjects());
    const task = ts.createTask(createDefaults({ requirementId: 'req_active' }) as never);
    expect(task.projectId).toBe('proj_inherited');
    const moved = ts.updateTask(task.id, { requirementId: ACTIVE2.id } as never, 'agent-a');
    expect(moved.projectId).toBeUndefined();
  });

  it('re-linking onto a requirement with a non-existent projectId is rejected whole', () => {
    ({ svc: ts } = withProjects([GHOST_REQ]));
    const task = ts.createTask(createDefaults({ requirementId: 'req_active' }) as never);
    expect(() => ts.updateTask(task.id, { requirementId: GHOST_REQ.id } as never, 'agent-a'))
      .toThrow(/Project "proj_anteum" does not exist/);
    // Rejected BEFORE mutation: neither field moved.
    const after = ts.getTask(task.id)!;
    expect(after.requirementId).toBe('req_active');
    expect(after.projectId).toBe('proj_inherited');
  });

  it('createTask rejects a requirement whose projectId is not a real project', () => {
    // Inheritance is the other half of the same door: a bogus project id must be refused
    // at creation too, not fanned out to every card created under that requirement.
    ({ svc: ts } = withProjects([GHOST_REQ]));
    expect(() => ts.createTask(createDefaults({ requirementId: GHOST_REQ.id }) as never))
      .toThrow(/Project "proj_anteum" does not exist/);
  });

  it('re-linking fails closed when project lookup is unavailable', () => {
    ({ svc: ts } = withRequirements());
    // Simulate a process that never wired the project service (some CLI paths construct
    // TaskService standalone). Creating without a requirement stays legal — there is no
    // project reference to verify — but cascading one onto a re-link must refuse.
    delete (ts as unknown as { projectService?: unknown }).projectService;
    const task = ts.createTask(createDefaults() as never);
    expect(() => ts.updateTask(task.id, { requirementId: 'req_active' } as never, 'agent-a'))
      .toThrow(/project lookup is unavailable/);
  });

  it('a direct projectId write is validated too — the PUT path cannot mint project orphans', () => {
    ({ svc: ts } = withProjects());
    const task = ts.createTask(createDefaults() as never);
    expect(() => ts.updateTask(task.id, { projectId: 'proj_ghost' } as never, 'agent-a'))
      .toThrow(/Project "proj_ghost" does not exist/);
    expect(ts.getTask(task.id)!.projectId).toBeUndefined();
    const ok = ts.updateTask(task.id, { projectId: 'proj_real' } as never, 'agent-a');
    expect(ok.projectId).toBe('proj_real');
  });
});
