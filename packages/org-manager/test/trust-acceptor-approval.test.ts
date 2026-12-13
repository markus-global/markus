import { describe, it, expect } from 'vitest';
import { TaskService } from '../src/task-service.js';
import { RequirementService } from '../src/requirement-service.js';
import { TrustService, nextTrustLevel, type TrustLevelStore } from '../src/trust-service.js';

/**
 * T6 · 信任层级下放审批（D5）+ 需求受理人（D2）的契约冻结。
 *
 * 这里只钉两件事的可观察行为：
 *  1. 交付结果 → 信任层级 → 建卡 `initialStatus` 的整条链（含「降档需要负面证据」的守卫）；
 *  2. 需求的「完成」必须由受理人裁决：criteria 必填、acceptor ≠ creator、creator 只能
 *     propose_completion（in_progress → review）。
 *
 * 期望值全部写成**字面量清单**，不由实现或共享 helper 反算 —— 否则测试永远为绿。
 */

function storeStub(levels: Record<string, 'probation' | 'standard' | 'trusted' | 'senior'>): TrustLevelStore & { saved: Array<[string, string]> } {
  const saved: Array<[string, string]> = [];
  return {
    saved,
    load: (agentId: string) => levels[agentId],
    save: (agentId: string, level: string) => { saved.push([agentId, level]); },
  };
}

describe('nextTrustLevel：升档自由，降档要有负面证据', () => {
  const cases: Array<{
    name: string;
    current: 'probation' | 'standard' | 'trusted' | 'senior';
    computed: 'probation' | 'standard' | 'trusted' | 'senior';
    counters: { score: number; totalDeliveries: number };
    expected: string;
  }> = [
    { name: '证据足够支撑更高档 ⇒ 升档', current: 'probation', computed: 'standard', counters: { score: 80, totalDeliveries: 3 }, expected: 'standard' },
    { name: 'trusted + 3 次通过：量还不够 trusted 的门槛，但没有负面证据 ⇒ 保持', current: 'trusted', computed: 'standard', counters: { score: 80, totalDeliveries: 3 }, expected: 'trusted' },
    { name: 'trusted + 3 次被拒（score=0）⇒ 降档到 probation', current: 'trusted', computed: 'probation', counters: { score: 0, totalDeliveries: 3 }, expected: 'probation' },
    { name: 'trusted + 1 次被拒：只有一次，不能据此撤销跨多次交付建立的信任', current: 'trusted', computed: 'probation', counters: { score: 0, totalDeliveries: 1 }, expected: 'trusted' },
    { name: 'standard + 10 次全通过 ⇒ trusted', current: 'standard', computed: 'trusted', counters: { score: 100, totalDeliveries: 10 }, expected: 'trusted' },
    { name: '相同档位 ⇒ 原样返回', current: 'standard', computed: 'standard', counters: { score: 60, totalDeliveries: 4 }, expected: 'standard' },
  ];

  for (const c of cases) {
    it(c.name, () => {
      expect(nextTrustLevel(c.current, c.computed, c.counters)).toBe(c.expected);
    });
  }
});

describe('TrustService：层级来自持久列（SSOT），交付结果是唯一写者', () => {
  it('未记录的 agent ⇒ probation（从未交付过）', () => {
    const store = storeStub({});
    const ts = new TrustService();
    ts.setStore(store);
    expect(ts.getOrCreate('agt_new').level).toBe('probation');
    expect(store.saved).toEqual([]);
  });

  it('已记录的层级在重启后被读回（不因内存为空而清零）', () => {
    const store = storeStub({ agt_a: 'trusted' });
    const ts = new TrustService();
    ts.setStore(store);
    expect(ts.getOrCreate('agt_a').level).toBe('trusted');
    expect(ts.hydrate('agt_a').level).toBe('trusted');
  });

  it('连续 3 次验收通过 ⇒ standard，并经 store 落库（唯一写者路径）', () => {
    const store = storeStub({});
    const ts = new TrustService();
    ts.setStore(store);
    ts.recordDeliveryAccepted('agt_a');
    ts.recordDeliveryAccepted('agt_a');
    const after = ts.recordDeliveryAccepted('agt_a');
    expect(after.totalDeliveries).toBe(3);
    expect(after.acceptedDeliveries).toBe(3);
    expect(after.level).toBe('standard');
    // 只有「层级真的变了」那一次才写库：第一次 probation→probation 不写。
    expect(store.saved).toEqual([['agt_a', 'standard']]);
  });

  it('打回不计入交付数，但清零连续通过（打回 + 通过 = 一次交付）', () => {
    const store = storeStub({});
    const ts = new TrustService();
    ts.setStore(store);
    ts.recordRevisionRequested('agt_a');
    const t = ts.getOrCreate('agt_a');
    expect(t.totalDeliveries).toBe(0);
    expect(t.revisionRequests).toBe(1);
    expect(t.consecutiveAcceptances).toBe(0);
  });

  it('adjustApprovalTier：probation 恒 human，trusted/senior 各降一档，auto 永不升', () => {
    const rows: Array<[string, 'auto' | 'manager' | 'human', 'auto' | 'manager' | 'human']> = [
      ['probation', 'human', 'human'],
      ['probation', 'manager', 'human'],
      ['probation', 'auto', 'auto'],
      ['standard', 'human', 'human'],
      ['standard', 'manager', 'manager'],
      ['trusted', 'human', 'manager'],
      ['trusted', 'manager', 'auto'],
      ['trusted', 'auto', 'auto'],
      ['senior', 'human', 'manager'],
      ['senior', 'manager', 'auto'],
    ];
    for (const [level, policyTier, expected] of rows) {
      const ts = new TrustService();
      ts.setStore(storeStub({ agt_x: level as 'probation' }));
      expect(ts.adjustApprovalTier(policyTier, 'agt_x'), `${level} × ${policyTier}`).toBe(expected);
    }
  });
});

describe('TaskService × 信任层级：建卡落点由 approvalTier 决定（D5）', () => {
  const policy = {
    enabled: true,
    requireRequirement: false,
    requireApprovalForPriority: [] as string[],
    rules: [] as unknown[],
    defaultTier: 'human' as const,
    maxPendingTasksPerAgent: 0,
  };

  function makeTaskService(level: 'probation' | 'standard' | 'trusted' | 'senior'): TaskService {
    const ts = new TaskService();
    const trust = new TrustService();
    trust.setStore(storeStub({ agt_worker: level }));
    ts.setTrustService(trust);
    ts.setGovernancePolicy(policy as never);
    return ts;
  }

  const cases: Array<{
    name: string;
    level: 'probation' | 'standard' | 'trusted' | 'senior';
    expectedStatus: string;
    expectedTier: string;
  }> = [
    { name: 'probation ⇒ human 档 ⇒ pending（等人批）', level: 'probation', expectedStatus: 'pending', expectedTier: 'human' },
    { name: 'standard ⇒ 政策档位不变（human）⇒ pending', level: 'standard', expectedStatus: 'pending', expectedTier: 'human' },
    { name: 'trusted ⇒ manager 档 ⇒ 直接 in_progress，且档位随卡记录', level: 'trusted', expectedStatus: 'in_progress', expectedTier: 'manager' },
    { name: 'senior ⇒ manager 档 ⇒ 直接 in_progress', level: 'senior', expectedStatus: 'in_progress', expectedTier: 'manager' },
  ];

  for (const c of cases) {
    it(c.name, () => {
      const ts = makeTaskService(c.level);
      const task = ts.createTask({
        orgId: 'default',
        title: 'T6 fixture card',
        description: 'd',
        assignedAgentId: 'agt_worker',
        reviewerId: 'agt_reviewer',
        creatorRole: 'worker',
        createdBy: 'agt_worker',
      } as never);
      expect(task.status).toBe(c.expectedStatus);
      expect(task.approvalTier).toBe(c.expectedTier);
    });
  }

  it('人建卡不经过信任层级：永远 pending（人类显式启动）', () => {
    const ts = makeTaskService('trusted');
    const task = ts.createTask({
      orgId: 'default',
      title: 'human card',
      description: 'd',
      assignedAgentId: 'agt_worker',
      reviewerId: 'user_owner',
      creatorRole: 'human',
      createdBy: 'user_owner',
    } as never);
    expect(task.status).toBe('pending');
    expect(task.approvalTier).toBe('auto');
  });
});

describe('RequirementService × acceptor（D2）：完成是受理人的裁决', () => {
  function makeRequirementService(): RequirementService {
    const rs = new RequirementService();
    const agentManager = {
      listAgents: () => [
        { id: 'agt_worker', agentRole: 'worker' },
        { id: 'agt_mgr', agentRole: 'manager' },
      ],
      hasAgent: () => true,
      getAgent: () => undefined,
    };
    rs.setAgentManager(agentManager as never);
    return rs;
  }

  const base = {
    orgId: 'default',
    title: 'r',
    description: 'd',
    projectId: 'proj_1',
    completionCriteria: 'all linked cards completed and the report is linked as a deliverable',
  };

  it('completion_criteria 缺失 ⇒ 拒绝创建（不能有「没有判据的需求」）', () => {
    const rs = makeRequirementService();
    expect(() => rs.createRequirement({ ...base, completionCriteria: undefined, source: 'user', createdBy: 'user_owner' } as never))
      .toThrow(/completion_criteria is required/);
  });

  it('acceptor 缺省 = 组织 manager（按 id 排序取第一个，同一问题同一答案）', () => {
    const rs = makeRequirementService();
    const req = rs.createRequirement({ ...base, source: 'user', createdBy: 'user_owner' } as never);
    expect(req.acceptor).toBe('agt_mgr');
    expect(req.completionCriteria).toBe(base.completionCriteria);
  });

  it('acceptor === createdBy ⇒ 拒绝创建（执行者不能验收自己）', () => {
    const rs = makeRequirementService();
    expect(() => rs.createRequirement({ ...base, source: 'user', createdBy: 'agt_mgr', acceptor: 'agt_mgr' } as never))
      .toThrow(/must differ from the creator/);
  });

  it('creator 直接 completed ⇒ 被拒；只能 propose_completion（in_progress → review）', () => {
    const rs = makeRequirementService();
    const req = rs.createRequirement({ ...base, source: 'user', createdBy: 'agt_worker', acceptor: 'agt_mgr' } as never);
    expect(req.status).toBe('in_progress');
    expect(() => rs.updateRequirementStatus(req.id, 'completed', 'agt_worker', 'agent'))
      .toThrow(/creator cannot complete its own requirement/);
    // 状态没有被半途改掉
    expect(rs.getRequirement(req.id)!.status).toBe('in_progress');

    const proposed = rs.proposeCompletion(req.id, 'agt_worker', 'all cards done');
    expect(proposed.status).toBe('review');
  });

  it('受理人可以把 review 判成 completed；非受理人的 agent 不行', () => {
    const rs = makeRequirementService();
    const req = rs.createRequirement({ ...base, source: 'user', createdBy: 'agt_worker', acceptor: 'agt_mgr' } as never);
    rs.proposeCompletion(req.id, 'agt_worker');
    expect(() => rs.updateRequirementStatus(req.id, 'completed', 'agt_other', 'agent'))
      .toThrow(/only the acceptor/);
    const done = rs.updateRequirementStatus(req.id, 'completed', 'agt_mgr', 'agent');
    expect(done.status).toBe('completed');
  });

  it('人（actorType=human）仍可直接关单：人类是最高审批档', () => {
    const rs = makeRequirementService();
    const req = rs.createRequirement({ ...base, source: 'user', createdBy: 'agt_worker', acceptor: 'agt_mgr' } as never);
    const done = rs.updateRequirementStatus(req.id, 'completed', 'user_owner', 'human');
    expect(done.status).toBe('completed');
  });
});
