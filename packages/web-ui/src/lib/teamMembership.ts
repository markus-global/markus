/**
 * L1 名单的反查：某个 agent 属于哪个团队。
 *
 * ── 为什么需要这条规则（Owner 2026-12-08）────────────────────────────────────
 *
 * L1 里团队是**可折叠的组**：团队行展开才显示成员行。于是「跳到某个 agent」
 * 有两种落点：
 *   - 团队已展开 → 用户看到成员行高亮，一眼知道它属于哪个团队；
 *   - 团队收起   → 用户只看到一个团队行（`resolveCursor` 会把光标锚到团队行），
 *                  知道「跳到了某处」，但**看不出这个 agent 属于哪个团队**。
 *
 * 从 Cmd+P 搜索跳过去最典型：搜索给出的是 agent 名字，落点却是一个收起的组，
 * 上下文关系丢失。所以「选中 agent」应当连带把它的归属团队打开。
 *
 * 这条规则只做反查，不做副作用：是否已经展开、要不要写 setState 由调用方决定，
 * 这样组件里那句判断不会变成第二套逻辑。
 */

export interface TeamMemberRef {
  id: string;
}

/**
 * 返回该 agent 所属的团队 id；无归属（未分组）或不在名单里则返回 null。
 *
 * 入参故意用 `ReadonlyMap` 而不是带业务语义的结构 —— 反查只依赖「teamId →
 * 成员列表」这一层，不关心 AgentInfo 的其它字段。
 */
export function teamIdForAgent(
  byTeam: ReadonlyMap<string, ReadonlyArray<TeamMemberRef>>,
  agentId: string | null | undefined,
): string | null {
  if (!agentId) return null;
  for (const [teamId, members] of byTeam) {
    if (members.some(m => m.id === agentId)) return teamId;
  }
  return null;
}
