import { randomUUID } from 'node:crypto';
import type { Task, TaskStatus } from '@markus/shared';

/**
 * taskboard 增量 delta —— 契约与唯一 diff 引擎。
 *
 * 契约正文（事件名 / payload 形状 / 行删除语义 / 重连与失效兜底）是
 * `docs/architecture/taskboard-delta.md`；样本 fixture 是
 * `packages/org-manager/test/fixtures/taskboard-delta-v1.sample.json`。
 *
 * 这里只有三件事：
 *   1. 定义 `taskboard:delta` 的 payload 形状（v1）；
 *   2. 持有 `epoch` + 按 org 的 `seq`（板面修订号——`GET /api/taskboard` 会带上它，
 *      客户端据此判断「我手上的快照是哪个 seq 的」）；
 *   3. 快照 diff：把「当前默认 board（org 全量 + terminal 桶按默认上限截断）」与上次
 *      一致过的快照比较，得出 upserts / removals / counts。
 *
 * 为什么是**快照 diff** 而不是「每个写点各自拼一行发出去」：
 *   Task 的行状态有几十个写点（状态迁移、备注、子任务、交付物、排期、重试……），
 *   逐个手写 emit 必漏，漏一个就是「事件说改了、缓存没改」。快照 diff 把「行变了
 *   没有」的判定收在**一处**：写点只需说一声「这一行脏了」（`markBoardDirty`），
 *   发什么由这里按真实板面算。同一事实一个组装者。
 */

/**
 * 默认 terminal 桶上限（completed/failed/rejected/cancelled/archived 各截到最近 N 条）。
 *
 * 单一常量：`GET /api/taskboard` 的默认截断与 delta 引擎的「板面」必须是同一个数，
 * 否则 delta 描述的 board 与客户端 GET 到的 board 在桶边界上会差一行。
 */
export const DEFAULT_BOARD_TERMINAL_LIMIT = 100;

/**
 * `resync` 判据的整板字节下限：板面小于 64 KiB 时永远走 delta。
 *
 * 小板面上「改一行 ≈ 整板的一半」是常态 —— 那不是「变动太重」，只是板小。
 * 重拉小板也省不了什么，反而让客户端多一条分支；只有大板面上真正成片的改动
 * （变更行 > 整板一半）才值得让客户端整板重拉。
 */
export const BOARD_DELTA_RESYNC_MIN_BOARD_BYTES = 64 * 1024;

/** `GET /api/taskboard` 返回的板面修订号；客户端把它当作 delta 的起点 seq。 */
export interface TaskBoardRev {
  /** 服务端板面世代 —— 新进程 / 新 TaskService 实例即新值（客户端见到不同 epoch 必须整板重拉）。 */
  epoch: string;
  /** 该 org 的板面修订号：每发出一条 delta 就 +1（从 0 起）。 */
  seq: number;
}

/** `taskboard:delta` 的 payload（v1，冻结形状见 docs/architecture/taskboard-delta.md）。 */
export interface TaskBoardDeltaPayload {
  epoch: string;
  seq: number;
  /** 本条 delta 描述的 org（客户端只应用与自己板面同 org 的事件）。 */
  orgId: string;
  /** 新增或变更的行（完整行对象，形状与 `GET /api/taskboard` 的 board[*][*] 逐字段一致）。 */
  upserts: Task[];
  /** 已不在板面上的行 id（删除 / terminal 桶容量驱逐 / org 变化）。先删后插。 */
  removals: string[];
  /** 该 org 全量、按状态的权威计数（不受 terminal 截断影响，与 GET /api/taskboard 的 counts 同源）。 */
  counts: Record<TaskStatus, number>;
  /**
   * 为 true 时：本次变动不值得打补丁（变更行比整板还重），客户端**丢弃缓存整板重拉**。
   * 此时 upserts / removals 恒为空数组、counts 仍是权威值。
   */
  resync?: true;
}

/** 一行在快照里的表示：`id → 行的 JSON 文本`。比较用文本，发出去用实时对象。 */
type BoardSnapshot = Map<string, string>;

export class TaskBoardDeltaTracker {
  readonly epoch: string;
  /** orgId → 已发出的最大 seq（缺省 0）。 */
  private seqByOrg = new Map<string, number>();
  /** orgId → 上次与客户端一致过的板面快照（只含「默认 board」的行，即截断后的）。 */
  private snapshots = new Map<string, BoardSnapshot>();

  constructor(epoch: string = randomUUID()) {
    this.epoch = epoch;
  }

  hasSnapshot(orgId: string): boolean {
    return this.snapshots.has(orgId);
  }

  getRev(orgId: string): TaskBoardRev {
    return { epoch: this.epoch, seq: this.seqByOrg.get(orgId) ?? 0 };
  }

  /**
   * 播种快照（不发事件、不推 seq）。
   *
   * 用在两处：进程启动装载完 DB 之后；某 org 第一次被读到（`getBoardRev`）时。
   * 「先有快照再有 delta」是重连兜底的前提：否则首次 flush 会把整板当 upsert 发出去。
   */
  seed(orgId: string, rows: Iterable<Task>): void {
    const snap: BoardSnapshot = new Map();
    for (const row of rows) snap.set(row.id, JSON.stringify(row));
    this.snapshots.set(orgId, snap);
  }

  /**
   * 用当前板面与快照比较，返回下一条 delta 的 payload；无变化返回 null（不推 seq）。
   *
   * @param board  当前默认 board（`getTaskBoard(orgId, { terminalLimit: DEFAULT_BOARD_TERMINAL_LIMIT })` 的 board）
   * @param counts 同一查询的 counts（org 全量、按状态）
   */
  commit(
    orgId: string,
    board: Record<TaskStatus, Task[]>,
    counts: Record<TaskStatus, number>,
  ): TaskBoardDeltaPayload | null {
    const current: BoardSnapshot = new Map();
    const rowById = new Map<string, Task>();
    let boardBytes = 0;
    for (const status of Object.keys(board) as TaskStatus[]) {
      const rows = board[status] ?? [];
      for (const row of rows) {
        const json = JSON.stringify(row);
        current.set(row.id, json);
        rowById.set(row.id, row);
        boardBytes += json.length;
      }
    }

    const prev = this.snapshots.get(orgId);
    if (!prev) {
      // 还没有任何一致过的快照（没有任何客户端见过这块板）→ 播种，不发事件。
      this.snapshots.set(orgId, current);
      return null;
    }

    const upserts: Task[] = [];
    const removals: string[] = [];
    let upsertBytes = 0;
    for (const [id, json] of current) {
      if (prev.get(id) !== json) {
        const row = rowById.get(id)!;
        upserts.push(row);
        upsertBytes += json.length;
      }
    }
    for (const id of prev.keys()) {
      if (!current.has(id)) removals.push(id);
    }

    if (upserts.length === 0 && removals.length === 0) return null;

    const seq = (this.seqByOrg.get(orgId) ?? 0) + 1;
    this.seqByOrg.set(orgId, seq);
    this.snapshots.set(orgId, current);

    // 打补丁比整板重拉还贵时，明说 resync，不扔半张板。
    // 判据：大板面（≥ 64 KiB）上变更行字节 > 整板字节的一半；小板面永远走 delta。
    if (boardBytes >= BOARD_DELTA_RESYNC_MIN_BOARD_BYTES && upsertBytes * 2 > boardBytes) {
      return {
        epoch: this.epoch,
        seq,
        orgId,
        upserts: [],
        removals: [],
        counts,
        resync: true,
      };
    }

    return {
      epoch: this.epoch,
      seq,
      orgId,
      upserts,
      removals,
      counts,
    };
  }
}
