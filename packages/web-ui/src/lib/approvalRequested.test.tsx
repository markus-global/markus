/**
 * `approval:requested` v1 接线测试 —— 三组不变量：
 *
 * 1. **契约冻结**：样例直接读后端制品（`packages/org-manager/test/fixtures/
 *    approval-requested-v1.sample.json`），不手抄 —— 后端改样例而前端没跟上时
 *    这里先红，而不是线上先红。
 * 2. **增量插入幂等**：同一条事件连发两次，横幅只出现一条（按 id 去重）。
 * 3. **轮询降级**：WS 在线时 `shouldPollForApprovalRequests` 为 false ⇒
 *    `usePeriodicRefresh` 不排定时器（0 周期请求）；断线时才回读。
 *
 * 外加一组**源码不变量守卫**（Team.tsx 的接线形态）：调用点必须走
 * `shouldPollForApprovalRequests`、事件 handler 必须走 `parseApprovalRequested`
 * + `approvalRequestedUpdaters`、连接状态必须读 `wsClient.onStateChange` ——
 * 防止日后有人把兜底布尔改回手写条件、或把增量插入改回 scheduleRefresh。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render } from '@testing-library/react';
import type { ApprovalInfo } from '../api.ts';
import { usePeriodicRefresh } from '../hooks/usePeriodicRefresh.ts';
import {
  parseApprovalRequested,
  approvalRequestedUpdaters,
  insertApprovalById,
  isUserInputApproval,
  shouldPollForApprovalRequests,
} from './approvalRequested.ts';
import { ownerOf } from './toolApproval.ts';

const FIXTURE_PATH = join(__dirname, '..', '..', '..', 'org-manager', 'test', 'fixtures', 'approval-requested-v1.sample.json');

function fixtureEvent(): { type: string; payload: Record<string, unknown>; timestamp: string } {
  return JSON.parse(readFileSync(FIXTURE_PATH, 'utf-8'));
}

/** 工具执行审批形态（type=action + details.toolName，无 questions）——走 tool 列表。 */
function toolApprovalFixture(agentId = 'agt_x'): ApprovalInfo {
  return {
    id: 'apr_tool_1',
    agentId,
    agentName: 'Agent X',
    type: 'action',
    title: 'Run shell?',
    description: 'rm -rf /tmp/x',
    details: { toolName: 'shell' },
    status: 'pending',
    requestedAt: '2026-12-13T10:00:00.000Z',
  };
}

const SCOPE = { agentId: 'agt_b03f3ac2f6701fff51ed9542', sessionId: null };

describe('approval:requested v1 — 契约冻结（读后端样例，不手抄）', () => {
  it('parseApprovalRequested 解析后端样例成功，字段与样例逐字对齐', () => {
    const event = fixtureEvent();
    expect(event.type).toBe('approval:requested');
    const approval = parseApprovalRequested(event.payload);
    expect(approval).not.toBeNull();
    // 样例里的关键字段逐字对齐（契约：payload 与 GET /api/approvals 条目逐字段相同）
    expect(approval!.id).toBe('apr_lx7k2m1_9');
    expect(approval!.status).toBe('pending'); // 该事件里 status 恒 pending
    expect(approval!.agentId).toBe('agt_b03f3ac2f6701fff51ed9542');
    expect(approval!.options?.[1]).toMatchObject({ id: 'reject', requiresComment: true });
    expect(approval!.questions?.[0]?.prompt).toBe('Which environment?');
    // 可选字段（契约说只在 set 时出现）——样例都 set 了，类型上必须接得住
    expect(approval!.expiresAt).toBe('2026-12-13T12:00:00.000Z');
    expect(approval!.approverUserIds).toEqual(['user-1']);
    expect(approval!.targetUserId).toBe('user-1');
  });

  it('非法 payload 解析为 null（缺 approval / 缺 id），不在前端编默认值', () => {
    expect(parseApprovalRequested({})).toBeNull();
    expect(parseApprovalRequested({ approval: { id: '' } })).toBeNull();
    expect(parseApprovalRequested({ approval: { agentId: 'x' } })).toBeNull();
  });

  it('样例 approval 是 user-input 形态（questions 非空）⇒ 归 user-input 横幅', () => {
    const approval = parseApprovalRequested(fixtureEvent().payload)!;
    expect(isUserInputApproval(approval)).toBe(true);
    expect(ownerOf(approval)).toBe(approval.agentId); // details.agentId 缺省时退回 agentId
  });
});

describe('增量插入幂等（同一事件连发两次，横幅只出现一条）', () => {
  it('user-input 事件连发两次 → userInput 列表只有一条', () => {
    const event = fixtureEvent();
    const first = parseApprovalRequested(event.payload)!;
    const second = parseApprovalRequested(event.payload)!; // 同一事件再 parse 一次 = 连发两次
    const u1 = approvalRequestedUpdaters(first, SCOPE);
    const u2 = approvalRequestedUpdaters(second, SCOPE);
    const afterFirst = u1.userInput([]);
    expect(afterFirst).toHaveLength(1);
    const afterSecond = u2.userInput(afterFirst);
    expect(afterSecond).toHaveLength(1);
    expect(afterSecond[0].id).toBe(first.id);
  });

  it('tool 事件连发两次 → tool 列表只有一条', () => {
    const approval = toolApprovalFixture(SCOPE.agentId);
    const u1 = approvalRequestedUpdaters(approval, SCOPE);
    const u2 = approvalRequestedUpdaters(approval, SCOPE);
    const afterFirst = u1.tool([]);
    expect(afterFirst).toHaveLength(1);
    const afterSecond = u2.tool(afterFirst);
    expect(afterSecond).toHaveLength(1);
  });

  it('别的 Agent 的提问不进这条聊天（两个列表都不动）', () => {
    const foreign = { ...parseApprovalRequested(fixtureEvent().payload)!, agentId: 'agt_other' };
    const u = approvalRequestedUpdaters(foreign, SCOPE);
    const prevUser: ApprovalInfo[] = [];
    const prevTool: ApprovalInfo[] = [];
    expect(u.userInput(prevUser)).toBe(prevUser); // 恒等返回：不是拷贝，是没插入
    expect(u.tool(prevTool)).toBe(prevTool);
  });

  it('结构化审批（options、无 questions、无 toolName）两个列表都不进 —— 由工作台消费', () => {
    const structured: ApprovalInfo = {
      id: 'apr_struct_1', agentId: SCOPE.agentId, agentName: 'A', type: 'custom',
      title: 'Review?', description: '', details: {}, status: 'pending',
      requestedAt: '2026-12-13T10:00:00.000Z',
      options: [{ id: 'approve', label: 'Approve' }],
    };
    const u = approvalRequestedUpdaters(structured, SCOPE);
    expect(u.userInput([])).toHaveLength(0);
    expect(u.tool([])).toHaveLength(0);
  });

  it('insertApprovalById 不改原数组（函数式 setState 语义）', () => {
    const prev: ApprovalInfo[] = [];
    const next = insertApprovalById(prev, toolApprovalFixture());
    expect(prev).toHaveLength(0);
    expect(next).toHaveLength(1);
  });
});

describe('轮询降级判定（shouldPollForApprovalRequests）', () => {
  const base = { previewMode: false, chatMode: 'direct', hasSelectedAgent: true, sending: true, wsOnline: false };
  it('WS 在线 → false（正常路径事件驱动，0 周期请求）', () => {
    expect(shouldPollForApprovalRequests({ ...base, wsOnline: true })).toBe(false);
  });
  it('WS 断开 + 一轮进行中 → true（兜底启用）', () => {
    expect(shouldPollForApprovalRequests(base)).toBe(true);
  });
  it('其余条件与全量路径一致：非直聊 / 无选中 Agent / 轮次结束 / 预览模式 → false', () => {
    expect(shouldPollForApprovalRequests({ ...base, chatMode: 'group' })).toBe(false);
    expect(shouldPollForApprovalRequests({ ...base, hasSelectedAgent: false })).toBe(false);
    expect(shouldPollForApprovalRequests({ ...base, sending: false })).toBe(false);
    expect(shouldPollForApprovalRequests({ ...base, previewMode: true })).toBe(false);
  });
});

describe('「WS open 时不排定时器」——hook 级联读（不注册 interval ⇒ 0 次回读）', () => {
  function PollProbe({ wsOnline, refresh }: { wsOnline: boolean; refresh: () => void }) {
    usePeriodicRefresh(
      shouldPollForApprovalRequests({
        previewMode: false, chatMode: 'direct', hasSelectedAgent: true, sending: true, wsOnline,
      }),
      refresh,
      2500,
    );
    return null;
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('wsOnline=true：推进 20s 也 0 次 fetch（interval 从未注册）', () => {
    const refresh = vi.fn();
    render(<PollProbe wsOnline refresh={refresh} />);
    vi.advanceTimersByTime(20000);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('wsOnline=false：同一 Probe 按 2.5s 回读（兜底生效）', () => {
    const refresh = vi.fn();
    render(<PollProbe wsOnline={false} refresh={refresh} />);
    vi.advanceTimersByTime(5000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('断线→恢复：停表（恢复后 0 次新增回读）', () => {
    const refresh = vi.fn();
    const { rerender } = render(<PollProbe wsOnline={false} refresh={refresh} />);
    vi.advanceTimersByTime(2500);
    expect(refresh).toHaveBeenCalledTimes(1);
    rerender(<PollProbe wsOnline refresh={refresh} />);
    vi.advanceTimersByTime(10000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe('Team.tsx 接线守卫（源码不变量）', () => {
  const src = readFileSync(join(__dirname, '..', 'pages', 'Team.tsx'), 'utf-8');

  it('轮询调用点走 shouldPollForApprovalRequests（不是手写条件）', () => {
    expect(src).toContain('shouldPollForApprovalRequests({');
    // 旧的手写降级条件不得回潮
    expect(src).not.toMatch(/usePeriodicRefresh\(\s*\n\s*!previewMode && chatMode === 'direct'/);
  });

  it('approval:requested handler 走 parseApprovalRequested + approvalRequestedUpdaters', () => {
    expect(src).toContain("wsClient.on('approval:requested'");
    expect(src).toContain('parseApprovalRequested(event.payload)');
    expect(src).toContain('approvalRequestedUpdaters(approval, {');
    // 旧接线（事件只触发 debounce 全量重拉）不得回潮
    expect(src).not.toContain("wsClient.on('approval:requested', scheduleRefresh)");
  });

  it('连接状态读 wsClient（onStateChange / isConnected），不自造第二个布尔', () => {
    expect(src).toContain('wsClient.isConnected()');
    expect(src).toContain('wsClient.onStateChange(setWsOnline)');
  });

  it('重连补读订阅存在（服务端不重放断线窗口的事件）', () => {
    expect(src).toContain("wsClient.on('connected'");
    expect(src).toContain('unsubReconnect()');
  });
});