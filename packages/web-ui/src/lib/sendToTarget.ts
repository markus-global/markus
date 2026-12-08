/**
 * 「发送到对话」选择器的目标编码 / 解码。
 *
 * ── 为什么单独一条规则 ──────────────────────────────────────────────────
 *
 * 目标值是一个字符串 `"<kind>:<id>"`，而群聊的 `channelKey` **自带冒号**：
 * `group:team_1`、`group:custom:gc_1`、`custom:general`。用
 * `target.split(':')` 解构 `[type, id]` 会把 id 切成 `group` / `team_1`
 * 两截 —— 发出去就是一个不存在的频道，而界面看不出任何异常。
 *
 * 所以只按**第一个**冒号切，剩下全部是 id。这条规则单独成模块 + 单测，
 * 是因为它只跟字符串有关，跟 React 无关；藏在组件里就没法证明它对。
 */

export type SendToTargetKind = 'agent' | 'human' | 'channel';

/** 一个目标行：智能体 / 成员 / 群聊。`kind` 同时决定分组标题与导航参数。 */
export interface SendToTargetRow {
  value: string;
  name: string;
  meta: string;
  kind: SendToTargetKind;
  avatarUrl?: string;
}

/** 解构选择器的目标值。只按第一个冒号切，id 里允许再出现冒号。 */
export function parseSendTarget(target: string): { type: string; id: string } {
  const i = target.indexOf(':');
  if (i < 0) return { type: '', id: '' };
  return { type: target.slice(0, i), id: target.slice(i + 1) };
}

/** 目标行 → 导航参数。群聊走 `channel`，与 Team.tsx handleNav 的契约一致。 */
export function sendTargetNavParam(target: string): Record<string, string> {
  const { type, id } = parseSendTarget(target);
  if (!type || !id) return {};
  if (type === 'agent') return { agentId: id };
  if (type === 'channel') return { channel: id };
  if (type === 'human') return { dm: id };
  return {};
}
