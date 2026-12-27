/**
 * #597 — 1:1 会话删除的本地状态演算（纯函数单测）。
 *
 * `planSessionDeletion` 是删除后的唯一决策点：列表/total/tabs 的移除 +
 * 「删的是活跃会话时切去哪里」。这里钉住四条路径：
 *   ① 删非活跃会话 → 只移除，不动当前视图；
 *   ② 删活跃会话且还有剩余 tab → 切到剩余中最后一个（与 closeSessionTab 同口径：
 *      placeholder 排在最前，最后一个 = 最近的真实会话）；
 *   ③ 删活跃会话且无剩余 → 切到新空会话（newChat）；
 *   ④ total 只在实际移除了一行时递减，且钳到 0；
 *   ⑤ load-more 游标随列表缩水回退一页（窗口外删除不动），钳到 0。
 */
import { describe, it, expect } from 'vitest';
import { planSessionDeletion } from './sessionDelete.ts';
import type { ChatSessionInfo } from '../api.ts';

const PLACEHOLDER = '__new_chat__';

function session(id: string, over: Partial<ChatSessionInfo> = {}): ChatSessionInfo {
  return {
    id,
    agentId: 'agt_1',
    userId: null,
    title: `Session ${id}`,
    isMain: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    lastMessageAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

describe('planSessionDeletion — 删除会话后的本地状态演算', () => {
  it('删非活跃会话：列表/tabs 移除、total 递减、当前视图不动', () => {
    const a = session('cs_a');
    const b = session('cs_b');
    const plan = planSessionDeletion({
      sessions: [a, b],
      sessionsTotal: 2,
      openSessionTabs: [a, b],
      activeSessionId: 'cs_a',
      deletedSessionId: 'cs_b',
      placeholderId: PLACEHOLDER,
      sessionsPage: 1,
    });
    expect(plan.sessions.map(s => s.id)).toEqual(['cs_a']);
    expect(plan.openSessionTabs.map(s => s.id)).toEqual(['cs_a']);
    expect(plan.sessionsTotal).toBe(1);
    expect(plan.next).toEqual({ kind: 'none' });
  });

  it('删活跃会话且还有剩余 tab：切到剩余中最后一个（与 closeSessionTab 同口径）', () => {
    const main = session('cs_main', { isMain: true });
    const other = session('cs_other');
    const plan = planSessionDeletion({
      sessions: [main, other],
      sessionsTotal: 2,
      openSessionTabs: [main, other],
      activeSessionId: 'cs_other',
      deletedSessionId: 'cs_other',
      placeholderId: PLACEHOLDER,
      sessionsPage: 1,
    });
    expect(plan.sessions.map(s => s.id)).toEqual(['cs_main']);
    expect(plan.openSessionTabs.map(s => s.id)).toEqual(['cs_main']);
    expect(plan.next).toEqual({ kind: 'switch', session: main });
  });

  it('删活跃会话且无剩余 tab：切到新空会话', () => {
    const only = session('cs_only');
    const plan = planSessionDeletion({
      sessions: [only],
      sessionsTotal: 1,
      openSessionTabs: [only],
      activeSessionId: 'cs_only',
      deletedSessionId: 'cs_only',
      placeholderId: PLACEHOLDER,
      sessionsPage: 1,
    });
    expect(plan.sessions).toEqual([]);
    expect(plan.openSessionTabs).toEqual([]);
    expect(plan.sessionsTotal).toBe(0);
    expect(plan.next).toEqual({ kind: 'newChat' });
  });

  it('total 只在实际移除一行时递减，且钳到 0（分页未加载的行不算）', () => {
    const a = session('cs_a');
    // 删除的会话不在已加载列表里（例如分页边界外）→ total 不递减
    const plan = planSessionDeletion({
      sessions: [a],
      sessionsTotal: 5,
      openSessionTabs: [a],
      activeSessionId: 'cs_a',
      deletedSessionId: 'cs_gone',
      placeholderId: PLACEHOLDER,
      sessionsPage: 1,
    });
    expect(plan.sessionsTotal).toBe(5);
    expect(plan.sessions).toEqual([a]);
    // 钳位：total 已为 0 时不再减成 -1
    const clamped = planSessionDeletion({
      sessions: [],
      sessionsTotal: 0,
      openSessionTabs: [],
      activeSessionId: null,
      deletedSessionId: 'cs_gone',
      placeholderId: PLACEHOLDER,
      sessionsPage: 1,
    });
    expect(clamped.sessionsTotal).toBe(0);
  });

  it('load-more 游标：被删行在已加载窗口内 ⇒ 游标退一页（钳到 0）；窗口外删除 ⇒ 游标不动', () => {
    const a = session('cs_a');
    const b = session('cs_b');
    // 第 2 页删一行：游标 2 → 1（下次 load more 重取第 2 页，补上被顶上来的行）
    const p2 = planSessionDeletion({
      sessions: [a, b],
      sessionsTotal: 25,
      openSessionTabs: [],
      activeSessionId: null,
      deletedSessionId: 'cs_b',
      placeholderId: PLACEHOLDER,
      sessionsPage: 2,
    });
    expect(p2.nextSessionsPage).toBe(1);
    // 第 1 页删一行：游标 1 → 0（0 = 重取第 1 页，去重合并兜底）
    const p1 = planSessionDeletion({
      sessions: [a, b],
      sessionsTotal: 25,
      openSessionTabs: [],
      activeSessionId: null,
      deletedSessionId: 'cs_a',
      placeholderId: PLACEHOLDER,
      sessionsPage: 1,
    });
    expect(p1.nextSessionsPage).toBe(0);
    // 被删行不在已加载窗口（分页边界外）⇒ 游标不动
    const outside = planSessionDeletion({
      sessions: [a],
      sessionsTotal: 25,
      openSessionTabs: [],
      activeSessionId: null,
      deletedSessionId: 'cs_gone',
      placeholderId: PLACEHOLDER,
      sessionsPage: 2,
    });
    expect(outside.nextSessionsPage).toBe(2);
  });

  it('删活跃会话但 tabs 里只剩 placeholder：切到 placeholder（视图重置口径）', () => {
    const active = session('cs_active');
    const placeholder = session(PLACEHOLDER, { title: 'New Chat' });
    const plan = planSessionDeletion({
      sessions: [active],
      sessionsTotal: 1,
      openSessionTabs: [placeholder, active],
      activeSessionId: 'cs_active',
      deletedSessionId: 'cs_active',
      placeholderId: PLACEHOLDER,
      sessionsPage: 1,
    });
    expect(plan.openSessionTabs.map(s => s.id)).toEqual([PLACEHOLDER]);
    expect(plan.next).toEqual({ kind: 'switch', session: placeholder });
  });
});