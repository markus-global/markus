/**
 * 「发送到对话」（Work 详情 → 选 agent + 会话）落地时的两条判据。
 *
 * ── 为什么需要单独一条规则 ──────────────────────────────────────────────
 *
 * 意图天然是**一对** `(agentId, sessionId)`。旧实现把它拆成两半：导航只写
 * `selectedAgent` 与一个 pending ref，会话则等「`selectedAgent` 状态相等」的
 * effect 去消费。而 React 里**同值 setState 不触发重渲染**，effect 不重跑 ——
 * 于是「目标 agent 就是当前显示的那个 agent」时，pending 永远不会被消费，
 * `activeSessionId` 停在**上一个 agent 的会话**上。随后发送就把
 * 「新 agent + 旧会话」拼进同一个请求，表现出来就是「发给了上一个 agent」。
 *
 * 两条规则：
 *   1. 已经在该 agent 上 → 必须立即消费，不能等状态变化。
 *   2. 切到新 agent → 绝不能继承旧 agent 的会话 id（除非 pending 明确指定）。
 */

export interface SendToIntent {
  agentId: string;
  sessionId: string;
  chips: string | null;
}

/** 是否应该「立即」消费意图（因为不存在一次 agent 切换会来触发 effect）。 */
export function shouldConsumeSendToNow(
  intent: Pick<SendToIntent, 'agentId'> | null | undefined,
  currentAgent: string | null | undefined,
): boolean {
  if (!intent || !currentAgent) return false;
  return intent.agentId === currentAgent;
}

/** 「当前会话」应该怎么处理：保持不动 / 显式设为某个值（null = 新会话）。 */
export type SessionResetPlan =
  | { action: 'keep' }
  | { action: 'set'; sessionId: string | null };

/**
 * agent 变化后 `activeSessionId` 的目标值。
 *
 * 返回 `keep` 的三种情况都必须保守：没有新 agent / agent 没变 / pending 正在
 * 接管（它自己会把会话切到用户选的那个）。其余一律把会话收敛到「新 agent 自己
 * 上次的那个」，结构上排掉「新 agent + 旧会话」。
 */
export function nextActiveSessionOnAgentChange(args: {
  prevAgent: string | null | undefined;
  nextAgent: string | null | undefined;
  /** pending 发送意图指向的 agent（若它接手，就不要抢着改会话）。 */
  pendingAgentId?: string | null;
  /** 新 agent 上次活跃的会话（null 表示没有 / 要开新会话）。 */
  storedSession: string | null;
}): SessionResetPlan {
  const { prevAgent, nextAgent, pendingAgentId, storedSession } = args;
  if (!nextAgent) return { action: 'keep' };
  if (prevAgent === nextAgent) return { action: 'keep' };
  if (pendingAgentId && pendingAgentId === nextAgent) return { action: 'keep' };
  return { action: 'set', sessionId: storedSession };
}
