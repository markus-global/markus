# taskboard 增量 delta（v1）—— `taskboard:delta`

> **Single authority.** 本文件是 `taskboard:delta` 契约的唯一权威：事件名、payload 形状、
> 行删除语义、重连与失效兜底、服务端 emit 实现。样本 fixture：
> `packages/org-manager/test/fixtures/taskboard-delta-v1.sample.json`；
> 实现：`packages/org-manager/src/taskboard-delta.ts`（diff 引擎）+ `task-service.ts`（唯一组装点）。
> 客户端现成任务板若与本文件冲突，以本文件为准。

## 1. 为什么

实测基线（dev 8057，187 项目 / 211 board 行）：`GET /api/taskboard` 的 payload = **2.15 MB**。
现状是每条 `task:update` / `task:create` 都触发前端 `invalidateApiCache('/taskboard')`
+ 防抖后**全量重拉** 2.15 MB —— 一次状态迁移（几百字节的事实变化）搬 2.15 MB。

`taskboard:delta` 改成：WS 事件**携带变更行**（新增/变更的行对象 + 离板行 id），
客户端按行 patch，只有在对不上（断线、缺口、世代变化、变动比整板还重）时才整板重拉。

## 2. 唯一组装者

```
写点（createTask / updateTaskStatus / updateTask / addTaskNote / subtask* / schedule* / …）
   │  markBoardDirty(orgId)            ← 只说「这行脏了」，不拼 payload
   ▼  (queueMicrotask 合并同一调用树)
TaskService.flushBoardDeltas()          ← 唯一组装点
   │  当前默认板面  vs  上次一致过的快照   （TaskBoardDeltaTracker.commit）
   ▼  有变化才推 seq
WSBroadcaster.broadcast({ type: 'taskboard:delta', payload, timestamp })
```

**为什么是快照 diff，而不是每个写点各自拼一行发出去**：Task 的行字段有几十个写点（状态迁移、
备注、子任务、交付物、排期、重试……），逐个手写 emit 必漏；漏一个就是「事件说改了、缓存没改」。
快照 diff 把「行变了没有」的判定收在**一处**：写点只报脏，发什么由这里按真实板面算。

## 3. 事件

信封与其它 WS 事件一致：`{ type, payload, timestamp }`；**不做**服务端合并
（区别于 `COALESCE_EVENT_TYPES` 里的 agent 事件；每条 delta 有自己的 `seq`，合并不允许）。

### Contract: `taskboard:delta` v1

```json
{
  "type": "taskboard:delta",
  "payload": {
    "epoch": "b0e1c2d3-0000-4000-8000-000000000001",
    "seq": 42,
    "orgId": "default",
    "upserts": [
      {
        "id": "tsk_example000000000000000001",
        "orgId": "default",
        "title": "示例任务",
        "description": "",
        "status": "in_progress",
        "priority": "medium",
        "assignedAgentId": "agt_example000000000000000001",
        "reviewerId": "agt_example000000000000000002",
        "subtasks": [],
        "executionRound": 1,
        "createdAt": "2026-12-26T15:00:00.000Z",
        "updatedAt": "2026-12-26T15:01:00.000Z"
      }
    ],
    "removals": [
      "tsk_example000000000000000099"
    ],
    "counts": {
      "pending": 3,
      "in_progress": 2,
      "blocked": 0,
      "review": 1,
      "completed": 10,
      "failed": 0,
      "rejected": 0,
      "cancelled": 1,
      "archived": 4
    }
  },
  "timestamp": "2026-12-26T15:01:00.000Z"
}
```

字段（v1 冻结；`resync` 缺席 = 普通 delta）：

| 字段 | 类型 | 语义 |
|---|---|---|
| `epoch` | string | 板面世代。`TaskService` 实例创建时生成；**进程重启 / 实例重建即变化**。客户端见到不同 epoch ⇒ 整板重拉 |
| `seq` | number | **按 org** 的板面修订号，从 1 起逐条 +1。无变化不发事件、不推 seq |
| `orgId` | string | 本条 delta 描述的 org。客户端只应用与自己板面同 `orgId` 的事件（不推本地 seq） |
| `upserts` | `Task[]` | 新增 / 变更的行，**完整行对象**，与 `GET /api/taskboard` 的 `board[*][*]` 逐字段一致（同源 `getTaskBoard`） |
| `removals` | `string[]` | 已不在默认板面上的行 id（删除 / terminal 桶容量驱逐 / org 变化） |
| `counts` | `Record<TaskStatus, number>` | 该 org 全量、按状态的权威计数，与 `GET /api/taskboard` 的 `counts` 同源（不受 terminal 截断影响）；客户端**整体替换** |
| `resync` | `true`（可选） | 见 §4。出现时 `upserts` / `removals` 恒为空数组、`counts` 仍权威；客户端**丢弃缓存整板重拉** |

### `GET /api/taskboard` 的 `boardRev`（additive）

响应**追加**一个字段（既有字段不动）：

```json
{ "board": { "pending": [], "…": [] }, "counts": { "pending": 0, "…": 0 }, "boardRev": { "epoch": "…", "seq": 42 } }
```

`boardRev.seq` = 这次快照**已经包含**的最大 seq：客户端把本地 seq 设为它，下一条
`seq = boardRev.seq + 1` 的 delta 正好接上。`boardRev` 与 `board` 在同一同步块内取得，
是同一时刻的状态（不存在「快照比 seq 新 / 旧一条」的缝）。

## 4. 行语义

- **身份 = `task.id`**。整块板面里同一 id 只能出现一次（恰在一个 status 桶里）。
- **状态迁移不是删除**：行以新 `status` 出现在 `upserts`；客户端按 id 从所有桶摘掉旧行、再插进
  `board[row.status]`。行在桶内的顺序**不是契约**（服务端桶序是实现细节；前端按自己的排序渲染）。
- **`removals` 何时出现**（「行已不在默认板面上」）：
  1. **terminal 桶容量驱逐**：terminal 桶（completed / failed / rejected / cancelled / archived）
     按 `updatedAt` 倒序截到 `DEFAULT_BOARD_TERMINAL_LIMIT`（=100）；新行挤进 top-100、
     旧行被挤出时，被挤出者出现在 `removals`（与它被挤进时的 `upserts` 同一条事件里）。
  2. **硬删除**：目前 `DELETE /api/tasks/:id` 被拒（400，只允许 cancel / archive 保留审计），
     该路径不存在；契约保留此语义，未来若出现硬删除，被删行 id 走 `removals`。
  3. **org 变化**：行离开该 org 的板面。
- **应用次序：先 `removals`，后 `upserts`**。同一 id 不会同时出现在两者中。
- **`counts` 整体替换**（不是增量加减）。

### 客户端 patch 参考实现（逐字照此实现即与契约一致）

```ts
function applyTaskBoardDelta(
  board: Record<string, TaskInfo[]>,
  delta: TaskBoardDeltaPayload,
): Record<string, TaskInfo[]> {
  const drop = (id: string) => {
    for (const rows of Object.values(board)) {
      const i = rows.findIndex(r => r.id === id);
      if (i >= 0) rows.splice(i, 1);
    }
  };
  for (const id of delta.removals) drop(id);
  for (const row of delta.upserts) {
    drop(row.id);
    (board[row.status] ??= []).push(row);
  }
  return board;
}
```

## 5. 重连与失效兜底（客户端决策表）

| 本地状态 | 收到 | 动作 |
|---|---|---|
| 没有本地板面 | 任意 | 忽略（下一次整板 GET 会带回 `boardRev`） |
| `payload.orgId !== 本地板面的 orgId` | 任意 | 忽略（**不推本地 seq**） |
| `payload.epoch !== 本地 epoch` | 任意 | 整板重拉（服务端重启 / 实例重建） |
| `payload.seq <= 本地 seq` | 任意 | 忽略（本地快照已包含） |
| `payload.seq === 本地 seq + 1` 且 `resync === true` | — | 整板重拉（用响应里的 `boardRev` 重置 epoch/seq） |
| `payload.seq === 本地 seq + 1` | 普通 delta | 应用 patch（§4）；`counts = payload.counts`；本地 `seq = payload.seq` |
| `payload.seq > 本地 seq + 1` | 任意 | **缺口**（丢了事件）→ 整板重拉 |
| WS 重连（收到 `connected`） | — | 整板重拉（断线期间的 delta 已丢） |
| 整板 GET 返回 | — | 本地 `epoch/seq := boardRev.epoch/seq` |

**`resync` 判据（服务端，确定性）**：整板 ≥ 64 KiB（`BOARD_DELTA_RESYNC_MIN_BOARD_BYTES`）
**且**变更行的序列化字节 **> 整板字节的 50%** 时发 `resync: true`（打补丁比整板重拉还贵）。
小板面（< 64 KiB）永远走 delta —— 板上只有两三行时「改一行 ≈ 整板一半」只是板小，
重拉也省不了什么，反而让客户端多一条分支。
`resync` 仍推 `seq`（+1），且快照已更新为新板面 —— 客户端重拉拿到的 `boardRev.seq`
就是这条 `resync` 的 seq，reset 后与后续 delta 无缝续上。

### 范围（v1 适用面）

- **只对「未过滤的默认 org 板」成立**：客户端 GET `/api/taskboard` 不带 `projectId`、
  不带 `terminalLimit`、`full !== '1'`（即与 `boardRev` 同源的那张默认板）。
- 带任何上述查询参数的板面（如项目视图）、`GET /api/taskboard/summary`、requirements /
  milestones 等其它实体：**v1 不发 delta、客户端不 patch**（沿用 `task:update` 全量重拉路径）。
- `task:update` / `task:create` **继续存在**（详情面板、通知、桌面桥在用），不因本契约改变；
  板面状态以 `taskboard:delta` 为准。

## 6. 服务端 emit 实现

| 位置 | 职责 |
|---|---|
| `packages/org-manager/src/taskboard-delta.ts` | 契约类型（`TaskBoardDeltaPayload` / `TaskBoardRev`）、`DEFAULT_BOARD_TERMINAL_LIMIT`（唯一常量，GET 的默认截断与 delta 板面共用）、`TaskBoardDeltaTracker`（epoch / 按 org seq / 快照 diff / resync 判据） |
| `task-service.ts` — `markBoardDirty(orgId)` | 写点报脏；`queueMicrotask` 合并同一调用树 → 一次 flush |
| `task-service.ts` — `flushBoardDeltas()` | **唯一组装点**：`getTaskBoard(orgId, {terminalLimit: DEFAULT_BOARD_TERMINAL_LIMIT})` → `tracker.commit` → 有 payload 才 `ws.broadcast({type:'taskboard:delta'})` |
| `task-service.ts` — `getBoardRev(orgId)` | 首次调用播种快照；返回 `{epoch, seq}` |
| `routes/tasks.ts` — `GET /api/taskboard` | 响应追加 `boardRev` |

**报脏（`markBoardDirty`）的写点清单**（= Task 行字段的全部写入口）：

`createTask`、`updateTaskStatus`（全部状态迁移的唯一写者，顺带覆盖 `submitForReview` /
`requestRevision` / `acceptTask` / `approveTask` / `pause*/resume*` / `cancel*/archive*` /
依赖引擎迁移 / 超时回收等）、`assignTask`、`updateTask`、`addTaskNote`、`addSubtask` /
`completeSubtask` / `cancelSubtask` / `deleteSubtask`、`updateScheduleConfig`、
`appendDependencyNote`、`retryTaskFresh`、`resetTaskForRerun`、`migrateBranchToCompletionSummary`。

> `retryTaskFresh` / `resetTaskForRerun` 显式报脏：状态未变时 `updateTaskStatus` 是 no-op，
> 但 `executionRound` / `notes` / `result` 已改，行确实变了 —— 「不算迁移」≠「没有改动」。

**快照播种**（不发事件、不推 seq）：`loadFromDB` 末尾（**reconcile 之后**——第一条 delta
必须相对客户端真能拉到的板面）与 `getBoardRev` 首次调用。已有快照时不覆盖（reload 由下一次
flush 的 diff 兜住，变动够大自动走 `resync`）。

**板面定义**（delta 描述的 board）= `getTaskBoard(orgId, { terminalLimit: DEFAULT_BOARD_TERMINAL_LIMIT })`
的 `board`；`counts` 取同一调用的 `counts`。

## 7. 验证

| 主张 | 证明 |
|---|---|
| 事件形状 = 样本（逐字段）且文档内嵌同一样本（防漂移） | `packages/org-manager/test/taskboard-delta.test.ts` — `sample drift guard` |
| 行变更 → 恰好一条 delta，`seq` 逐条 +1；`upserts[0]` 与 GET 板面对应行逐字段相等 | 同文件 — service 集成段 |
| 无变化不发事件、不推 seq | 同文件 — 同状态 no-op / 重复 flush |
| 状态迁移 = upsert（不产生 removal）；terminal 容量驱逐 = removal | 同文件 — 纯 tracker 段 + 服务集成段（101 行挤占 100 上限） |
| 报脏覆盖面：`addTaskNote` / subtask（历史上**没有** WS 事件的写点）也发 delta | 同文件 |
| 客户端按 §4 patch 后的板面 = 重新 GET 的板面（逐字段） | 同文件 — replay 段 |
| `resync`：改动行 > 整板一半 → `resync:true`，upserts/removals 为空，seq 仍 +1 | 同文件 |
| `GET /api/taskboard` 带 `boardRev`；事件后 `seq` 前进 | 同文件 |
| `epoch` 随实例重建而变；`seq` 按 org 独立 | 同文件 — 纯 tracker 段 |
| 实测读数：delta payload vs 全量 board | 2026-12-26 真实 `~/.markus/data.db`（1918 任务 → 默认板 217 行，terminal 截断后）：全量 `GET /api/taskboard` = **3,253,338 B**；单行改动 delta = **2,896 B**（payload 2,820 B，1 upsert / 0 removal / seq 1）；状态迁移 delta = **2,896 B**（seq 2）。比值 **0.089%**（约 1/1123）。探针脚本与命令见卡 `tsk_ae26a3ee7570c4bb85d6c4b1` 交付报告 |

## 8. 变更纪律（以后要改这张契约先读这里）

- 加/改 **payload 字段**或 **行删除语义** = 契约变更：先改本文件 + fixture 样本 + 测试，
  并通知消费方（`packages/web-ui` taskboard）。
- 给 Task 行加**新的、会出现在 board 上的字段**：`getTaskBoard` 与 upserts 同源，自动带上；
  无需改本契约。
- 加新的 **Task 行写入口**：在写点调 `markBoardDirty(task.orgId)`；漏了 = 板面缓存不刷新
  （测试里 `addTaskNote` / subtask 两处就是锚——它们曾经是没有 WS 事件的写点）。
- **不要**在写点直接拼 `taskboard:delta` payload，也不要在客户端重算 `counts` 之外的派生
  —— 组装者只有一个（`flushBoardDeltas` / `TaskBoardDeltaTracker.commit`）。
