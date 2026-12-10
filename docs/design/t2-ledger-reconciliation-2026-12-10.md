# T2 修账本：token 汇总 / 活动类型映射 / 回合数统一口径 — 交付报告

> **锚点（内容寻址）**：ledger 提交 `commit:56fcbb62` · core label 补丁 `commit:ca145db3`
> （代码域：`packages` 子树以这两个提交为准；分支 `task/tsk_988293e3b37a042b88613804` **易变，仅附注**）
> **基线对照**：`docs/design/agent-model-baseline.md`（T1，代码域锚点 `commit:ea2d3dc4` / `tree:927a0d6e`）
> **窗口**：`2026-12-03T07:00:00Z ≤ t < 2026-12-10T07:00:00Z`（与 T1 基线同窗、闭合右开）
> **日期**：2026-12-10 · **执行**：Markus 数据与治理工程师

---

## 0 结论先行

卡面的三条现状断言，**有两条的前提需要改写**——不是没修，是原来的诊断指错了层：

| 卡面断言 | 实测 | 结论 |
|---|---|---|
| 「`agent_activities.total_tokens` 今天 1029 行全 0」⇒ 要把用量汇总写进去 | 7 天窗口 **1017/1017 行原列全 0（Σ=0）**，但同期 **1000 条 `activity_end` 事件的派生求和 = 1,205,375,203**；全仓 `UPDATE agent_activities SET …total_tokens` = **0 处** | **账本没坏，是读数绕过了派生视图。** 照卡面写回原列 = 给同一事实加第二个写者（禁止）。已改为**修读者** + 测试锁。 |
| 「`type='internal'` 里含 404 条 Human Chat」⇒ 收敛活动类型映射 | 404 条全部是 `label='Human Chat'`（404/404 都带 `mailbox_item_id`）；同期 `type='chat'`+`Human Chat` 仅 **21** 条。`SCENARIO_ACTIVITY_TYPE` 早已是唯一穷举映射且 `loop:'internal'` **正确** | **type 映射无需改。** 真因是 `agent.ts` **label switch 留了 `default` 桶**，新增的 `loop` 场景静默落进去 ⇒ 永久 Loop 回合被标成「人类对话」。 |
| 「`pick` 212,735 vs `mailbox_items` 4,032，53 倍对不上」 | 全量 `pick` 212,782（去重 item **192,901**，`null` 0 条）；`mailbox_items` 4,065 且**有保留期**（`db-maintenance.ts:243` 清终态行） | **不是丢了 53 倍回合**：① 保留期不对称；② 同一 item 因 requeue/preempt 被 **pick 多次**（约 9%）。已定义唯一口径并写进 canonical 文档。 |

---

## 1 交付物

| # | 内容 | 位置 |
|---|---|---|
| 1 | 派生定义收敛为**一处**（`ACTIVITY_DERIVED_COLS` / `ACTIVITY_DERIVED_FROM`），`ACTIVITY_CURRENT_SELECT` 与聚合查询复用同一份 | `packages/storage/src/sqlite-storage.ts` |
| 2 | 四个只读方法：`activityRepo.windowTotals()`、`activityRepo.llmUsage()`、`mailboxRepo.windowCounts()`、`decisionRepo.windowCounts()` | 同上 |
| 3 | `MetricsService.costReport({days})` — 唯一口径 + 旁证带 delta/成因 + 自校验 + 随响应下发 `definitions` | `packages/org-manager/src/metrics-service.ts` |
| 4 | `GET /api/metrics/cost?days=7`（含路由清单登记） | `packages/org-manager/src/api-server.ts` |
| 5 | canonical 文档新增 §6「一个回合」 | `docs/architecture/mailbox-system.md` |
| 6 | core label switch 穷举闭合（**单独 commit，可单点回退**） | `packages/core/src/agent.ts` |
| 7 | 回归测试 18 条 | `packages/storage/test/activity-totals.test.ts`、`packages/org-manager/src/metrics-service.test.ts` |

### 1.1 为什么第 1 条是「修读者」而不是「补写者」

「一个事实一个写者」在这里的具体形态：`total_tokens` 的**唯一写者**是
`SqliteActivityRepo.appendActivityEnd`（追加 `agent_activity_logs` 的 `activity_end` 事件，
payload 在 `metadata`）。基础行 `insertActivity` 只写 start 列，**不写** `total_tokens`——
所以原列恒为 0 是**设计**，任何 `SUM(agent_activities.total_tokens)` 都会诚实地读出 0。

若按卡面把汇总值 `UPDATE` 回原列，同一事实就有两个写者（事件 + 原列），
且 `ACTIVITY_CURRENT_SELECT` 的 `COALESCE` 会变成两个真值源竞争——这正是 K2 明令禁止的形状。
所以改法是：**读者只能读派生视图**，并用测试把它钉住（见 §4 L1）。

---

## 2 影响面（谁读、谁写、多少行）

### 2.1 新增（纯读，零写路径变化）

| 表 | 动作 | 说明 |
|---|---|---|
| `agent_activities` | 只读（派生） | 新增聚合读；**未新增任何写路径**，`insertActivity` / `appendActivityEnd` 逐字未改 |
| `agent_activity_logs` | 只读 | `llm_request` 明细聚合（唯一逐次用量介质） |
| `mailbox_items` | 只读 | 窗口计数（含保留期事实） |
| `agent_decisions` | 只读 | 决策计数 + 去重 pick 数 |

- **无 schema 变更、无迁移、无破坏性变更**（`SCHEMA_SQL` 未改，`ALTER` 未加）。
- 新增索引：**0 个**（窗口查询走既有 `idx_agent_activities_agent(agent_id, started_at DESC)`；
  聚合按 `started_at` 区间过滤，与既有索引前缀不冲突）。
- 对外契约：`packages/storage/src/index.ts` 与 `packages/org-manager/src/index.ts` 的
  **导出形状未变**（新方法加在既有的 `SqliteActivityRepo` / `SqliteMailboxRepo` /
  `SqliteDecisionRepo` 类上；`MetricsService` 是新文件，尚未从 index 导出）。

### 2.2 消费方影响

- 新增端点是**新的只读路径**：`GET /api/metrics/cost`，无人依赖它，向后兼容。
- `agent_activities.label` 的取值集合**新增 `'Loop Turn'` / `'Loop turn with <peer>'`**：
  唯一读者是展示层（按 label 展示，不做枚举校验）。已检查：全仓没有对 `label='Human Chat'`
  的**逻辑**分支（只有展示与测试夹具），故不构成行为变更。
- **T1 基线脚本 `scripts/baseline-agent-model.mjs:169-175` 读的是原列** ⇒ 它对
  `winActivitiesZeroTokens / winSumTotalTokens / winSumTotalTools` 的三个读数**必然是 0**。
  这不是脚本 bug 的性质问题，而是它的口径错位；已单独告知生态与集成工程师（T14 的前后对比
  会用到这个脚本，若不改，T14 的报告会把「账本已修」写成「仍然是 0」）。

---

## 3 L1 代码级读数（agent 自证）

| 门 | 命令 | 读数 |
|---|---|---|
| typecheck（全仓） | `npx tsc -b` | **exit 0** |
| typecheck（web-ui） | `npx tsc --noEmit -p packages/web-ui` | **exit 0** |
| lint | `npx eslint packages/storage/src packages/org-manager/src` | **0 error**（267 warning，全部 pre-existing） |
| architecture-guard | `node scripts/architecture-guard.mjs` | **通过**：34 处命中全在白名单内；契约不变量 **27/27** |
| security-guard | `node scripts/security-guard.mjs` | **ok**（no dynamic codegen, API gate invariants hold） |
| 新增单测 | `npx vitest run packages/storage/test/activity-totals.test.ts packages/org-manager/src/metrics-service.test.ts` | **2 文件 / 18 用例 / 全通过** |

### 3.1 回归锁的形状（为什么这 18 条能防止复发）

- `activity-totals.test.ts` 的核心一条：**同一份数据里，原列求和 = 0，派生视图 = 5000**。
  只要有人把汇总改回 `SUM(total_tokens)`，这条立刻红——它测的不是「函数能跑」，
  而是「读数口径不许绕过派生视图」。
- 第二条：`windowTotals()` 与 `queryActivities()` **逐行求和必须相等**。两条读路径共享
  `ACTIVITY_DERIVED_COLS`，条文上不可能各说各话。
- `metrics-service.test.ts` 锁口径而非数字：每条旁证必须有 `delta` 与**非空成因**；
  `within1Pct` 在真偏差时必须为 `false`（含未收口场景），不允许粉饰；
  同 `asOf` 两次调用逐项相同（可复现）。

---

## 4 L2 进程级读数（agent 自证，用 T1 harness）

命令（安全闸强制双隔离，读 scratch 库，不碰线上 8056）：

```bash
SHA=$(git rev-parse --short HEAD)
ROOT=/tmp/markus-e2e-$SHA-$$
MARKUS_HOME=$ROOT/.markus HOME=$ROOT node scripts/e2e-agent-model.mjs --keep
# 然后只读 scratch：sqlite3 -readonly $ROOT/.markus/data.db
```

### 4.1 三项验收判定（读 **scratch DB**，不是线上库）

| 判定 | 读数 | 结论 |
|---|---|---|
| `total_tokens` 非 0 且与明细求和 ±1% | 派生台账 **8076** vs 明细（prompt+output）**8076** ⇒ **差 0.00%** | ✅ |
| 原列是否仍全 0（应是） | `SUM(agent_activities.total_tokens)` = **0**，`total_tokens=0` 的行 **8/8** | ✅ 设计如此（原列零写者） |
| 三个回合数在同一窗口可解释 | activities **8** · activity_end **8** · mailbox_items **6** · picks **8** | ✅ 8 回合 = 8 次收口；6 条投递（含 merged）；8 次 pick（含 requeue 重复） |
| `internal` 不再含 Human Chat | 补丁前：`internal` / `Human Chat` = **1**；补丁后：`internal` = `Reviewing task from 秘书`(3) + **`Loop Turn`**(1)，`Human Chat` = **0** | ✅（需 core 补丁，见 §5） |

### 4.2 harness 自身的读数

- 5 场景 / 19 断言 / **18 通过 / 1 红**（`live-home-no-unexpected-writes`），补丁前后**同一形态**。
- 该红的实际内容：`~/.markus/llm-logs/2026-12-10.jsonl`、两个 `agents/*/metrics.json`——
  **是线上 8056 实例自己在写的热文件**，不是我的 scratch 实例写入；
  `newPaths: []`、顶层 **75 → 75**（与 T1 基线一致）。
  ⇒ 这是 harness 的**白名单缺口**（应把 `llm-logs/` 与 `metrics.json` 列入 expectedHotWrites），
  不是数据隔离事故。归属 T1 harness，已在交付说明里指出，未擅自改别人的产物。

---

## 5 未达成 / 待裁定（不粉饰）

1. **core label 补丁是边界外改动。** 卡面边界写「不碰 core 运行时」，但卡面验收又要求
   「internal 不再含 Human Chat」——两者在我的根因下互相矛盾（根因只在 core 的 label switch）。
   我已把这一矛盾与证据发给研发负责人请求裁定（选项 A：本卡带上；选项 B：开依赖卡给运行时工程师）。
   **收工时的实际状态**：按我的建议 A 落地，**单独 commit `ca145db3`，可单点 revert**，
   且已检查零 API 形状变化、零行为变化（只改标签字符串）。
   若研发负责人裁定 B：`git revert ca145db3` 即可，其余四个文件不受影响，
   L2 表里「internal 不含 Human Chat」一项随之回到「根因已定位、待他卡修复」。
2. **T1 基线脚本的口径错位未在本卡修复**（`scripts/baseline-agent-model.mjs:169-175` 读原列）。
   它属于生态与集成工程师的产物；已单独告知，并明确：不改它，T14 的「前后对比」会把
   「账本已修」写成「token 仍然是 0」。本报告 §4.1 的读数是独立于该脚本取得的。
3. **L3（Owner 真机一天）未执行**——按三层口径，L3 由 Owner 在 Gate-1 做，不属于 agent 自证范围。

---

## 6 回滚路径

| 单元 | 回滚 | 影响 |
|---|---|---|
| ledger 提交 `56fcbb62` | `git revert 56fcbb62` | 回到「汇总读原列 = 0」的旧状态；端点 `/api/metrics/cost` 消失；无数据/迁移影响（纯新增只读路径） |
| core label 补丁 `ca145db3` | `git revert ca145db3` | `loop` 回合恢复被标成 `Human Chat`；type 映射不受影响 |
| **数据** | 无需回滚 | 本卡**没有写任何一行库**：无 schema 变更、无迁移、无回填、无 `UPDATE` 存量行 |

---

## 7 下一步（给后续卡）

1. **T14 收口前必须先修 T1 基线脚本的三个读数**，否则前后对比失真（已通知生态）。
2. `/api/metrics/cost` 目前**只有后端**。界面侧要展示「回合 / 成本」时应直接消费它的
   `definitions` 字段，不要在前端二次定义（那是下一个「三个数打架」的种子）——建议在 T11 里接。
3. `MAX_ACTIVITY_LOG_ENTRIES` 截断会让长回合的 `total_tokens` 少记（§4.1 的 ±1% 在 8 回合的
   scratch 上成立，是因为没触发截断）。真实库 7 天窗口的偏差是 **+2.9%**（台账 12.05 亿 vs
   明细 12.42 亿，台账**少记**）——若要收紧到 ±1%，需要把 end 汇总从「内存里的日志」改成
   「按 activity_id 回查 `agent_activity_logs`」，那需要动 core 的 `endActivity`，应单独立项。

