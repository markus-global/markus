/**
 * Team chat · L1 agent 行「最新消息」预览的会话选择（Owner 2026-12-19）。
 *
 * 旧实现取 `listSessionsPaginated(...).sessions[0]` —— 排序是
 * `is_main DESC, last_message_at DESC`，所以 [0] 恒是**主会话**（哪怕它几天没
 * 动过、而用户今天一直在另一个 session tab 里聊）。L1 于是永远显示主会话的最后
 * 一句话，看起来「这个 agent 没动静」/ 时间戳停在很久以前。
 *
 * 规则：在「与该用户的会话」里按 `lastMessageAt` 降序（同刻主会话优先），
 * 最活跃在前；抽取预览时依次看前 `PREVIEW_CANDIDATE_LIMIT` 条候选 —— 最活跃的
 * 若是刚建出来还没消息的空会话，往后找一条有正文的。
 *
 * 顺序在这里单点决定（纯函数、可单测），路由只消费它。
 */

export interface SessionActivityLike {
  id: string;
  lastMessageAt?: string | Date | null;
  isMain?: boolean;
}

/** 预览候选上限：空会话兜底有界，不把整张列表的消息都拉一遍。 */
export const PREVIEW_CANDIDATE_LIMIT = 3;

const activityKey = (s: SessionActivityLike): string => {
  const v = s.lastMessageAt;
  if (v instanceof Date) return String(v.getTime());
  return String(v ?? '');
};

/** 按「最近活跃」排序会话：lastMessageAt 降序；同刻主会话优先，再按 id 稳定排序。 */
export function orderSessionsByActivity<T extends SessionActivityLike>(
  sessions: readonly T[],
): T[] {
  return sessions.slice().sort((a, b) => {
    const byTime = activityKey(b).localeCompare(activityKey(a));
    if (byTime !== 0) return byTime;
    if (!!b.isMain !== !!a.isMain) return b.isMain ? 1 : -1;
    return a.id.localeCompare(b.id);
  });
}

/** 预览候选（最活跃在前，最多 `limit` 条）。 */
export function previewCandidates<T extends SessionActivityLike>(
  sessions: readonly T[],
  limit: number = PREVIEW_CANDIDATE_LIMIT,
): T[] {
  return orderSessionsByActivity(sessions).slice(0, Math.max(0, limit));
}
