/**
 * requirement gate — the SINGLE decision point for "may a task be created under
 * this requirement?".
 *
 * 规则（唯一判据，别处不得再写一份）：
 *   - 只有 `in_progress`（需求被人批准后的 active 状态）放行；
 *   - 其余任何状态（pending / review / completed / rejected / cancelled /
 *     archived / blocked / failed / 未知值）一律拒绝。
 *
 * 状态枚举来源（可见源）：
 *   `packages/org-manager/src/requirement-service.ts`：
 *     - 批准动作 `approveRequirement`：pending → in_progress
 *     - `RequirementService.VALID_STATUSES` 是更宽的集合；
 *     - 实际库中 `requirements.status` 取值 = pending | in_progress | review |
 *       completed | rejected | cancelled | archived。
 *   `in_progress` 是唯一「已批准且仍在办」的状态；`pending` 尚未获批准，
 *   `review` 已提交完工提案，其余都是终态 —— 都不能在其下建卡。
 *
 * 事故（2026-12-24，req_971408ba33399b0d9fa5c256 → 孤儿卡 tsk_5e3287548382525986f92b35）：
 * 需求在 in_progress→cancelled 之后，被批准唤起的需求会话仍调用 task_create，
 * 该工具直接 `ctx.createTask(...)`，全程没有校验 requirement 状态，于是建出了
 * 一张挂在 cancelled 需求下的孤儿卡。所有建卡出口必须过这里。
 */
export const REQUIREMENT_STATUSES_ALLOWING_TASK_CREATION: ReadonlySet<string> = new Set([
  'in_progress',
]);

export function isRequirementActiveForTaskCreation(status: string | null | undefined): boolean {
  return typeof status === 'string' && REQUIREMENT_STATUSES_ALLOWING_TASK_CREATION.has(status);
}
