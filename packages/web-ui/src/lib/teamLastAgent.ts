/**
 * 「上次关闭前最后显示的 agent」（Owner 2026-12-19）。
 *
 * 启动落地 = Team chat 页（见 routes.ts DEFAULT_LANDING_PAGE）。URL 里没有会话时，
 * 聊天区先回到用户上次看的那个 agent，而不是落进 Secretary 的兜底选择。
 *
 * 只记 **agent id**（不记 channel / dm）：Owner 的要求是「上次软件关闭前，最后
 * 显示的 agent 对应的聊天页面」。该 agent 的 active session tab 仍由既有键
 * `markus_active_session_<agent>` 恢复 —— 这里不重复记会话（第二事实源）。
 */

export const LAST_TEAM_AGENT_KEY_PREFIX = 'markus_team_last_agent_';

export function lastTeamAgentKey(userId: string | undefined): string {
  return `${LAST_TEAM_AGENT_KEY_PREFIX}${userId ?? 'anon'}`;
}

/** 读「上次的 agent」；空串 / 读不到 → null（不猜）。 */
export function readLastTeamAgent(userId: string | undefined): string | null {
  try {
    const v = localStorage.getItem(lastTeamAgentKey(userId));
    return v && v.trim() ? v.trim() : null;
  } catch {
    return null;
  }
}

export function writeLastTeamAgent(userId: string | undefined, agentId: string): void {
  if (!agentId) return;
  try {
    localStorage.setItem(lastTeamAgentKey(userId), agentId);
  } catch { /* quota / private mode：仅本次会话生效 */ }
}

/**
 * 冷挂载时的 direct 对话对象：
 *  - URL 带会话（深链 / 刷新 / 浏览器 Back）→ URL 唯一说了算（direct 取它的 agent，
 *    channel/dm 不带 agent 语义，留空 —— 与 direction-1 的约定一致）；
 *  - URL 没有会话 → initialAgentId（showcase 等显式传入）→ 上次的 agent → ''。
 */
export function initialConversationAgent(args: {
  urlConv: { mode: string; agent: string } | null;
  initialAgentId?: string;
  storedAgent: string | null;
}): string {
  const { urlConv, initialAgentId, storedAgent } = args;
  if (urlConv) return urlConv.mode === 'direct' ? (urlConv.agent || '') : '';
  return initialAgentId || storedAgent || '';
}
