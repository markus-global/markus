/**
 * 待办列表行的两个纯判据（只做展示派生，不持有事实）。
 *
 * 背景（Owner 2026-12-28）：「待办列表移动端信息太密集，没有重点，眼睛都花了」。
 * 一屏 9 行，每行 6 个元素（类型徽章 + 标题 + 状态 chip + 负责人 + 项目 + 时间），
 * 其中三个是**重复信息**：
 *   · 组头已经写了「待办 22」，每行再挂一个「待处理」 chip —— 同一个词说两遍；
 *   · 普通任务的「任务」类型徽章 —— 一屏 9 个「任务」，没有任何区分度；
 *   · 组内所有行状态都一样时，chip 不传递信息。
 *
 * 所以把它做成**可测的纯判据**，而不是埋在 JSX 里的三元表达式。
 */
import type { TFunction } from 'i18next';
import { blockedReasonOf } from './blockedReason.ts';
import { taskStatusChip } from './stateVocabulary.ts';

/**
 * 每个分组头的「主状态」——即组名在说的那个状态。
 * `closed` 不在表内：它同时装 rejected / cancelled / archived，没有主状态（行内要显示具体状态）。
 */
export const GROUP_PRIMARY_STATUS: Readonly<Record<string, string>> = {
  failed: 'failed',
  todo: 'pending',
  in_progress: 'in_progress',
  review: 'review',
  done: 'completed',
};

/**
 * 行内状态 chip 是否只是在重复组头？
 * true = 组头已经说明这个状态（例如「待办」里的 pending），行内不再重复同一个词。
 * 例外（返回 false → 显示 chip）：`in_progress` 组里的 `blocked`（要说明「等待依赖项完成 / 被暂停，等待恢复」）、
 * `closed` 组里的 rejected / cancelled / archived（状态各不相同）。
 */
export function isGroupPrimaryStatus(group: string, status: string): boolean {
  return GROUP_PRIMARY_STATUS[group] === status;
}

/** blocked 实体的最小形状（任务有 blockedBy 旧数据回退位；需求只有 blockedReason）。 */
export interface BlockedEntityShape {
  status: string;
  blockedReason?: 'deps' | 'hold' | 'workflow' | null;
  blockedBy?: readonly string[];
}

/**
 * blocked 行 / 卡的闭态 chip（带缘由）——任务与需求共用这一个写者。
 * 非 blocked 返回 null（调用方读各自的状态徽章表）。
 */
export function blockedChipFor(
  t: TFunction,
  entity: BlockedEntityShape,
): { label: string; cls: string } | null {
  if (entity.status !== 'blocked') return null;
  return taskStatusChip('blocked', t, blockedReasonOf(entity));
}
