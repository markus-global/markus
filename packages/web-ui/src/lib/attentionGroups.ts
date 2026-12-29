/**
 * 「需要你的关注」弹窗里的**分类**（纯呈现层词汇，不做成员判定）。
 *
 * 成员、去重、排序仍然是 `lib/deriveInbox.ts` 的唯一事实；
 * 这里只把已经派生好的行按 kind 归到 3 个读者视角的桶里，供弹窗的 tab 使用：
 *   · actionable — 等你动手（回答 / 批准 / 审核 / 验收）
 *   · issues     — 卡住或失败（需要你解阻 / 处理）
 *   · messages   — 未读消息（只是消息，不要求动手）
 */
import type { AttentionItem, AttentionKind } from './attentionQueue.ts';

export type AttentionTab = 'all' | 'actionable' | 'issues' | 'messages';

export const ATTENTION_TABS: readonly AttentionTab[] = ['all', 'actionable', 'issues', 'messages'];

export const ATTENTION_TAB_LABEL_KEY: Record<AttentionTab, string> = {
  all: 'attention.tab.all',
  actionable: 'attention.tab.actionable',
  issues: 'attention.tab.issues',
  messages: 'attention.tab.messages',
};

const TAB_OF: Record<AttentionKind, Exclude<AttentionTab, 'all'>> = {
  agent_question: 'actionable',
  approval_request: 'actionable',
  requirement_approval: 'actionable',
  task_review: 'actionable',
  blocked_hold: 'issues',
  task_failed: 'issues',
  unread_message: 'messages',
};

export function attentionTabOf(kind: AttentionKind): Exclude<AttentionTab, 'all'> {
  return TAB_OF[kind];
}

export function filterAttention(items: readonly AttentionItem[], tab: AttentionTab): AttentionItem[] {
  if (tab === 'all') return [...items];
  return items.filter(i => attentionTabOf(i.kind) === tab);
}

/** 每个 tab 的计数（含 all 的 Total）。输入顺序即展示顺序（排序仍归 deriveInbox）。 */
export function attentionTabCounts(items: readonly AttentionItem[]): Record<AttentionTab, number> {
  const counts: Record<AttentionTab, number> = { all: items.length, actionable: 0, issues: 0, messages: 0 };
  for (const it of items) counts[attentionTabOf(it.kind)] += 1;
  return counts;
}
