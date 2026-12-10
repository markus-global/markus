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
- `agent_activities.label` 的取值集合**新增常量串 `'Autonomous Loop'`**（loop 回合；已按研发负责人
  裁定命名，**不是** `'Internal Operation'`、也不是 `'Loop Turn'`；实现为 `loop: () => 'Autonomous Loop'`，
  不带 peerName 变体 —— 有 peer / 无 peer 都产出同一个串，测试两条断言各点亮一次）：
  唯一读者是展示层（按 label 展示，不做枚举校验）。已检查：全仓没有对 `label='Human Chat'`
  的**逻辑**分支（只有展示与测试夹具）。
  **这是消费方可见的变化**（`Home.tsx` 的 `localizeActivityLabel` 未命中直接回退原文、
  `AgentProfile` 原样渲染、`reviewActivities.ts:46` 用 `/^(Reviewing task from\b|Task Review$)/`
  判定）⇒ loop 行的展示文案由 `'Human Chat'` 变为 `'Autonomous Loop'`，其余 12 条逐字不变。
  本节先前写的「不构成行为变更」是错的，已按此更正。
- **T1 基线脚本 `scripts/baseline-agent-model.mjs` 的口径错位，本卡已修**（原 `:169-175` 直读
  `agent_activities.total_tokens` 原列 ⇒ `winActivitiesZeroTokens / winSumTotalTokens /
  winSumTotalTools` 三个读数**结构上恒 0**）。修法与 storage 同源：改用派生 JOIN（最新
  `activity_end` 的 `$.totalTokens`，COALESCE 回原列），并按复核裁定拆键（见 §4.1）。
  **本卡不修它的后果**：T14 的前后对比会把「账本已修」写成「token 仍然是 0」。
  归属：该文件仍由数据与治理工程师单写者收口（研发负责人 2026-12-10 裁定），生态工程师
  的改动撤回、需要时 cherry-pick 本卡的笔。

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
| `internal` 不再含 Human Chat | 探针 DB（scratch，全部行都是改动后新行）：`internal` = `Autonomous Loop`(1) + `Reviewing task from 秘书`(3)，**`Human Chat` = 0** | ✅（需 core 补丁，见 §5/§8） |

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
2. **T1 基线脚本的口径错位——已在本卡修复**（原 `scripts/baseline-agent-model.mjs:169-175` 读
   `agent_activities.total_tokens` 原列 ⇒ 三个读数结构性恒 0）。修法：派生 JOIN + 拆键 +
   `baselineVersion`/`metricSemantics`（见 §4.1 与 §4.2）。
   **先前这里写「未在本卡修复」，是报告与分支自相矛盾的残留**（同一分支的 `61dafac1` 已改该文件），
   已按实测更正。剩余未达成项：`scripts/e2e-agent-model.mjs` 的热文件护栏由生态工程师做（他不碰本文件）。
3. **L3（Owner 真机一天）未执行**——按三层口径，L3 由 Owner 在 Gate-1 做，不属于 agent 自证范围。

4. **两条已登记债务（不本卡修，卡主登记；判断权在运行时工程师）**
   - `chat` / `group_chat` / `peer_query` / `task_execution` 四条共用人类 DM 的标签 ⇒ 在
     `agent_activities` 里**不可分**。要按 scenario 出成本报表时，与本表同批拆开（需要先定
     「这四条各自的用户可见文案」，属产品口径，不是纯技术改动）。
   - `heartbeat` 的三态（Daily Report / Memory Flush / 兜底）靠 `userMessage.includes(...)`
     从**提示词正文**反推（R3：语义从文本反解）。正解是让产出点在消息里带一个结构化字段
     （如 `extra.heartbeatKind`），label 表读字段而不读正文 —— 那要动 core 的构造处，另立卡。

5. **（已闭合，留作口径更正记录）`'Loop Turn'` 残留核查**：全仓 **0 处 label 值残留**；非值引用**按位置列，不写总数**——
   - `packages/core/src/session-workspace.ts:21` 的英文 docstring（`single permanent Loop turn`，描述 forever-loop 机制，自然语言）；
   - `packages/org-manager/src/metrics-service.test.ts:76` 的夹具注释（说明夹具串为何必须用真实产出串）；
   - 本报告 §2.2 的负向裁定说明（「不是 `'Internal Operation'`、也不是 `'Loop Turn'`」，应保留）。

   **为什么不写总数**：这类句子是**自指**的 —— 它本身包含被数的字面量，写下「3 处」之后再 `git grep` 复算必然多出本节这几行（上一轮写「只剩一处」已被推翻，本轮若写「3 处」同样会被下一次 grep 推翻）。
   通例：**凡「声明全局计数的句子」，要么显式排除自身（「除本节外」），要么只列位置不写数。**

---

## 6 回滚路径

| 单元 | 回滚 | 影响 |
|---|---|---|
| ledger 提交 `56fcbb62` | `git revert 56fcbb62` | 回到「汇总读原列 = 0」的旧状态；端点 `/api/metrics/cost` 消失；无数据/迁移影响（纯新增只读路径） |
| core label 补丁 `ca145db3` | `git revert ca145db3` | `loop` 回合恢复被标成 `Human Chat`；type 映射不受影响 |
| **数据** | 无需回滚 | 本卡**没有写任何一行库**：无 schema 变更、无迁移、无回填、无 `UPDATE` 存量行 |

---

## 7 下一步（给后续卡）

1. **T1 基线脚本已在本卡同批修好并重跑**（`commit:61dafac1` 起，口径 v2 见 §4.1）。
   T14 收口时**不要**拿 v1 的旧 baseline JSON 与 v2 直接 `--compare`：v1 的
   `winSumTotalTokens=0` 是原列墓碑，不是「没有用量」。脚本现在带 `baselineVersion` 与
   `metricSemantics`，版本不一致时会打警告并列出被重定义的键。
   `scripts/e2e-agent-model.mjs` 的热文件护栏**仍由生态工程师做**（本卡未碰该文件，零交集）。
2. `/api/metrics/cost` 目前**只有后端**。界面侧要展示「回合 / 成本」时应直接消费它的
   `definitions` 字段，不要在前端二次定义（那是下一个「三个数打架」的种子）——建议在 T11 里接。
3. `MAX_ACTIVITY_LOG_ENTRIES` 截断会让长回合的 `total_tokens` 少记（§4.1 的 ±1% 在 8 回合的
   scratch 上成立，是因为没触发截断）。真实库 7 天窗口的偏差是 **+2.9%**（台账 12.05 亿 vs
   明细 12.42 亿，台账**少记**）——若要收紧到 ±1%，需要把 end 汇总从「内存里的日志」改成
   「按 activity_id 回查 `agent_activity_logs`」，那需要动 core 的 `endActivity`，应单独立项。

---

## 8 落实研发负责人裁定 A（2026-12-10 16:0x–16:2x）——本节覆盖 §5 第 1 条与 §4.1 的 label 串读数

裁定 A 附四条硬约束（穷举表白名单 / 四条逐字保持 / 行为级表测试 + 锁有效性证明 / 先红再绿）
与两处对第 1 条的更正（聚合不得 SUM 原列 + 基线脚本本卡同批改掉 + 不许删列）。逐条落实如下。

### 8.1 label 从 switch 搬成穷举表（删掉 `default` 桶）

`packages/core/src/session-workspace.ts` 新增，与 `SCENARIO_ACTIVITY_TYPE` 同处：

```ts
export interface ActivityLabelContext { peerName?: string; userMessage: string }
export const SCENARIO_ACTIVITY_LABEL: Record<AgentScenario, (ctx: ActivityLabelContext) => string>
```

- **签名含 `userMessage`**：heartbeat 三态（`DAILY REPORT` / `MEMORY FLUSH` / 兜底）由消息内容决定。
  只给 scenario 的话，实现时必然有人往表外塞回 `if (userMessage.includes(...))`，穷举表白立，
  且 `never` 兜底拦不住（漏的是内容分支，不是 scenario 分支）。
- **`loop → 'Autonomous Loop'`**：不复用 heartbeat 的 `'Internal Operation'`。
  `agent_activities` 没有 scenario 列，label 是行内唯一场景痕迹；复用会让 loop 与 heartbeat
  的成本在账本里不可分，正好否掉本卡目的。已核：全仓零重名、不撞 `reviewActivities.ts` 的
  `/^(Reviewing task from\b|Task Review$)/`。
- `chat` / `group_chat` / `peer_query` / `task_execution` **逐字保持**既有标签（`'Chat with X'` / `'Human Chat'`）。
- `agent.ts` 的 switch **整块删除**，调用点变成一次查表；**没有任何 `default` 桶**。

### 8.2 锁有效性证明（两块锁都实测过）

| 锁 | 手法 | 读数 |
|---|---|---|
| 结构锁 | 从 `SCENARIO_ACTIVITY_LABEL` 删掉 `loop` 一个键 → `npx tsc -b packages/core` | **TS2741**：`Property 'loop' is missing in type '{…}' but required in type 'Record<AgentScenario, (ctx: ActivityLabelContext) => string>'` |
| 行为锁 | 把 `loop` 暂改回 `'Human Chat'` → 跑 `scenario-activity-label.test.ts` | **2 条红**：`loop 恒为 'Autonomous Loop'` + 反向不变量 `凡 type='internal' 的场景 label 不得是 'Human Chat'`；还原后 **11 条全绿** |

（这就是「先红再绿」：先让断言在错误实现下红出声，再改对。）

### 8.3 测试是行为级表测试，不是源码文本栅栏

`packages/core/test/scenario-activity-label.test.ts`（11 条）：

- 期望串是**测试里的字面量清单**（禁止由实现或 helper 计算，否则同义反复永不红）。
- 覆盖变体：peerName 有/无 × heartbeat 消息三态（`Daily Report` / `Memory Flush` / `Internal Operation`）。
- 反向不变量：遍历 `AGENT_SCENARIOS` 里 `SCENARIO_ACTIVITY_TYPE[s]==='internal'` 的场景，
  断言 label ≠ `'Human Chat'` 且不以 `'Chat with '` 开头 —— **这条就是 1978 行事故的拦截器**。
- 键覆盖：`Object.keys(SCENARIO_ACTIVITY_LABEL)` 与 `AGENT_SCENARIOS` 排序后相等（缺/多都红）。
- 与消费方正则相容：`review` 的两态都命中 `reviewActivities.ts:46` 的前缀正则。

### 8.4 第 1 条的两处更正已落实

1. **单行读者本来就已经是派生的**（`sqlite-storage.ts:4455` 的 COALESCE），本卡新增的是
   「**任何聚合不得 SUM 原列**」+ 把 `a.total_tokens` fallback 的适用前提写死在常量注释里
   （只对无 end 事件的旧行成立；一旦有 end 事件，真值只能是事件值）。
2. **`scripts/baseline-agent-model.mjs` 的三条读数本卡同批改掉并重跑**（`:169-175` 原直读原列）：

| 键 | 改前（v1） | 改后（v2） |
|---|---|---|
| `winSumTotalTokens` | 0 | **1,205,375,203** |
| `winSumTotalTools` | 0 | **6,405** |
| `winActivitiesZeroTokens` | 1017（原列恒 0 ⇒ 全部算零） | **229**（只数有 end 事件的真零） |
| `winActivitiesUnclosed` | —（新增） | **17**（窗口内无 `activity_end` 事件：用量从未记账，≠ 零成本） |
| `winActivitiesWithTokens` | —（新增） | **771**（派生 token > 0） |
| `allActivitiesWithTokens` | 129,585（原列 > 0，全表） | **131,302**（派生 > 0，**全表**；同一时刻生态工程师独立测得 131,291，差异来自线上库持续增长） |

**复核修正（研发负责人裁定 1/2 + 生态工程师冲突 2）**：上一版把 `allActivitiesWithTokens` 写成
`${ACTIVITY_DERIVED_JOIN} AND tokens>0`，而该 JOIN 里带窗口 WHERE ⇒ 同一键名**同时**换了口径
（原列→派生）与 population（全量→窗口），输出 771。稳定键名下换 population 会让 `--compare`
把口径修正读成「token 化活动从 13 万掉到 771」的假回归。现拆为 `allActivitiesWithTokens`（全表）
+ `winActivitiesWithTokens`（窗口）两个键、两个 JOIN 常量。

### 4.2 口径版本与自校验

- **恒等式自校验（可被第三方复算）**：`winActivities(1017) = winActivitiesWithTokens(771) +
  winActivitiesZeroTokens(229) + winActivitiesUnclosed(17)` ⇒ 1017 = 1017。旧版那个 246 就是
  229 + 17，现在两个分量各自可见，不需要读脚本猜「246 是什么」。
- **`baselineVersion = 2` + `metricSemantics`（逐键写清重定义前后）**：键名不变而语义从原列改派生，
  旧 JSON 与 v2 直接 `--compare` 会把口径差读成回归。脚本在版本不一致时打警告并列出被重定义的键。
- **幂等性（打回后修正，前一段说法已作废）**：四个 `all*` 与 `facts.*` 一律按**本表创建时刻列**截断到 `asOf`。
  来源表只有**三张**：`agent_decisions.created_at`（`allDecisionsPick`）、`mailbox_items.queued_at`
  （`allMailboxItems`，**该表没有 `created_at`**）、`agent_activities.created_at`
  （`allActivities` 与 `allActivitiesWithTokens` 同源，后者是它的派生计数）。
  `agent_activity_logs.created_at` 是**派生侧的旁证锚**，**不用于** `all*` 截断。
  另有 `facts.created_at` 用于 `facts.total` / `facts.byPredicateFamily` —— 这是超出四个 `all*` 的
  一处额外截断，加它是为了满足「整份 JSON 逐字节相同」的验收。
  **验收读数**：固定 `--as-of 2026-12-10T07:00:00Z --days 7` 连跑两次，**整份 JSON 逐字节相同**（含 `all*`），`diff` 无输出。
  先前写的「`all*` 不能用来证明无变化」已作废 —— 那是没锚之前的结论，锚上之后就不成立了。
- **读数归属（谁在哪个 tree 上跑的）**：本报告 L1 读数（`tsc -b`、`vitest`、org-manager 整包
  117 文件 / 1896 用例、core 冻结测试 11 条）**均由数据与治理工程师在本卡 head 上跑得**，
  不是复核方提供的。跨 head 沿用某条读数时，按 `packages` / `scripts` 子树哈希是否变化判定（§4.2 上一条），
  并在引用处写明「在 tree:`<sha>` 上跑得」。

键名保持不变，避免破坏既有 baseline JSON 的 `--compare` 维度；脚本内加了改因注释。

3. **未删列**：`agent_activities.total_tokens` 保留（append-only 老数据的唯一 fallback，
   `c10-0e-activities-append-only.test.ts:89,145` 夹具依赖它）。删列属 schema 变更，另立卡。

### 8.5 L2 的口径更正（append-only ⇒ 历史不可回溯）

`agent_activities` 是 append-only，历史 1978 行改不掉、也不许 UPDATE。所以：

- **判定绑定新行**：探针 DB（scratch 实例，全部行都是改动后新行）读数
  = `internal` / `Autonomous Loop`(1) + `Reviewing task from 秘书`(3)，**`Human Chat` = 0**。
- **真库历史显式标注**：`internal` + `Human Chat` 全量 **1978 行、7 天窗口 404 行** ——
  **历史、按设计不修**（不是「已修复」，也不是「仍有 bug」）。新口径自改动生效时刻起生效。
- 台账自校验在同一探针 DB：派生 **8076** = 明细(prompt+output) **8076** ⇒ 差 **0.00%**。

### 8.6 core 补丁的最终形态与锚点

原 `ca145db3` 的 switch+never 形态已被本次改写**取代**（同一目的的更好形态，
`Record` 表 = 与 `SCENARIO_ACTIVITY_TYPE` 完全同构，且没有 `default` 桶）。最终锚点见文末。
边界按裁定改写为：「`agent.ts:6041-6071` label 映射穷举化，**仅改标签产出**；其余 12 条 label 逐字不变」——
「不动行为」四个字已从卡面删除，因为 label 是消费方可见字段。


