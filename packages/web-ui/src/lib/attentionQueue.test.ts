import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import i18n from '../i18n/index.ts';
import { buildAttentionQueue, actionableCount, formatWaiting, isAgentQuestion, type AttentionInput } from './attentionQueue.ts';

// formatWaiting 的时长文案走 i18n。jsdom 里 LanguageDetector 探到 en，断言
// '2 小时' 就会因为语言而不是因为分档逻辑变红 —— 钉住语言，让它继续测分档。
beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});
afterAll(async () => {
  await i18n.changeLanguage('zh-CN');
});
import type { ApprovalInfo, NotificationInfo, RequirementInfo, TaskInfo } from '../api.ts';

const task = (over: Partial<TaskInfo>): TaskInfo => ({
  id: 't1', title: 'Ship the widget', status: 'review', priority: 'medium',
  ...over,
} as TaskInfo);

const req = (over: Partial<RequirementInfo>): RequirementInfo => ({
  id: 'r1', title: 'Refactor slicing', status: 'pending', priority: 'high',
  createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
  ...over,
} as RequirementInfo);

const approval = (over: Partial<ApprovalInfo>): ApprovalInfo => ({
  id: 'a1', agentId: 'ag1', agentName: 'Payments Agent', type: 'task',
  title: 'Approve the migration', description: '', details: {},
  status: 'pending', requestedAt: '2026-11-02T00:00:00.000Z',
  ...over,
} as ApprovalInfo);

const notice = (over: Partial<NotificationInfo>): NotificationInfo => ({
  id: 'n1', targetUserId: 'u1', type: 'agent_report', title: 'Report ready',
  body: '', priority: 'medium', read: false, createdAt: '2026-11-03T00:00:00.000Z',
  ...over,
} as NotificationInfo);

const base = (over: Partial<AttentionInput>): AttentionInput => ({
  tasks: [], requirements: [], approvals: [], notifications: [],
  ...over,
});

describe('buildAttentionQueue — 一条一条，而不是一堆计数', () => {
  it('每一类都给出具体标题，并带上可跳转的目标', () => {
    const items = buildAttentionQueue(base({
      tasks: [task({ id: 't9', title: 'Fix double charge', status: 'review', reviewerType: 'human' })],
      requirements: [req({ id: 'r9', title: 'Rework the slicing' })],
      approvals: [approval({ id: 'a9', title: 'Run the migration', details: { taskId: 't-other' } })],
    }));
    expect(items.map(i => i.title)).toEqual(
      expect.arrayContaining(['Fix double charge', 'Rework the slicing', 'Run the migration']),
    );
    const reqItem = items.find(i => i.kind === 'requirement_approval')!;
    expect(reqItem.target).toEqual({ page: 'WORK', params: { openRequirement: 'r9' } });
  });

  it('按等待时长排序：等最久的最上面', () => {
    const items = buildAttentionQueue(base({
      approvals: [approval({ id: 'new', requestedAt: '2026-11-05T00:00:00.000Z' })],
      requirements: [req({ id: 'old', createdAt: '2026-10-01T00:00:00.000Z' })],
    }));
    expect(items.map(i => i.id)).toEqual(['requirement:old', 'approval:new']);
  });

  it('同一刻按优先级，再按类型（要你决定的在前）', () => {
    const at = '2026-11-01T00:00:00.000Z';
    const items = buildAttentionQueue(base({
      tasks: [
        task({ id: 'low', status: 'review', reviewerType: 'human', priority: 'low', statusChangedAt: at }),
        task({ id: 'urgent', status: 'review', reviewerType: 'human', priority: 'urgent', statusChangedAt: at }),
      ],
      requirements: [req({ id: 'reqUrgent', priority: 'urgent', createdAt: at })],
    }));
    // 同为 urgent：requirement_approval（KIND_ORDER 3）在 task_review（4）之前
    expect(items.map(i => i.id)).toEqual([
      'requirement:reqUrgent', 'task:urgent', 'task:low',
    ]);
  });

  it('等依赖的 blocked 不进队列 —— 它不需要人', () => {
    const items = buildAttentionQueue(base({
      tasks: [
        task({ id: 'deps', status: 'blocked', blockedReason: 'deps' }),
        task({ id: 'hold', status: 'blocked', blockedReason: 'hold' }),
      ],
    }));
    expect(items.map(i => i.id)).toEqual(['blocked:hold']);
  });

  it('审批请求与同一任务的待验收不重复出两条', () => {
    const items = buildAttentionQueue(base({
      tasks: [task({ id: 't1', status: 'review', reviewerType: 'human' })],
      approvals: [approval({ id: 'a1', details: { taskId: 't1' } })],
    }));
    expect(items.map(i => i.kind)).toEqual(['approval_request']);
  });

  it('只有 reviewerType=human 的 review 任务才算「等你」', () => {
    const items = buildAttentionQueue(base({
      tasks: [task({ id: 'agentReviewed', status: 'review', reviewerType: 'agent' })],
    }));
    expect(items).toHaveLength(0);
  });

  it('审批请求没有落点实体时回到 agent 主会话（提问类在那儿能回答）', () => {
    const items = buildAttentionQueue(base({ approvals: [approval({ id: 'q1', details: {} })] }));
    expect(items[0]!.target).toEqual({ page: 'TEAM', params: { agentId: 'ag1', preferMain: '1' } });
  });

  it('创建闸审批的通知镜像折进审批行 —— 同一创建事实不再多发一条「主会话消息」', () => {
    // 建卡闸开审批时，requestApproval 同时发一条 approval_request 通知（铃铛/渠道镜像）。
    // 它必须反解到审批实体并按 subject 折进 ① 的审批行，只贡献未读；否则回退到
    // 「发送者主会话」会另起一条 unread_message —— 点进去是没有真实消息的空会话。
    const items = buildAttentionQueue(base({
      approvals: [approval({ id: 'a-gate', title: 'Create task X', details: { taskId: 't-gate' } })],
      notifications: [notice({
        id: 'n-gate', type: 'approval_request', title: 'Create task X',
        metadata: { approvalId: 'a-gate', agentId: 'ag1' },
      })],
    }));
    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe('approval_request');
    expect(items[0]!.target).toEqual({ page: 'WORK', params: { openTask: 't-gate', agentId: 'ag1' } });
    // 通知折进行内（点击一并标已读），而不是独立成行。
    expect(items[0]!.notices?.map(n => n.id)).toEqual(['n-gate']);
  });

  it('需求创建闸的通知镜像同样折进需求审批行', () => {
    const items = buildAttentionQueue(base({
      approvals: [approval({ id: 'a-req', title: 'Propose req Y', details: { requirementId: 'r-gate' } })],
      notifications: [notice({
        id: 'n-req', type: 'approval_request', title: 'Propose req Y',
        metadata: { approvalId: 'a-req', agentId: 'ag1' },
      })],
    }));
    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe('requirement_approval');
    expect(items[0]!.notices?.map(n => n.id)).toEqual(['n-req']);
  });
});

describe('「新」标记：比上次访问新，且首次使用不谎报', () => {
  it('没有 lastSeen 时全部不算新（避免开局一片「新」）', () => {
    const items = buildAttentionQueue(base({
      requirements: [req({ createdAt: '2026-11-08T00:00:00.000Z' })],
    }));
    expect(items.every(i => !i.isNew)).toBe(true);
  });

  it('晚于 lastSeen 的条目算新，早的不算', () => {
    const items = buildAttentionQueue(base({
      lastSeenAt: '2026-11-05T00:00:00.000Z',
      approvals: [
        approval({ id: 'old', requestedAt: '2026-11-01T00:00:00.000Z' }),
        approval({ id: 'fresh', requestedAt: '2026-11-07T00:00:00.000Z' }),
      ],
    }));
    expect(items.find(i => i.id === 'approval:fresh')!.isNew).toBe(true);
    expect(items.find(i => i.id === 'approval:old')!.isNew).toBe(false);
  });

  it('未读消息（任务完成 / 待评审通知）不标「新」、也不置顶', () => {
    // 旧口径 alwaysNew：未读消息永远算新 → 标题永远显示「N 条新的」，可见行里
    // 却没有一条带标记。现在：未读消息的「未读」只看服务端 read 标记（在不在队列里），
    // 「新」只属于要你动手/异常的行；它们整类排在待审批/待验收之后
    // （Owner 2026-12-29：任务完成消息、非人类的待评审消息优先级不应该很高）。
    const old = buildAttentionQueue(base({
      lastSeenAt: '2026-11-09T00:00:00.000Z',
      notifications: [notice({ createdAt: '2026-11-01T00:00:00.000Z' })],
    }));
    expect(old[0]!.isNew).toBe(false);

    const fresh = buildAttentionQueue(base({
      lastSeenAt: '2026-10-01T00:00:00.000Z', // 早于 createdAt，仍是「新的」时间窗
      notifications: [notice({ createdAt: '2026-11-01T00:00:00.000Z' })],
    }));
    expect(fresh[0]!.isNew).toBe(false);

    const mixed = buildAttentionQueue(base({
      lastSeenAt: '2026-10-20T00:00:00.000Z', // 晚于审批（10-15）→ 旧待办
      approvals: [approval({ id: 'old', requestedAt: '2026-10-15T00:00:00.000Z' })],
      notifications: [
        notice({ id: 'n-agent', type: 'agent_report', createdAt: '2026-11-01T00:00:00.000Z' }),
        notice({ id: 'n-done', type: 'task_completed', createdAt: '2026-11-01T00:00:00.000Z', metadata: { taskId: 't-some' } }),
      ],
    }));
    // agent 单独发的消息排在旧待办之前；任务完成通知最后（Owner 2026-12-29）。
    expect(mixed.map(i => i.kind)).toEqual(['unread_message', 'approval_request', 'unread_message']);
    expect(mixed[0]!.id).toBe('notice:n-agent');
    expect(mixed[2]!.id).toBe('notice:n-done');
    // 未读消息行带上呈现层分类：agent 单独发的消息 vs 任务通知（弹窗分组/一键已读用）。
    expect(mixed[0]!.messageClass).toBe('agent');
    expect(mixed[2]!.messageClass).toBe('task');
    expect(mixed[1]!.messageClass).toBeUndefined();
  });

  it('同类内：最近 1 小时倒序（最新在上），更早升序（最旧在上）', () => {
    const now = Date.parse('2026-11-02T12:00:00.000Z');
    const items = buildAttentionQueue(base({
      now,
      approvals: [
        approval({ id: 'a30m', requestedAt: '2026-11-02T11:30:00.000Z' }),
        approval({ id: 'a5m', requestedAt: '2026-11-02T11:55:00.000Z' }),
        approval({ id: 'a2h', requestedAt: '2026-11-02T10:00:00.000Z' }),
        approval({ id: 'a1d', requestedAt: '2026-11-01T12:00:00.000Z' }),
      ],
    }));
    expect(items.map(i => i.id)).toEqual(['approval:a5m', 'approval:a30m', 'approval:a1d', 'approval:a2h']);
  });

  it('新到的行排在最前，其余保持「等得最久优先」', () => {
    const items = buildAttentionQueue(base({
      lastSeenAt: '2026-11-05T00:00:00.000Z',
      approvals: [
        approval({ id: 'old', requestedAt: '2026-11-01T00:00:00.000Z' }),
        approval({ id: 'fresh', requestedAt: '2026-11-07T00:00:00.000Z' }),
        approval({ id: 'mid', requestedAt: '2026-11-03T00:00:00.000Z' }),
      ],
    }));
    expect(items.map(i => i.id)).toEqual(['approval:fresh', 'approval:old', 'approval:mid']);
  });
});

describe('计数口径与等待时长', () => {
  it('徽标只数「要你动手」的，未读由 attentionCount 另行合并（不重复计）', () => {
    const items = buildAttentionQueue(base({
      requirements: [req({})],
      notifications: [notice({ id: 'n1' }), notice({ id: 'n2' })],
    }));
    expect(items).toHaveLength(3);
    expect(actionableCount(items)).toBe(1);
  });

  it('有 statusChangedAt 就是精确口径；没有则标 approximate 并显示「约」', () => {
    const exact = buildAttentionQueue(base({
      tasks: [task({ status: 'review', reviewerType: 'human', statusChangedAt: '2026-11-08T10:00:00.000Z' })],
    }))[0]!;
    const approx = buildAttentionQueue(base({
      tasks: [task({ status: 'review', reviewerType: 'human', updatedAt: '2026-11-08T10:00:00.000Z' })],
    }))[0]!;
    const now = Date.parse('2026-11-08T12:00:00.000Z');
    expect(exact.waitingBasis).toBe('status');
    expect(formatWaiting(exact, now)).toBe('2 小时');
    expect(approx.waitingBasis).toBe('approximate');
    expect(formatWaiting(approx, now)).toBe('约 2 小时');
  });

  it('时长文案跨档（分钟 / 小时 / 天）', () => {
    const now = Date.parse('2026-11-10T12:00:00.000Z');
    const at = (iso: string) => formatWaiting({ waitingSince: iso, waitingBasis: 'requested' }, now);
    expect(at('2026-11-10T11:59:40.000Z')).toBe('<1 分钟');
    expect(at('2026-11-10T11:30:00.000Z')).toBe('30 分钟');
    expect(at('2026-11-10T08:00:00.000Z')).toBe('4 小时');
    expect(at('2026-11-08T08:00:00.000Z')).toBe('2 天 4 小时');
  });
});

describe('提问 ≠ 审批（Owner 2026-11-08：「agent 提的问题属于未读消息吗」）', () => {
  const question = (over: Partial<ApprovalInfo> = {}) => approval({
    id: 'q1', type: 'action', title: '要用哪个口径？',
    questions: [{ id: 'q_1', prompt: '要用哪个口径？', inputType: 'choice' }],
    ...over,
  });

  it('带 questions[] 的审批归到 agent_question，不是 approval_request', () => {
    const [item] = buildAttentionQueue(base({ approvals: [question()] }));
    expect(item!.kind).toBe('agent_question');
  });

  it('不带 questions[] 的仍然是 approval_request', () => {
    const [item] = buildAttentionQueue(base({ approvals: [approval({ id: 'a2' })] }));
    expect(item!.kind).toBe('approval_request');
  });

  it('task session 里发出的提问也落到 Agent 聊天页（任务页没有输入横幅/弹窗）', () => {
    // Owner 2026-12-29 实测：task session 的 request_user_input 点进去落到任务页 → 处理不了。
    const items = buildAttentionQueue(base({
      approvals: [question({ id: 'q-task', details: { taskId: 't-1', sessionId: 'sess-1' } })],
    }));
    expect(items[0]!.kind).toBe('agent_question');
    expect(items[0]!.target).toEqual({ page: 'TEAM', params: { agentId: 'ag1', sessionId: 'sess-1' } });
  });

  it('提问类审批的通知镜像仍折进同一行，行落点仍是 Agent 聊天页', () => {
    const items = buildAttentionQueue(base({
      approvals: [question({ id: 'q-mirror', details: { taskId: 't-q' } })],
      notifications: [notice({
        id: 'n-q', type: 'approval_request', title: '要用哪个口径？',
        metadata: { approvalId: 'q-mirror', agentId: 'ag1' },
      })],
    }));
    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe('agent_question');
    expect(items[0]!.target).toEqual({ page: 'TEAM', params: { agentId: 'ag1' } });
    expect(items[0]!.notices?.map(n => n.id)).toEqual(['n-q']);
  });

  it('同一时刻提问排在审批前面（它阻塞 Agent 整个回合）', () => {
    const items = buildAttentionQueue(base({
      approvals: [approval({ id: 'a1', requestedAt: '2026-11-08T00:00:00.000Z' }), question({ requestedAt: '2026-11-08T00:00:00.000Z' })],
    }));
    expect(items.map(i => i.kind)).toEqual(['agent_question', 'approval_request']);
  });

  it('它不是未读消息 —— 未读消息只来自 notifications，不进要你动手的计数', () => {
    const items = buildAttentionQueue(base({ approvals: [question()], notifications: [notice({ id: 'n1' })] }));
    expect(items.filter(i => i.kind === 'unread_message')).toHaveLength(1);
    expect(actionableCount(items)).toBe(1); // 只有那条提问算「要你动手」
  });

  it('isAgentQuestion 只认 questions[] 非空', () => {
    expect(isAgentQuestion({ questions: [{}] })).toBe(true);
    expect(isAgentQuestion({ questions: [] })).toBe(false);
    expect(isAgentQuestion({})).toBe(false);
    expect(isAgentQuestion(null)).toBe(false);
  });
});
