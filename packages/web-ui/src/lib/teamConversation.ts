/**
 * Team 页「当前看的是哪个 agent 的哪个会话」—— 单一事实源。
 *
 * ── 为什么必须是一个对象 ────────────────────────────────────────────────
 *
 * 这两个值本来是两个独立 useState：`selectedAgent` 与 `activeSessionId`。
 * 只要它们是两块可以各自写的内存，就存在一个**可被构造出来**的状态：
 * 「新 agent + 旧会话」。那个状态一旦出现，界面看起来完全正常，只是下一条消息
 * 会带着别人的 sessionId 发出去 —— 也就是「发给了上一个 agent」。过去三处
 * 补丁（切 agent 收敛、显式绑定、失败不落）都只是在**缩小**这个状态出现的
 * 时间窗，没有人能证明它不再出现，因为两块内存始终允许被分别写。
 *
 * 现在它是一个对象，并且**唯一的 agent 变更入口** `switchAgent` 要求调用方
 * 同时决定会话（或明确说「用这个 agent 自己的记忆会话」）。类型层面无法表达
 * 「换 agent，会话随便」—— 于是那个坏状态不再是「靠纪律避免」，而是**写不出来**。
 */

export interface ConversationTarget {
  /** 当前对话对象。空串 = 还没有选中（channel / dm 模式就是这个值）。 */
  agentId: string;
  /** 当前会话。null = 尚未决定（加载中 / 新会话），绝不是「上一个 agent 的会话」。 */
  sessionId: string | null;
}

export const EMPTY_TARGET: ConversationTarget = { agentId: '', sessionId: null };

/**
 * 唯一的 agent 变更入口。
 *
 * 不变式：**agentId 改变时，sessionId 绝不继承旧值**。
 *   - 显式给出 `explicitSessionId`（如「发送到对话」的意图）→ 用它；
 *   - 否则用该 agent **自己**的记忆会话（`storedSession`）；
 *   - 两者都没有 → null（尚未决定），而不是留着上一个 agent 的 id。
 *
 * agentId 没变时是 no-op（保持当前会话），这样「点同一个 agent」不会把用户
 * 正在看的会话重置掉；需要显式改会话时传 `explicitSessionId`。
 */
export function switchAgent(args: {
  prev: ConversationTarget;
  agentId: string;
  /** 显式会话（意图已知时）。省略 = 用该 agent 自己的记忆会话。 */
  explicitSessionId?: string | null;
  /** 该 agent 上次活跃的会话（来自持久化）。 */
  storedSession: string | null;
}): ConversationTarget {
  const { prev, agentId, explicitSessionId, storedSession } = args;

  if (agentId === prev.agentId) {
    // 同一个 agent：没有显式会话就是「什么都没变」，不要把会话重置掉。
    if (explicitSessionId === undefined) return prev;
    if (explicitSessionId === prev.sessionId) return prev;
    return { agentId, sessionId: explicitSessionId };
  }

  const sessionId = explicitSessionId !== undefined ? explicitSessionId : storedSession;
  return { agentId, sessionId };
}

/**
 * 只改会话，agent 不变。
 *
 * 这是「切 tab / 新会话 / 流落定」用的：它**没有能力**改 agentId，所以不可能
 * 把会话挂到别的 agent 名下。
 */
export function setSession(prev: ConversationTarget, sessionId: string | null): ConversationTarget {
  if (sessionId === prev.sessionId) return prev;
  return { agentId: prev.agentId, sessionId };
}
