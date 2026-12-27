/**
 * taskboard:delta 的前端应用层（契约 = docs/architecture/taskboard-delta.md，
 * 样本 = packages/org-manager/test/fixtures/taskboard-delta-v1.sample.json）。
 *
 * 后端（PR #604）负责唯一组装点：写点报脏 → 快照 diff → 广播 `taskboard:delta`。
 * 本模块只做两件事，都是纯函数：
 *   1. `decideDeltaAction` —— 契约 §5 决策表（epoch / orgId / seq / resync / 缺口）；
 *   2. `applyTaskBoardDelta` —— 契约 §4 行语义（先 removals 后 upserts、状态迁移换桶、
 *      counts 由调用方整体替换）。未触及的行保持对象引用 ⇒ memo 卡片跳过重渲。
 *
 * 不在前端重算 counts 之外的派生（契约 §8：组装者只有一个）。
 */

/** 客户端持有的板面所属 org —— GET /api/taskboard 的服务端默认 org（routes/tasks.ts）。 */
export const DEFAULT_BOARD_ORG_ID = 'default';

/** `taskboard:delta` 的 payload（v1 冻结形状；与后端 taskboard-delta.ts 对齐）。 */
export interface TaskBoardDeltaPayload<T = Record<string, unknown>> {
  epoch: string;
  seq: number;
  orgId: string;
  upserts: T[];
  removals: string[];
  counts: Record<string, number>;
  resync?: true;
}

/** 本地板面修订号（来自 GET /api/taskboard 的 boardRev；与后端 TaskBoardRev 同名同形）。 */
export interface TaskBoardRev {
  epoch: string;
  seq: number;
}

/** 决策表输出：apply = 打补丁；resync = 整板重拉；ignore = 什么都不做。 */
export type DeltaAction = 'apply' | 'resync' | 'ignore';

/**
 * 契约 §5 客户端决策表（逐行对应）：
 *
 * | 本地状态 | 收到 | 动作 |
 * |---|---|---|
 * | 没有本地板面（rev = null） | 任意 | ignore（下一次整板 GET 会带回 boardRev） |
 * | payload.orgId !== 本地板面 org | 任意 | ignore（不推本地 seq） |
 * | payload.epoch !== 本地 epoch | 任意 | resync（服务端重启 / 实例重建） |
 * | payload.seq <= 本地 seq | 任意 | ignore（本地快照已包含） |
 * | seq === 本地 seq + 1 且 resync === true | — | resync（丢弃缓存整板重拉） |
 * | seq === 本地 seq + 1 | 普通 delta | apply |
 * | seq > 本地 seq + 1 | 任意 | resync（缺口，丢了事件） |
 */
export function decideDeltaAction(
  local: TaskBoardRev | null,
  boardOrgId: string,
  payload: Pick<TaskBoardDeltaPayload, 'epoch' | 'seq' | 'orgId' | 'resync'>,
): DeltaAction {
  if (!local) return 'ignore';
  if (payload.orgId !== boardOrgId) return 'ignore';
  if (payload.epoch !== local.epoch) return 'resync';
  if (payload.seq <= local.seq) return 'ignore';
  if (payload.seq === local.seq + 1 && payload.resync === true) return 'resync';
  if (payload.seq === local.seq + 1) return 'apply';
  return 'resync'; // 缺口
}

/**
 * 契约 §4 行语义：
 * - 身份 = `task.id`；先应用 `removals`，后 `upserts`（同一 id 不会同时出现）；
 * - 状态迁移不是删除：行以新 status 出现在 upserts ⇒ 从所有桶摘掉旧行、插进新桶；
 * - 桶内顺序不是契约；未触及的行**复用对象引用**（memo 生效的前提）。
 */
export function applyTaskBoardDelta<T extends { id: string; status: string }>(
  board: Record<string, T[]>,
  upserts: T[],
  removals: string[],
): Record<string, T[]> {
  const out: Record<string, T[]> = {};
  for (const [status, rows] of Object.entries(board)) out[status] = [...rows];
  const drop = (id: string) => {
    for (const rows of Object.values(out)) {
      const i = rows.findIndex(r => r.id === id);
      if (i >= 0) rows.splice(i, 1);
    }
  };
  for (const id of removals) drop(id);
  for (const row of upserts) {
    drop(row.id);
    (out[row.status] ??= []).push(row);
  }
  return out;
}