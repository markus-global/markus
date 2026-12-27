/**
 * #597 — 1:1 会话删除后的本地状态演算（纯函数，唯一决策点）。
 *
 * 删除是**无整页刷新**的：API 成功后只更新本地 state（列表 / total / 打开的
 * session tabs），并决定活跃视图的去向。之所以抽成纯函数而不是散在 handler 里：
 * 「删活跃会话时切去哪里」有四条路径（非活跃 / 有剩余 tab / 只剩 placeholder /
 * 无剩余），每一条都要能被单测钉住（见 sessionDelete.test.ts）。
 *
 * 「切到剩余中最后一个」与 `closeSessionTab`（Team.tsx）同口径：placeholder tab
 * 永远排在数组最前，所以 `remaining[remaining.length - 1]` 就是最近的真实会话。
 */
import type { ChatSessionInfo } from '../api.ts';

export interface SessionDeletionInput {
  /** 已加载的会话列表（分页窗口内）。 */
  sessions: ChatSessionInfo[];
  /** 服务端报告的总数（可能大于 sessions.length —— 分页未加载）。 */
  sessionsTotal: number;
  /** 当前打开的 session tabs（含 placeholder）。 */
  openSessionTabs: ChatSessionInfo[];
  /** 删除前的活跃会话 id（可能是 placeholder）。 */
  activeSessionId: string | null;
  /** 被删除的会话 id。 */
  deletedSessionId: string;
  /** NEW_CHAT_PLACEHOLDER_ID —— 由调用方传入，避免 lib 反向依赖 hooks。 */
  placeholderId: string;
}

export type SessionDeletionNext =
  /** 删的不是活跃会话：当前视图不动。 */
  | { kind: 'none' }
  /** 删的是活跃会话且还有剩余 tab：切到该会话。 */
  | { kind: 'switch'; session: ChatSessionInfo }
  /** 删的是活跃会话且无剩余：切到新的空会话。 */
  | { kind: 'newChat' };

export interface SessionDeletionPlan {
  sessions: ChatSessionInfo[];
  sessionsTotal: number;
  openSessionTabs: ChatSessionInfo[];
  next: SessionDeletionNext;
}

export function planSessionDeletion(input: SessionDeletionInput): SessionDeletionPlan {
  const {
    sessions, sessionsTotal, openSessionTabs,
    activeSessionId, deletedSessionId, placeholderId,
  } = input;

  const wasListed = sessions.some(s => s.id === deletedSessionId);
  const nextSessions = sessions.filter(s => s.id !== deletedSessionId);
  // total 只在确实移除了一行时递减；分页边界外删除（不在已加载列表里）不动 total。
  const nextTotal = wasListed ? Math.max(0, sessionsTotal - 1) : sessionsTotal;
  const nextTabs = openSessionTabs.filter(tab => tab.id !== deletedSessionId);

  let next: SessionDeletionNext = { kind: 'none' };
  if (activeSessionId === deletedSessionId) {
    if (nextTabs.length > 0) {
      next = { kind: 'switch', session: nextTabs[nextTabs.length - 1]! };
    } else {
      next = { kind: 'newChat' };
    }
  }
  // placeholderId 目前只用于口径文档化：placeholder 永不为删除目标
  // （它不是服务端会话），但保留入参让调用点显式表达「这是 tab 体系的保留 id」。
  void placeholderId;

  return { sessions: nextSessions, sessionsTotal: nextTotal, openSessionTabs: nextTabs, next };
}