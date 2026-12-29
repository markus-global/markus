import { describe, it, expect, beforeEach, vi } from 'vitest';
import { HITLService } from '../src/hitl-service.js';

function createMockNotificationRepo() {
  const notifications: Array<Record<string, unknown>> = [];
  return {
    insert: vi.fn((n: Record<string, unknown>) => { notifications.push(n); }),
    list: vi.fn((_userId: string, opts?: { unreadOnly?: boolean; type?: string }) =>
      notifications.filter(n =>
        (!opts?.unreadOnly || !n.read) &&
        (!opts?.type || n.type === opts.type)
      ) as never[],
    ),
    count: vi.fn((_userId: string, unreadOnly?: boolean) =>
      notifications.filter(n => !unreadOnly || !n.read).length,
    ),
    markRead: vi.fn((id: string) => {
      const n = notifications.find(x => x.id === id);
      if (n) { n.read = true; return true; }
      return false;
    }),
    markAllRead: vi.fn(() => notifications.length),
    _notifications: notifications,
  };
}

function createMockApprovalRepo() {
  const approvals: Array<Record<string, unknown>> = [];
  return {
    upsert: vi.fn((a: Record<string, unknown>) => {
      const idx = approvals.findIndex(x => x.id === a.id);
      if (idx >= 0) approvals[idx] = a;
      else approvals.push(a);
    }),
    list: vi.fn(() => approvals as never[]),
    get: vi.fn((id: string) => approvals.find(a => a.id === id) as never),
  };
}

describe('HITLService', () => {
  let service: HITLService;
  let notificationRepo: ReturnType<typeof createMockNotificationRepo>;
  let approvalRepo: ReturnType<typeof createMockApprovalRepo>;

  beforeEach(() => {
    service = new HITLService();
    notificationRepo = createMockNotificationRepo();
    approvalRepo = createMockApprovalRepo();
    service.setNotificationRepo(notificationRepo);
    service.setApprovalRepo(approvalRepo);
    service.setOrgService({
      listHumanUsers: vi.fn(() => [{ id: 'user-1', name: 'Alice' }]),
    } as never);
  });

  describe('notify — excludeUserIds (never notify the actor about their own action)', () => {
    it('skips the excluded recipient while still delivering to the others', () => {
      service.setOrgService({
        listHumanUsers: vi.fn(() => [
          { id: 'user-1', name: 'Alice' },
          { id: 'user-2', name: 'Bob' },
        ]),
      } as never);

      service.notify({
        targetUserId: 'all',
        type: 'requirement_decision',
        title: 'Requirement changes requested',
        body: 'body',
        excludeUserIds: ['user-1'],
      });

      // The repo persists the recipient as `userId`.
      const inserted = notificationRepo._notifications as Array<{ userId: string }>;
      expect(inserted.map(n => n.userId)).toEqual(['user-2']);
    });

    it('persists nothing when every would-be recipient is excluded', () => {
      service.setOrgService({
        listHumanUsers: vi.fn(() => [{ id: 'user-1', name: 'Alice' }]),
      } as never);

      service.notify({
        targetUserId: 'all',
        type: 'requirement_decision',
        title: 't',
        body: 'b',
        excludeUserIds: ['user-1'],
      });

      expect(notificationRepo.insert).not.toHaveBeenCalled();
    });
  });

  describe('approval flow', () => {
    it('creates approval and notifies users', () => {
      const handler = vi.fn();
      service.onNotification(handler);

      const approval = service.requestApproval({
        agentId: 'agent-1',
        agentName: 'Bot',
        type: 'custom',
        title: 'Approve action',
        description: 'Please review',
        targetUserId: 'all',
      });

      expect(approval.status).toBe('pending');
      expect(approvalRepo.upsert).toHaveBeenCalled();
      expect(notificationRepo.insert).toHaveBeenCalled();
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ type: 'approval_request' }));
    });

    it('carries the producer-tagged askKind, so consumers never guess it from the payload shape', () => {
      // 「提问 vs 闸门」是产生方才知道的事实。这里故意让单据同时是 `formOnly`
      // （一次点击答不完）—— 若消费方拿 formOnly/questions 反推，就会把这张**提问单**
      // 当成审批闸门。askKind 让判定与形状解耦。
      const handler = vi.fn();
      service.onNotification(handler);

      service.requestApproval({
        agentId: 'agent-1',
        agentName: 'Bot',
        type: 'custom',
        title: 'Which number should I use?',
        description: 'Pick one',
        targetUserId: 'all',
        questions: [{ id: 'q1', prompt: 'Which number?', inputType: 'text', allowMultiple: false, allowFreeform: true }],
        askKind: 'input',
      });

      expect(handler).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'approval_request',
          metadata: expect.objectContaining({ askKind: 'input', formOnly: true }),
        }),
      );
    });

    it('a plain gate carries no askKind (consumers fall back to "gate")', () => {
      const handler = vi.fn();
      service.onNotification(handler);

      service.requestApproval({
        agentId: 'agent-1',
        agentName: 'Bot',
        type: 'action',
        title: 'Deploy to production',
        description: 'Please approve',
        targetUserId: 'all',
      });

      const notified = handler.mock.calls[0]![0] as { metadata?: Record<string, unknown> };
      expect(notified.metadata).toBeDefined();
      expect(notified.metadata).not.toHaveProperty('askKind');
    });

    it('marks approval notifications read by approvalId, not by guessing user ids', () => {
      // Regression ("unread (1) over an empty list"): the old implementation
      // enumerated 'all' + org human users and scanned at most 200 rows per user,
      // so rows delivered to a user_id OUTSIDE that list (legacy ids such as
      // 'jason' / 'owner') were never marked read — they advertised unread
      // notifications that the UI hides indefinitely.
      const markReadByApprovalId = vi.fn(() => 1);
      const keyedRepo = { ...notificationRepo, markReadByApprovalId };
      service.setNotificationRepo(keyedRepo as never);

      const approval = service.requestApproval({
        agentId: 'agent-1',
        agentName: 'Bot',
        type: 'custom',
        title: 'Approve action',
        description: 'Please review',
        targetUserId: 'jason-legacy-id',
      });
      service.respondToApproval(approval.id, true, 'user-1');

      expect(markReadByApprovalId).toHaveBeenCalledWith(approval.id);
      // The keyed update short-circuits the user-id enumeration fallback.
      expect(keyedRepo.list).not.toHaveBeenCalled();
    });

    it('self-heals stale unread approval notifications when the repo is attached', () => {
      const reconcileResolvedApprovalNotifications = vi.fn(() => 3);
      const fresh = new HITLService();
      fresh.setNotificationRepo({
        ...notificationRepo,
        reconcileResolvedApprovalNotifications,
      } as never);

      expect(reconcileResolvedApprovalNotifications).toHaveBeenCalledTimes(1);
    });

    it('responds to approval and resolves waiters', async () => {
      const waitPromise = service.requestApprovalAndWait({
        agentId: 'agent-1',
        agentName: 'Bot',
        type: 'action',
        title: 'Deploy',
        description: 'Deploy to prod',
      });
      const pending = service.listApprovals('pending');
      const result = service.respondToApproval(pending[0]!.id, true, 'user-1', 'LGTM');
      expect(result?.approval.status).toBe('approved');
      expect(result?.decision.intent).toBe('approve');
      await expect(waitPromise).resolves.toEqual(expect.objectContaining({
        approved: true,
        respondedBy: 'user-1',
        comment: 'LGTM',
      }));
    });

    it('carries multi-question payload and resolves waiters with answers', async () => {
      const waitPromise = service.requestApprovalAndWait({
        agentId: 'agent-1',
        agentName: 'Tutor',
        type: 'custom',
        title: 'Quiz',
        description: 'Answer these',
        questions: [
          { id: 'q1', prompt: 'Pick one', inputType: 'choice', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] },
          { id: 'q2', prompt: 'Explain', inputType: 'text' },
        ],
      });
      const pending = service.listApprovals('pending');
      const created = pending[0]!;
      expect(created.questions).toHaveLength(2);

      const answers = [
        { questionId: 'q1', selectedOptionIds: ['a'] },
        { questionId: 'q2', text: 'Because.' },
      ];
      const result = service.respondToApproval(created.id, true, 'user-1', undefined, undefined, answers);
      expect(result?.approval.answers).toEqual(answers);
      expect(approvalRepo.upsert).toHaveBeenCalledWith(expect.objectContaining({ answers }));
      await expect(waitPromise).resolves.toEqual(expect.objectContaining({ approved: true, answers }));
    });

    it('cancels approval', () => {
      const approval = service.requestApproval({
        agentId: 'agent-1',
        agentName: 'Bot',
        type: 'action',
        title: 'Cancel me',
        description: 'test',
      });
      const cancelled = service.cancelApproval(approval.id, 'user-1', 'No longer needed');
      expect(cancelled?.status).toBe('cancelled');
    });

    it('cancels approvals by detail key', () => {
      service.requestApproval({
        agentId: 'agent-1',
        agentName: 'Bot',
        type: 'custom',
        title: 'Req',
        description: 'desc',
        details: { requirementId: 'req-1' },
      });
      const count = service.cancelApprovalsByDetail('requirementId', 'req-1', 'system', 'Cancelled');
      expect(count).toBe(1);
      expect(service.listApprovals('pending')).toHaveLength(0);
    });

    it('returns undefined when responding to non-pending approval', () => {
      const approval = service.requestApproval({
        agentId: 'agent-1',
        agentName: 'Bot',
        type: 'action',
        title: 'Done',
        description: 'test',
      });
      service.respondToApproval(approval.id, true, 'user-1');
      expect(service.respondToApproval(approval.id, false, 'user-2')).toBeUndefined();
    });
  });

  describe('notifications', () => {
    it('creates and lists notifications', () => {
      service.notify({
        targetUserId: 'user-1',
        type: 'system',
        title: 'Hello',
        body: 'World',
        priority: 'high',
      });
      const listed = service.listNotifications('user-1');
      expect(listed).toHaveLength(1);
      expect(listed[0]?.title).toBe('Hello');
    });

    it('counts and marks notifications read', () => {
      service.notify({ targetUserId: 'user-1', type: 'system', title: 'A', body: 'a' });
      service.notify({ targetUserId: 'user-1', type: 'system', title: 'B', body: 'b' });
      const counts = service.countNotifications('user-1');
      expect(counts.total).toBe(2);
      expect(counts.unread).toBe(2);

      const id = service.listNotifications('user-1')[0]!.id;
      expect(service.markNotificationRead(id)).toBe(true);
      expect(service.markAllNotificationsRead('user-1')).toBe(2);
    });
  });

  describe('req_d25dc9b9 — per-person vs per-channel stream granularity', () => {
    beforeEach(() => {
      // 3 human users — the machine's default org has exactly 3 (Jason/nicky/Alice).
      service.setOrgService({
        listHumanUsers: vi.fn(() => [
          { id: 'u1', name: 'A' },
          { id: 'u2', name: 'B' },
          { id: 'u3', name: 'C' },
        ]),
      } as never);
    });

    it('per-person stream (`onNotification`) fires N times for targetUserId:"all"', () => {
      const person = vi.fn();
      service.onNotification(person);

      service.notify({ targetUserId: 'all', type: 'system', title: 'T', body: 'B' });

      expect(person).toHaveBeenCalledTimes(3);
      expect(person.mock.calls.map((c) => (c[0] as { targetUserId: string }).targetUserId)).toEqual(['u1', 'u2', 'u3']);
    });

    it('channel stream (`onChannelNotification`) fires exactly once for targetUserId:"all"', () => {
      const channel = vi.fn();
      service.onChannelNotification(channel);

      service.notify({ targetUserId: 'all', type: 'system', title: 'T', body: 'B' });

      expect(channel).toHaveBeenCalledTimes(1);
      expect(channel).toHaveBeenCalledWith(expect.objectContaining({ title: 'T', targetUserId: 'all' }));
    });

    it('the two streams are independent — N persisted rows, ONE channel event (never persisted)', () => {
      const person = vi.fn();
      const channel = vi.fn();
      service.onNotification(person);
      service.onChannelNotification(channel);

      service.notify({ targetUserId: 'all', type: 'task_review', title: 'X', body: 'Y', metadata: { taskId: 't1' } });

      expect(person).toHaveBeenCalledTimes(3);
      expect(channel).toHaveBeenCalledTimes(1);
      // Persistence is per-person only — the bell rows are the single writer; the
      // channel event is a pure logical event and must not create a 4th row.
      expect(notificationRepo.insert).toHaveBeenCalledTimes(3);
      expect((channel.mock.calls[0]![0] as { metadata?: unknown }).metadata).toEqual({ taskId: 't1' });
    });

    it('a concrete target fires both streams exactly once', () => {
      const person = vi.fn();
      const channel = vi.fn();
      service.onNotification(person);
      service.onChannelNotification(channel);

      service.notify({ targetUserId: 'u2', type: 'direct_message', title: 'P', body: 'B' });

      expect(person).toHaveBeenCalledTimes(1);
      expect(channel).toHaveBeenCalledTimes(1);
    });

    it('unsubscribing one stream does not affect the other', () => {
      const person = vi.fn();
      const channel = vi.fn();
      const offPerson = service.onNotification(person);
      const offChannel = service.onChannelNotification(channel);
      offChannel();

      service.notify({ targetUserId: 'all', type: 'system', title: 'T', body: 'B' });
      expect(person).toHaveBeenCalledTimes(3);
      expect(channel).not.toHaveBeenCalled();

      offPerson();
      service.notify({ targetUserId: 'all', type: 'system', title: 'T2', body: 'B' });
      expect(person).toHaveBeenCalledTimes(3);
    });
  });

  describe('restoration from repo', () => {
    it('restores approvals on setApprovalRepo', () => {
      const fresh = new HITLService();
      const repo = createMockApprovalRepo();
      repo.list.mockReturnValue([{
        id: 'apr-restored',
        agentId: 'agent-1',
        agentName: 'Bot',
        type: 'action',
        title: 'Restored',
        description: 'from db',
        details: {},
        status: 'pending',
        requestedAt: new Date().toISOString(),
      }] as never[]);
      fresh.setApprovalRepo(repo);
      expect(fresh.getApproval('apr-restored')?.title).toBe('Restored');
    });
  });

  describe('cancelApproval + abort signal (Stop unblocks a waiting turn)', () => {
    it('an aborted signal cancels the pending approval and resolves the waiter with a cancelled decision', async () => {
      const controller = new AbortController();
      const p = service.requestApprovalAndWait({
        agentId: 'agent-1', agentName: 'Bot', type: 'custom', title: 'Q?', description: 'd',
        askKind: 'input', signal: controller.signal,
      });
      const pending = service.listApprovals('pending')[0];
      expect(pending).toBeDefined();
      expect(service.hasPendingWaiter(pending!.id)).toBe(true);

      controller.abort();
      const decision = await p;
      expect(decision.approved).toBe(false);
      expect(decision.intent).toBe('reject');
      expect(service.getApproval(pending!.id)?.status).toBe('cancelled');
      expect(service.hasPendingWaiter(pending!.id)).toBe(false);
    });

    it('askKind is persisted in details (so a restart can still tell a question from a gate)', () => {
      const a = service.requestApproval({
        agentId: 'a', agentName: 'Bot', type: 'custom', title: 'Q', description: 'd', askKind: 'input',
      });
      expect(a.details['askKind']).toBe('input');
    });

    it('cancelApproval is a no-op for an already-answered approval', () => {
      const a = service.requestApproval({ agentId: 'a', agentName: 'Bot', type: 'custom', title: 'Q', description: 'd' });
      service.respondToApproval(a.id, true, 'user-1');
      expect(service.cancelApproval(a.id, 'late')).toBeUndefined();
      expect(service.getApproval(a.id)?.status).toBe('approved');
    });
  });
});
