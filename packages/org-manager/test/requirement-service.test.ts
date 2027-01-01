import { describe, it, expect, beforeEach, vi } from 'vitest';
import { RequirementService } from '../src/requirement-service.js';

function createMockRepo() {
  return {
    create: vi.fn().mockResolvedValue(undefined),
    approve: vi.fn().mockResolvedValue(undefined),
    reject: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockResolvedValue(undefined),
    updateStatus: vi.fn().mockResolvedValue(undefined),
    clearRejectionMetadata: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    listByOrg: vi.fn().mockResolvedValue([]),
  };
}

function baseRequest(overrides: Record<string, unknown> = {}) {
  return {
    orgId: 'org-1',
    title: 'Build feature',
    description: 'Implement the feature',
    projectId: 'proj-1',
    source: 'user' as const,
    createdBy: 'user-1',
    // D2：判据必填（生产契约）。夹具按生产建模——没有判据的需求在创建点就被拒。
    completionCriteria: 'the feature is observable in the linked cards and the report is attached',
    ...overrides,
  };
}

describe('RequirementService', () => {
  let service: RequirementService;
  let repo: ReturnType<typeof createMockRepo>;
  let wsBroadcast: ReturnType<typeof vi.fn>;
  let statusTransitionRepo: { record: ReturnType<typeof vi.fn>; getByEntity: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    repo = createMockRepo();
    wsBroadcast = vi.fn();
    statusTransitionRepo = {
      record: vi.fn(),
      getByEntity: vi.fn(() => []),
    };
    service = new RequirementService();
    service.setRequirementRepo(repo);
    service.setStatusTransitionRepo(statusTransitionRepo);
    service.setWSBroadcaster({ broadcast: wsBroadcast } as never);
    service.setUserNameLookup((id) => (id === 'user-1' ? 'Alice' : null));
  });

  describe('createRequirement', () => {
    it('creates auto-approved user requirement', () => {
      const req = service.createRequirement(baseRequest());
      expect(req.status).toBe('in_progress');
      expect(req.approvedBy).toBe('user-1');
      expect(repo.create).toHaveBeenCalled();
      expect(wsBroadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'requirement:created' }));
    });

    it('creates pending agent requirement', () => {
      const req = service.createRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1' }));
      expect(req.status).toBe('pending');
      expect(req.approvedBy).toBeUndefined();
    });

    it('validates required fields', () => {
      expect(() => service.createRequirement(baseRequest({ title: '  ' }))).toThrow(/title is required/);
      expect(() => service.createRequirement(baseRequest({ description: '' }))).toThrow(/description is required/);
      expect(() => service.createRequirement(baseRequest({ projectId: undefined }))).toThrow(/projectId is required/);
      expect(() => service.createRequirement(baseRequest({ priority: 'invalid' as never }))).toThrow(/Invalid priority/);
    });
  });

  describe('proposeRequirement', () => {
    it('defaults to 10 pending proposals per agent (was a hard-coded 3)', () => {
      for (let i = 0; i < RequirementService.DEFAULT_MAX_PENDING_PROPOSALS_PER_AGENT; i++) {
        service.proposeRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1', title: `Req ${i}` }));
      }
      expect(() => service.proposeRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1', title: 'One more' })))
        .toThrow(/already has 10 pending requirement proposals/);
    });

    it('honours the configured cap from AgentManager (Settings → Execution)', () => {
      // 上限从 private static 3 改为可配：这是 Owner 2026-11-27 指出的缺陷 ——
      // 限制存在但看不见、改不了。配置值必须**压过**默认值，否则设置页是装饰。
      service.setAgentManager({ maxPendingRequirementProposals: 2 } as never);
      service.proposeRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1', title: 'A' }));
      service.proposeRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1', title: 'B' }));
      expect(() => service.proposeRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1', title: 'C' })))
        .toThrow(/already has 2 pending requirement proposals \(limit 2\)/);
    });

    it('names the setting in the rejection error, so the agent can route the human to it', () => {
      service.setAgentManager({ maxPendingRequirementProposals: 1 } as never);
      service.proposeRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1', title: 'A' }));
      expect(() => service.proposeRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1', title: 'B' })))
        .toThrow(/Settings → Execution/);
    });

    it('counts each agent independently', () => {
      service.setAgentManager({ maxPendingRequirementProposals: 1 } as never);
      service.proposeRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1', title: 'A' }));
      // 另一个 agent 不受影响 —— 上限按 agent 各自计数。
      expect(() => service.proposeRequirement(baseRequest({ source: 'agent', createdBy: 'agent-2', title: 'B' })))
        .not.toThrow();
    });
  });

  describe('approve and reject', () => {
    it('approves pending agent requirement', () => {
      const req = service.createRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1' }));
      const approved = service.approveRequirement(req.id, 'user-1');
      expect(approved.status).toBe('in_progress');
      expect(approved.approvedBy).toBe('user-1');
      expect(repo.approve).toHaveBeenCalledWith(req.id, 'user-1');
      expect(statusTransitionRepo.record).toHaveBeenCalledWith(expect.objectContaining({
        entityId: req.id,
        fromStatus: 'pending',
        toStatus: 'in_progress',
        // No canned English annotation: the transition + actor already say "approved".
        reason: null,
      }));
    });

    it('rejects pending agent requirement', () => {
      const req = service.createRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1' }));
      const rejected = service.rejectRequirement(req.id, 'user-1', 'Not needed');
      expect(rejected.status).toBe('rejected');
      expect(rejected.rejectedReason).toBe('Not needed');
      expect(repo.reject).toHaveBeenCalledWith(req.id, 'Not needed', 'user-1');
    });

    it('throws when approving non-pending requirement', () => {
      const req = service.createRequirement(baseRequest());
      expect(() => service.approveRequirement(req.id, 'user-1')).toThrow(/cannot be approved/);
    });
  });

  describe('resubmitRequirement', () => {
    it('resubmits rejected requirement to pending', () => {
      const req = service.createRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1' }));
      service.rejectRequirement(req.id, 'user-1', 'Too vague');
      const resubmitted = service.resubmitRequirement(req.id, { title: 'Better title' });
      expect(resubmitted.status).toBe('pending');
      expect(resubmitted.title).toBe('Better title');
      expect(resubmitted.rejectedReason).toBeUndefined();
      expect(repo.updateStatus).toHaveBeenCalledWith(req.id, 'pending');
      expect(statusTransitionRepo.record).toHaveBeenCalledWith(expect.objectContaining({
        fromStatus: 'rejected',
        toStatus: 'pending',
        reason: null,
      }));
    });

    it('throws when resubmitting non-rejected requirement', () => {
      const req = service.createRequirement(baseRequest());
      expect(() => service.resubmitRequirement(req.id)).toThrow(/only rejected requirements/);
    });
  });

  describe('updateRequirementStatus', () => {
    it('transitions status and records history', () => {
      const req = service.createRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1' }));
      const updated = service.updateRequirementStatus(req.id, 'blocked', 'user-1', 'human');
      expect(updated.status).toBe('blocked');
      expect(statusTransitionRepo.record).toHaveBeenCalled();
    });

    it('rejects invalid status', () => {
      const req = service.createRequirement(baseRequest());
      expect(() => service.updateRequirementStatus(req.id, 'invalid' as never)).toThrow(/Invalid requirement status/);
    });

    it('is no-op when status unchanged', () => {
      const req = service.createRequirement(baseRequest());
      const result = service.updateRequirementStatus(req.id, 'in_progress');
      expect(result.status).toBe('in_progress');
    });
  });

  describe('CRUD helpers', () => {
    it('updates, links tasks, lists, and deletes', () => {
      const req = service.createRequirement(baseRequest());
      // A projectId write is a REFERENCE and is validated on write (2026-10-18); production
      // always wires the project lookup, so the fixture must model that too.
      service.setProjectService({ getProject: (id: string) => ({ id }) } as never);
      service.updateRequirement(req.id, { priority: 'high', title: 'renamed', projectId: 'proj-2' });
      expect(service.getRequirement(req.id)?.priority).toBe('high');
      expect(service.getRequirement(req.id)?.title).toBe('renamed');
      expect(service.getRequirement(req.id)?.projectId).toBe('proj-2');

      // Clearing the project is supported (empty → undefined), and persisting
      // projectId is delegated to the repo (single writer).
      service.updateRequirement(req.id, { projectId: null });
      expect(service.getRequirement(req.id)?.projectId).toBeUndefined();
      expect(repo.update).toHaveBeenCalledWith(req.id, expect.objectContaining({ projectId: null }));

      service.linkTask(req.id, 'task-1');
      expect(service.getRequirement(req.id)?.taskIds).toContain('task-1');
      service.unlinkTask(req.id, 'task-1');
      expect(service.getRequirement(req.id)?.taskIds).not.toContain('task-1');

      expect(service.isApproved(req.id)).toBe(true);
      expect(service.listRequirements({ orgId: 'org-1' })).toHaveLength(1);

      // 需求**没有**硬删除：唯一的下线动作是 cancel（status='cancelled'，任务链不断）。
      const cancelled = service.cancelRequirement(req.id, 'user-1', 'human');
      expect(cancelled.status).toBe('cancelled');
      expect(service.getRequirement(req.id)?.status).toBe('cancelled');
    });
  });

  describe('checkCompletion', () => {
    it('returns true when all tasks are terminal', () => {
      const agentManager = {
        hasAgent: vi.fn(() => true),
        getAgent: vi.fn(() => ({ enqueueToMailbox: vi.fn() })),
      };
      service.setAgentManager(agentManager as never);

      const req = service.createRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1' }));
      service.linkTask(req.id, 'task-1');
      service.linkTask(req.id, 'task-2');

      const statuses = new Map([['task-1', 'completed'], ['task-2', 'cancelled']]);
      expect(service.checkCompletion(req.id, statuses)).toBe(true);
    });
  });

  describe('loadFromStorage', () => {
    it('loads requirements from repo', async () => {
      repo.listByOrg.mockResolvedValue([{
        id: 'req-db',
        orgId: 'org-1',
        projectId: 'proj-1',
        title: 'Loaded',
        description: 'From DB',
        status: 'in_progress',
        priority: 'medium',
        source: 'user',
        createdBy: 'user-1',
        tags: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      }]);
      await service.loadFromStorage('org-1');
      expect(service.getRequirement('req-db')?.title).toBe('Loaded');
    });
  });

  describe('rebuildTaskLinks', () => {
    it('rebuilds task linkage from loaded tasks', () => {
      const req = service.createRequirement(baseRequest());
      service.rebuildTaskLinks([
        { id: 'task-a', requirementId: req.id },
        { id: 'task-b', requirementId: req.id },
        { id: 'task-c', requirementId: 'other' },
      ]);
      expect(service.getRequirement(req.id)?.taskIds).toEqual(['task-a', 'task-b']);
    });
  });

  describe('listRequirements filters', () => {
    it('filters by org, project, status, source, and creator', () => {
      service.createRequirement(baseRequest({ projectId: 'proj-1', source: 'user', createdBy: 'user-1' }));
      service.createRequirement(baseRequest({
        title: 'Agent req',
        source: 'agent',
        createdBy: 'agent-1',
        projectId: 'proj-2',
      }));

      expect(service.listRequirements({ orgId: 'org-1' })).toHaveLength(2);
      expect(service.listRequirements({ source: 'agent' })).toHaveLength(1);
      expect(service.listRequirements({ createdBy: 'agent-1' })).toHaveLength(1);
      expect(service.listRequirements({ projectId: 'proj-2' })).toHaveLength(1);
    });
  });

  describe('agent notifications', () => {
    it('notifies proposing agent on approval and rejection', () => {
      const enqueue = vi.fn();
      const agentManager = {
        hasAgent: vi.fn(() => true),
        getAgent: vi.fn(() => ({ enqueueToMailbox: enqueue })),
      };
      const hitlService = {
        listApprovals: vi.fn(() => []),
        respondToApproval: vi.fn(),
        notify: vi.fn(),
        requestApprovalAndWait: vi.fn().mockResolvedValue({ approved: true, respondedBy: 'user-1' }),
      };
      service.setAgentManager(agentManager as never);
      service.setHITLService(hitlService as never);

      const req = service.createRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1' }));
      service.approveRequirement(req.id, 'user-1');
      expect(enqueue).toHaveBeenCalledWith(
        'requirement_update',
        expect.objectContaining({ requirementId: req.id }),
        expect.any(Object),
      );
      expect(hitlService.notify).toHaveBeenCalled();

      enqueue.mockClear();
      const rejected = service.createRequirement(baseRequest({
        source: 'agent',
        createdBy: 'agent-1',
        title: 'Second proposal',
      }));
      service.rejectRequirement(rejected.id, 'user-1', 'Too vague');
      expect(enqueue).toHaveBeenCalled();
    });

    it('通知带需求实体身份——不需要 agent 回合（Owner 2026-11-19 实测报错的根因）', () => {
      // 事故：人审批/驳回需求时 agent 没有回合，`turnWorkUnitRef?.() ?? null`
      // 落 NULL → 守卫把合法操作拒掉（前端报错）。身份是**需求实体**，不是回合。
      const enqueue = vi.fn();
      service.setAgentManager({
        hasAgent: vi.fn(() => true),
        getAgent: vi.fn(() => ({ enqueueToMailbox: enqueue, turnWorkUnitRef: () => null })),
      } as never);
      service.setHITLService({
        listApprovals: vi.fn(() => []),
        respondToApproval: vi.fn(),
        notify: vi.fn(),
        requestApprovalAndWait: vi.fn().mockResolvedValue({ approved: true, respondedBy: 'user-1' }),
      } as never);

      const req = service.createRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1' }));
      service.approveRequirement(req.id, 'user-1');
      expect(enqueue).toHaveBeenCalledWith(
        'requirement_update',
        expect.objectContaining({ requirementId: req.id }),
        expect.objectContaining({ workUnitRef: `requirement:${req.id}` }),
      );

      enqueue.mockClear();
      const rejected = service.createRequirement(baseRequest({
        source: 'agent', createdBy: 'agent-1', title: 'Another proposal',
      }));
      service.rejectRequirement(rejected.id, 'user-1', 'Too vague');
      expect(enqueue).toHaveBeenCalledWith(
        'requirement_update',
        expect.objectContaining({ requirementId: rejected.id }),
        expect.objectContaining({ workUnitRef: `requirement:${rejected.id}` }),
      );
    });

    it('不发自我通知：actor 就是创建者 agent 时不投递（2026-11-14 事故）', () => {
      // 事故：agent 把自己需求的状态改了，平台又把这件事当成一条 requirement_update
      // 事件投回给同一个 agent → 它再起来处理一个自己造成的事件。
      // 平台本来就有这条不变量（state-machines.md §2 第 10 条：task 创建 no
      // self-notification），只是 requirement 状态变更没有执行点。
      const enqueue = vi.fn();
      service.setAgentManager({
        hasAgent: vi.fn(() => true),
        getAgent: vi.fn(() => ({ enqueueToMailbox: enqueue })),
      } as never);

      const req = service.createRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1' }));

      // ① 别人（人类）改的 → 必须通知创建者
      service.updateRequirementStatus(req.id, 'blocked', 'user-1', 'human', 'hold');
      expect(enqueue).toHaveBeenCalledTimes(1);

      enqueue.mockClear();
      // ② 创建者自己改的 → 不得自我唤醒
      service.updateRequirementStatus(req.id, 'in_progress', 'agent-1', 'agent');
      expect(enqueue).not.toHaveBeenCalled();

      // ③ 再换别人改 → 恢复通知（抑制只针对 actor 自己）
      service.updateRequirementStatus(req.id, 'blocked', 'agent-2', 'agent', 'hold');
      expect(enqueue).toHaveBeenCalledTimes(1);
    });

    it('notifies agent when all tasks complete', () => {
      const enqueue = vi.fn();
      service.setAgentManager({
        hasAgent: vi.fn(() => true),
        getAgent: vi.fn(() => ({ enqueueToMailbox: enqueue })),
      } as never);

      const req = service.createRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1' }));
      service.linkTask(req.id, 'task-1');
      const statuses = new Map([['task-1', 'completed']]);
      expect(service.checkCompletion(req.id, statuses)).toBe(true);
      expect(enqueue).toHaveBeenCalledWith(
        'requirement_update',
        expect.objectContaining({ summary: expect.stringContaining('review needed') }),
        expect.any(Object),
      );
    });
  });

  describe('updateRequirementStatus side effects', () => {
    it('notifies creator agent on status change', () => {
      const enqueue = vi.fn();
      service.setAgentManager({
        getAgent: vi.fn(() => ({ enqueueToMailbox: enqueue })),
      } as never);

      const req = service.createRequirement(baseRequest({ source: 'agent', createdBy: 'agent-1' }));
      service.updateRequirementStatus(req.id, 'blocked', 'user-1', 'human');
      expect(enqueue).toHaveBeenCalled();
    });
  });
});


describe('RequirementService project reference guard (2026-10-18)', () => {
  const build = () => {
    const svc = new RequirementService();
    const req = svc.createRequirement({
      title: 'R', description: 'D', priority: 'high', projectId: 'proj_real',
      createdBy: 'agt_a', creatorRole: 'worker',
      completionCriteria: 'the project link is verifiable on the requirement',
    } as never);
    return { svc, req };
  };

  it('accepts a project that exists', () => {
    const { svc, req } = build();
    svc.setProjectService({ getProject: (id: string) => (id === 'proj_real' ? { id } : null) } as never);
    svc.updateRequirement(req.id, { projectId: 'proj_real' });
    expect(svc.getRequirement(req.id)?.projectId).toBe('proj_real');
  });

  it('rejects a project that does not exist, and changes nothing', () => {
    const { svc, req } = build();
    svc.setProjectService({ getProject: () => null } as never);
    expect(() => svc.updateRequirement(req.id, { projectId: 'proj_anteum' })).toThrow(/does not exist/);
    expect(svc.getRequirement(req.id)?.projectId).toBe('proj_real');
  });

  it('fails closed when the project lookup is not wired', () => {
    const { svc, req } = build();
    expect(() => svc.updateRequirement(req.id, { projectId: 'proj_real' })).toThrow(/lookup is unavailable/);
    expect(svc.getRequirement(req.id)?.projectId).toBe('proj_real');
  });

  it('allows an explicit clear (null) without a lookup', () => {
    const { svc, req } = build();
    svc.updateRequirement(req.id, { projectId: null });
    expect(svc.getRequirement(req.id)?.projectId).toBeUndefined();
  });
});

// ── 取消留痕（事故 req_971408ba33399b0d9fa5c256：人类点取消被记成 system）───────────
describe('RequirementService cancel attribution', () => {
  const build = () => {
    const transitionRecord = vi.fn();
    const auditRecord = vi.fn();
    const svc = new RequirementService();
    svc.setStatusTransitionRepo({ record: transitionRecord, getByEntity: vi.fn(() => []) } as never);
    svc.setUserNameLookup((id) => (id === 'user-1' ? 'Alice' : null));
    svc.setAuditService({ record: auditRecord } as never);
    const req = svc.createRequirement({
      orgId: 'org-1', title: 'R', description: 'D', priority: 'high', projectId: 'proj-1',
      source: 'user', createdBy: 'user-1', completionCriteria: 'observable in the linked cards',
    } as never);
    return { svc, req, transitionRecord, auditRecord };
  };

  it('human cancel records actor + reason on the transition AND writes requirement_cancelled audit', () => {
    const { svc, req, transitionRecord, auditRecord } = build();
    svc.cancelRequirement(req.id, 'user-1', 'human', '误点，撤回');

    expect(transitionRecord).toHaveBeenCalledTimes(1);
    expect(transitionRecord).toHaveBeenCalledWith(expect.objectContaining({
      entityType: 'requirement',
      entityId: req.id,
      fromStatus: 'in_progress',
      toStatus: 'cancelled',
      changedById: 'user-1',
      changedByType: 'human',
      changedByName: 'Alice',
      reason: '误点，撤回',
    }));
    expect(auditRecord).toHaveBeenCalledTimes(1);
    expect(auditRecord).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'org-1',
      type: 'requirement_cancelled',
      action: 'cancel_requirement',
      userId: 'user-1',
      success: true,
      metadata: expect.objectContaining({
        requirementId: req.id,
        projectId: 'proj-1',
        fromStatus: 'in_progress',
        actorId: 'user-1',
        actorType: 'human',
        reason: '误点，撤回',
      }),
    }));
  });

  it('omitting the actor type throws — never silently recorded as system, state untouched', () => {
    const { svc, req, transitionRecord, auditRecord } = build();
    const cancelWithoutType = svc.cancelRequirement as unknown as (id: string, by?: string) => unknown;
    expect(() => cancelWithoutType.call(svc, req.id, 'user-1')).toThrow(/actor type/);
    expect(svc.getRequirement(req.id)?.status).toBe('in_progress');
    expect(transitionRecord).not.toHaveBeenCalled();
    expect(auditRecord).not.toHaveBeenCalled();
  });

  it('a human or agent cancel without an actor id throws', () => {
    const { svc, req, transitionRecord, auditRecord } = build();
    expect(() => svc.cancelRequirement(req.id, undefined, 'human', 'x')).toThrow(/must name the actor/);
    expect(() => svc.cancelRequirement(req.id, '', 'agent', 'x')).toThrow(/must name the actor/);
    expect(svc.getRequirement(req.id)?.status).toBe('in_progress');
    expect(transitionRecord).not.toHaveBeenCalled();
    expect(auditRecord).not.toHaveBeenCalled();
  });

  it('an explicit system cancel may carry no actor and is recorded as system', () => {
    const { svc, req, transitionRecord, auditRecord } = build();
    svc.cancelRequirement(req.id, undefined, 'system');
    expect(transitionRecord).toHaveBeenCalledWith(expect.objectContaining({
      changedById: null, changedByType: 'system', reason: null,
    }));
    expect(auditRecord).toHaveBeenCalledWith(expect.objectContaining({
      userId: undefined,
      agentId: undefined,
      metadata: expect.objectContaining({ actorId: null, actorType: 'system', reason: null }),
    }));
  });

  it('agent cancel is attributed to the agent id (agentId field, not userId)', () => {
    const { svc, req, transitionRecord, auditRecord } = build();
    svc.cancelRequirement(req.id, 'agt_worker_1', 'agent', 'duplicate requirement');
    expect(transitionRecord).toHaveBeenCalledWith(expect.objectContaining({
      changedById: 'agt_worker_1', changedByType: 'agent', reason: 'duplicate requirement',
    }));
    expect(auditRecord).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'agt_worker_1',
      userId: undefined,
      metadata: expect.objectContaining({ actorId: 'agt_worker_1', actorType: 'agent' }),
    }));
  });

  it('updateRequirementStatus(..., cancelled) funnels through cancelRequirement — one writer, audit written', () => {
    const { svc, req, transitionRecord, auditRecord } = build();
    svc.updateRequirementStatus(req.id, 'cancelled', 'user-1', 'human');
    expect(svc.getRequirement(req.id)?.status).toBe('cancelled');
    expect(transitionRecord).toHaveBeenCalledTimes(1);
    expect(transitionRecord).toHaveBeenCalledWith(expect.objectContaining({
      fromStatus: 'in_progress', toStatus: 'cancelled', changedById: 'user-1', changedByType: 'human',
    }));
    expect(auditRecord).toHaveBeenCalledWith(expect.objectContaining({
      type: 'requirement_cancelled', userId: 'user-1',
    }));
  });

  it('updateRequirementStatus still enforces the matrix before delegating (completed → cancelled is illegal)', () => {
    const { svc, req, transitionRecord, auditRecord } = build();
    svc.updateRequirementStatus(req.id, 'completed', 'user-1', 'human');
    expect(() => svc.updateRequirementStatus(req.id, 'cancelled', 'user-1', 'human'))
      .toThrow(/Illegal requirement state transition/);
    expect(transitionRecord).toHaveBeenCalledTimes(1); // only the in_progress → completed row
    expect(auditRecord).not.toHaveBeenCalled();
  });

  // ── 评审 round 1 打回 #1：/status cancelled 曾绕过 FSM 守卫（completed → cancelled 200）──
  it('updateRequirementStatus(..., cancelled, reason) passes the reason through to transition + audit', () => {
    const { svc, req, transitionRecord, auditRecord } = build();
    svc.updateRequirementStatus(req.id, 'cancelled', 'user-1', 'human', null, '误点，撤回');
    expect(transitionRecord).toHaveBeenCalledWith(expect.objectContaining({
      toStatus: 'cancelled', changedById: 'user-1', changedByType: 'human', reason: '误点，撤回',
    }));
    expect(auditRecord).toHaveBeenCalledWith(expect.objectContaining({
      type: 'requirement_cancelled',
      metadata: expect.objectContaining({ reason: '误点，撤回' }),
    }));
  });

  it('cancelRequirement enforces the FSM matrix itself: completed → cancelled is refused, state untouched', () => {
    const { svc, req, transitionRecord, auditRecord } = build();
    svc.updateRequirementStatus(req.id, 'completed', 'user-1', 'human');
    transitionRecord.mockClear();
    auditRecord.mockClear();

    expect(() => svc.cancelRequirement(req.id, 'user-1', 'human', 'too late'))
      .toThrow(/Illegal requirement state transition completed -> cancelled/);
    expect(svc.getRequirement(req.id)?.status).toBe('completed');
    expect(transitionRecord).not.toHaveBeenCalled();
    expect(auditRecord).not.toHaveBeenCalled();
  });

  it('cancelling an already-cancelled requirement is a no-op (no second transition or audit)', () => {
    const { svc, req, transitionRecord, auditRecord } = build();
    svc.cancelRequirement(req.id, 'user-1', 'human', 'x');
    expect(() => svc.cancelRequirement(req.id, 'user-1', 'human', 'y')).not.toThrow();
    expect(svc.getRequirement(req.id)?.status).toBe('cancelled');
    expect(transitionRecord).toHaveBeenCalledTimes(1);
    expect(auditRecord).toHaveBeenCalledTimes(1);
  });

  // ── 评审 round 1 打回 #2：委派到 cancelRequirement 后丢了 creator agent 通知 ──
  it('creator agent is notified on cancel by someone else — and never on its own cancel', () => {
    const enqueue = vi.fn();
    const svc = new RequirementService();
    svc.setStatusTransitionRepo({ record: vi.fn(), getByEntity: vi.fn(() => []) } as never);
    svc.setAgentManager({
      hasAgent: vi.fn(() => true),
      getAgent: vi.fn(() => ({ enqueueToMailbox: enqueue, turnWorkUnitRef: () => null })),
    } as never);

    const req = svc.createRequirement({
      orgId: 'org-1', title: 'R', description: 'D', priority: 'high', projectId: 'proj-1',
      source: 'agent', createdBy: 'agent-1', completionCriteria: 'observable in the linked cards',
    } as never);
    svc.approveRequirement(req.id, 'user-1');
    enqueue.mockClear();

    // 别人（人类）取消 → creator 必须收到一条 requirement_update
    svc.cancelRequirement(req.id, 'user-1', 'human', '误点，撤回');
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      'requirement_update',
      expect.objectContaining({
        summary: expect.stringContaining('in_progress → cancelled'),
        requirementId: req.id,
      }),
      expect.objectContaining({ workUnitRef: `requirement:${req.id}` }),
    );

    enqueue.mockClear();
    // 创建者 agent 自己取消自己的需求 → 不得自我唤醒
    const own = svc.createRequirement({
      orgId: 'org-1', title: 'R2', description: 'D', priority: 'high', projectId: 'proj-1',
      source: 'agent', createdBy: 'agent-1', completionCriteria: 'observable in the linked cards',
    } as never);
    svc.cancelRequirement(own.id, 'agent-1', 'agent');
    expect(enqueue).not.toHaveBeenCalled();
  });
});
