import type { AgentInfo, HumanUserInfo } from '../api.ts';

/**
 * actor id（agent 或 human）→ 展示名。
 *
 * 全站唯一口径：看板卡片、详情面板、DAG 节点都走这里，不在组件里各写一份
 * `agents.find(...) ?? users.find(...)`——那份副本一旦漏掉 `anonymous` 分支，
 * 同一个人在不同界面上就会显示成两种名字。
 *
 * 解析不到返回 null，由调用方决定兜底（常见 = 直接显示原始 id）。
 */
export function resolveActorName(
  id: string | undefined,
  agents: AgentInfo[],
  users: HumanUserInfo[],
  adminLabel = 'Admin',
): string | null {
  if (!id) return null;
  const agent = agents.find(a => a.id === id);
  if (agent) return agent.name;
  const user = users.find(u => u.id === id);
  if (user) return user.name;
  if (id === 'anonymous') return adminLabel;
  return null;
}