import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createTestServer, request, REQ_1 } from './api-server-test-helpers.js';
import { requiredApiRole, roleSatisfies } from '../src/api-server.js';

/**
 * 取消归因的 HTTP 面（事故 req_971408ba33399b0d9fa5c256）：
 * 端点必须把「已认证用户 + human」与 body.reason 交给唯一写者 cancelRequirement，
 * 而不是裸调 `cancelRequirement(reqId)`（漏 actor → 被默认记成 system）。
 *
 * 认证用 AUTH_ENABLED=false 的本地身份（userId 固定为 'anonymous'，role owner）——
 * 这正是 getAuthUser 在测试进程里的真实形状，断言写实参即验证「端点带了用户 id」。
 */

function requirementServiceSpy() {
  return {
    listRequirements: vi.fn(() => []),
    getRequirement: vi.fn((id: string) => (id === REQ_1 ? { id, title: 'Req One', orgId: 'default', projectId: 'proj-1' } : null)),
    createRequirement: vi.fn((data: Record<string, unknown>) => ({ id: 'req-new', ...data })),
    updateRequirement: vi.fn((id: string, data: Record<string, unknown>) => ({ id, ...data })),
    updateRequirementStatus: vi.fn((id: string, status: string) => ({ id, status })),
    approveRequirement: vi.fn((id: string) => ({ id, status: 'approved' })),
    rejectRequirement: vi.fn((id: string) => ({ id, status: 'rejected' })),
    cancelRequirement: vi.fn((id: string, _by?: string, _type?: string, _reason?: string) => ({ id, status: 'cancelled' })),
    getRequirementStatusHistory: vi.fn(() => []),
    postRequirementComment: vi.fn(async () => ({ comment: { id: 'rc-1' } })),
  };
}

describe('requirement cancel HTTP routes — actor + reason reach cancelRequirement', () => {
  beforeEach(() => {
    process.env['AUTH_ENABLED'] = 'false';
  });
  afterEach(() => {
    delete process.env['AUTH_ENABLED'];
  });

  it('POST /api/requirements/:id/cancel passes the authenticated user as human actor and body.reason', async () => {
    const { server } = createTestServer();
    const reqService = requirementServiceSpy();
    server.setRequirementService(reqService as never);

    const res = await request(server, 'POST', `/api/requirements/${REQ_1}/cancel`, { reason: '误点，撤回' });

    expect(res.status).toBe(200);
    expect(reqService.cancelRequirement).toHaveBeenCalledTimes(1);
    expect(reqService.cancelRequirement).toHaveBeenCalledWith(REQ_1, 'anonymous', 'human', '误点，撤回');
  });

  it('POST cancel with no body still passes the human actor (reason undefined — 向后兼容现有 UI)', async () => {
    const { server } = createTestServer();
    const reqService = requirementServiceSpy();
    server.setRequirementService(reqService as never);

    const res = await request(server, 'POST', `/api/requirements/${REQ_1}/cancel`);

    expect(res.status).toBe(200);
    expect(reqService.cancelRequirement).toHaveBeenCalledWith(REQ_1, 'anonymous', 'human', undefined);
  });

  it('DELETE /api/requirements/:id passes the same actor + reason', async () => {
    const { server } = createTestServer();
    const reqService = requirementServiceSpy();
    server.setRequirementService(reqService as never);

    const res = await request(server, 'DELETE', `/api/requirements/${REQ_1}`, { reason: 'duplicate' });

    expect(res.status).toBe(200);
    expect(reqService.cancelRequirement).toHaveBeenCalledWith(REQ_1, 'anonymous', 'human', 'duplicate');
  });

  it('POST /api/requirements/:id/status with status=cancelled delegates to cancelRequirement (single writer, with reason)', async () => {
    const { server } = createTestServer();
    const reqService = requirementServiceSpy();
    server.setRequirementService(reqService as never);

    const res = await request(server, 'POST', `/api/requirements/${REQ_1}/status`, {
      status: 'cancelled',
      reason: 'scope dropped',
    });

    expect(res.status).toBe(200);
    expect(reqService.cancelRequirement).toHaveBeenCalledWith(REQ_1, 'anonymous', 'human', 'scope dropped');
    expect(reqService.updateRequirementStatus).not.toHaveBeenCalled();
  });

  it('POST /status with a non-cancelled status still uses updateRequirementStatus (no behaviour change)', async () => {
    const { server } = createTestServer();
    const reqService = requirementServiceSpy();
    server.setRequirementService(reqService as never);

    const res = await request(server, 'POST', `/api/requirements/${REQ_1}/status`, { status: 'review' });

    expect(res.status).toBe(200);
    expect(reqService.updateRequirementStatus).toHaveBeenCalledWith(REQ_1, 'review', 'anonymous');
    expect(reqService.cancelRequirement).not.toHaveBeenCalled();
  });
});

/**
 * 权限复核（卡面第 3 项）——把现状钉成可读断言：requirement 的取消端点没有
 * 专门的 ROLE_RULES 条目，落在默认门槛 `member` 上（任何已认证组织成员都能取消
 * 任意 requirement，包括 in_progress；approve / reject / status 同一门槛）。
 * 没有 creator / acceptor / owner 归属校验。改这份策略 = 改这两条断言。
 */
describe('requirement cancel permission policy (现状，非本卡改动)', () => {
  it('cancel / delete / status all sit at the default member gate (no ownership or acceptor check)', () => {
    expect(requiredApiRole('/api/requirements/req-1/cancel', 'POST')).toBe('member');
    expect(requiredApiRole('/api/requirements/req-1', 'DELETE')).toBe('member');
    expect(requiredApiRole('/api/requirements/req-1/status', 'POST')).toBe('member');
    expect(requiredApiRole('/api/requirements/req-1/approve', 'POST')).toBe('member');
    expect(roleSatisfies('member', 'member')).toBe(true);
    expect(roleSatisfies('admin', 'member')).toBe(true);
    expect(roleSatisfies('owner', 'member')).toBe(true);
    expect(roleSatisfies('guest', 'member')).toBe(false);
  });
});
