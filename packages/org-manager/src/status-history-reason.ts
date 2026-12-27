/**
 * 历史时间线上「那一次为什么 blocked」的读取期推断（旧行回退）。
 *
 * `status_transitions.blocked_reason` 是新列：它之前的迁移行没有缘由。
 * 实体列（tasks / requirements.blocked_reason）只保存**当前**值 —— 离开 blocked
 * 即清空 —— 所以历史里的旧 blocked 节点在实体上查不到答案。
 *
 * 推断口径（与 `task-service.updateTaskStatus` 写入口径同源）：
 *  · 进入 blocked 的唯一三个写者各自留下可识别的退出原因：
 *    - 依赖引擎（`'deps'`）→ 退出原因以 `Dependency satisfied` / `Dependency recovered` 开头；
 *    - 工作流暂停（`'workflow'`）→ 退出原因以 `Workflow` 开头（auto-retry / resume）；
 *    - 其余进入 blocked 的路径（pauseTask、agent task_update、人工挂起）一律 `'hold'`
 *      —— 这正是写入口的默认值（`blockedReason ?? 'hold'`）。
 *  · 末行 = 当前状态：实体若仍 blocked，实体列就是事实，直接覆盖。
 *
 * 只改内存里的行，不回填数据库：口径变了（比如退出文案改了）读取方跟着变，
 * 不需要第二次迁移。
 */
export interface StatusHistoryRowLike {
  toStatus: string;
  reason: string | null;
  blockedReason?: string | null;
}

export type LegacyBlockedReason = 'deps' | 'hold' | 'workflow';

export function backfillLegacyBlockedReason(
  rows: StatusHistoryRowLike[],
  currentStatus: string | undefined,
  currentBlockedReason: string | null | undefined,
): void {
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.toStatus !== 'blocked' || row.blockedReason) continue;
    const exitReason = rows[i + 1]?.reason ?? '';
    if (/^Dependency (satisfied|recovered)/.test(exitReason)) row.blockedReason = 'deps';
    else if (/^Workflow/.test(exitReason)) row.blockedReason = 'workflow';
    else row.blockedReason = 'hold';
  }
  // 末行就是当前状态：实体仍 blocked 时，实体列是新列之后写入的事实，优先于推断。
  const last = rows[rows.length - 1];
  if (last && last.toStatus === 'blocked' && currentStatus === 'blocked' && currentBlockedReason) {
    last.blockedReason = currentBlockedReason;
  }
}