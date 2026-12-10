# T13 死重清理 —— 交付报告（2026-12-10）

## 锚点（内容寻址；未 push、未开 PR —— 合入是 Owner 批的动作，T14 统一收口）

> 报告本身位于交付 tip 之内，无法硬编码**自身所在提交**的哈希（一写进文件就会被下一次 docs 追加变成旧值——这正是第 1 轮被打回的原因：表里写 `packages:9ac0eff7`，加 org-service 注释后 tip 的 `packages` 已变 `43384036`）。故下表写**代码/测试交付提交**与**packages 子树**这两项**内容哈希**（它们不随 docs 追加而变），报告所在 docs 提交为 tip，其代码域与下表逐位相等（双证见下方「等价双证」）。

| 项 | 值 |
|---|---|
| 代码/测试交付 commit | `commit:5a3e0a27`（第 2 轮返工：真红迁移用例 + c10-a 夹具补强 + sqlite-comprehensive 诚实标注 + 报告假因果句改写） |
| packages 子树 | `packages:d8e26abe`（跨本卡所有 docs 提交恒定） |
| 交付 tip（含本报告 docs 提交） | 见 `completion_evidence`（`fact_query subject=task:tsk_0f6b89172bf6ae41d1dd6720 predicate=task.completion_evidence`）；其 `packages` 子树双证 = `d8e26abe` |
| base | `commit:e4bc34f9`（T12 交付树 / tree:663dbd15） |
| 载体分支 | `task/tsk_0f6b89172bf6ae41d1dd6720`（易变，仅附注） |

**等价双证（「docs 提交不改代码域」的可复核证据）**：① `git rev-parse 5a3e0a27:packages` == `git rev-parse <tip>:packages` == `packages:d8e26abe`；② `git diff --name-only 5a3e0a27 <tip> -- 'packages/**' 'scripts/**'` = 空。

## ⚠ 本轮两次返工（先报告结论差异，被裁定推翻/纠正）

### 返工 1：我最初补了 `agents.concurrent` 列 + 删了 `agents.agent_alias`，均被研发负责人 + 数据与治理工程师的**独立实读复核**裁定撤回

- **撤回① `agents.concurrent` 补列**：卡面原写「restoreAgent 读一个不存在的列，每 agent 并发配置重启即丢」。我据此加了列。裁定证据：并发配置 SSOT = 全局 `AgentManager._concurrentConfig`（`api-server.ts:10617/10641` 写 markus.json；`cli/src/commands/start.ts:838-842` 在 `orgService.loadFromDB:1463` **之前**读回）⇒ `restoreAgent:2518` 的 `row['concurrent'] ?? this._concurrentConfig` 恒走正确 fallback，「重启即丢」不成立；补列 = 同一事实两个写者（markus.json + DB 行），restore 时 DB 优先 ⇒ 改全局并发后重启被旧快照覆盖 = **新回归**。
  - **正确修法（已落地，零迁移）**：删 `agent-manager.ts:2518` 的幻影读 → `concurrent: this._concurrentConfig`。不动 DDL / INSERT / updateConfig / _map。
- **撤回② `agents.agent_alias` 删除**：卡面 item3 列为死字段。裁定证据：H3 是活计划（`docs/design/c10-external-adapters-plan-2026-11-19.md:197` 语义冻结；`c10-a-identity-columns-2026-11-22.md` D3「no writer this card」= 本卡不写，非废弃）；且 `c10-a-identity-columns.test.ts:333-359` 有 UNIQUE 行为契约测试。删列 = 回退 C10-A 交付物 + 直接打红该测试。
  - **已回退**：DDL 列 + 注释、迁移 `:1183`、唯一索引 `:1447`、测试块全部保留原样。

> 教训（已在返工前写入 task_note）：**我把两个「看起来死」的字段当成死字段，但一条读了写者/读者的实证会推翻它**。concurrent 的写者在 markus.json 不在 DB；agent_alias 有设计稿 + 契约测试保护。裁定方给了逐行原文 + 行号，我采纳并回退，未带进 commit。

## 逐项（按裁定后的最终口径）

### 1. 删 `tool-profiles.ts`（生产链路零调用）
- 删 `packages/core/src/tool-profiles.ts`(115 行) + `packages/core/test/tool-profiles.test.ts` + `packages/core/src/index.ts` 的导出块（`applyToolPolicy/getToolGroups/getAvailableProfiles/ToolProfile/ToolPolicyConfig` = **公开导出面 −5 名字**，仓内零消费方；运行时工程师已复核登记为契约面变更）。
- 其私有 `TOOL_GROUPS: Record<string,string[]>` 是**零导出零消费的死数据**，随文件消失。**组→工具的事实源不变**，仍是 `capability-packs.ts:229` 的 `ACTION_TOOL_GROUPS`（已导出、有消费方）。措辞按运行时工程师订正，不写成「删重复、保留 tool-selector 那份」（tool-selector.ts:36 是 `ToolGroup[]` 选择器分组，不同层次）。
- 证据：`git grep -n "applyToolPolicy|getToolGroups|getAvailableProfiles|ToolProfile|tool-profiles" -- 'packages/*/src/**'` = **0**（除自身文件，已删）。

### 2. 删 `packages/gui`；`packages/external` 无 git 对象
- `packages/gui`（17 tracked 文件，源码零 import）→ `git rm -r`。同步清 5 处引用：`tsconfig.json` references、`packages/core/package.json` 的 `"@markus/gui":"workspace:*"`、`vitest.config.ts` coverage exclude、`pnpm-lock.yaml` 两处（依赖方 deps 段 + `packages/gui:` 整段）。
- 证据：`git grep -n "packages/gui|@markus/gui" -- ':(exclude)docs/**' -- ':(exclude)packages/gui/**'` = **0**。
- `packages/external`：`git ls-files packages/external` = **空** ⇒ untracked 空壳（无 package.json、无 git 对象），git 侧无对象可删，记录不删。

### 3. 删死字段 `agents.channels / active_task_ids / compute_config` + `teams.lead_agent_id`
- **删前实证（写者/读者）**：
  - `agents.channels`：storage `create()` INSERT 列清单本就不含 channels（连写者都没有）；`restoreAgent:2515` 硬编码 `channels: []` 忽略 row 值；api-server 读内存 `agent.config.channels`（恒 `[]`）。
  - `agents.active_task_ids`：`git grep active_task_ids packages/storage/src` 仅 DDL + _map 两处，零 UPDATE/INSERT 写者。
  - `agents.compute_config`：`create()` 恒写 `{}`、`updateConfig` 可写但零调用方传参（`git grep computeConfig packages/org-manager/src` = 0）；restoreAgent 不读。
  - `teams.lead_agent_id`：全仓唯一定义在 DDL，零 reader/writer。
- **改动面**：DDL（CREATE TABLE 删列）+ `_map` 删读取 + `create()` INSERT 删 compute_config + `updateConfig` 删 compute_config 分支 + `restoreAgent` row 类型删 `activeTaskIds?: unknown`(:2446) + 删 :3267 log 字段。
  - **边界（按裁定，不动）**：`agent-manager.ts` 的 `state.activeTaskIds`（:552/:3552/:3591/:3981）是**内存 AgentState**，与 DB 行字段无关，未删。
- **补 DROP COLUMN 迁移 + 三处可变异证伪的验收**（base 仓本无 DROP 迁移；只从 SCHEMA_SQL 删列不删老库列，老库残留列会与 fresh 形状不一致）：
  - 迁移形态：**按存在性守卫的 drop 迁移段**（`PRAGMA table_info` 查到列才 `ALTER TABLE ... DROP COLUMN`，新库无该列 ⇒ no-op，幂等）。覆盖 4 列。
  - **【第 2 轮返工核心】旧验收是静默绿，已重建为真能变红的用例**（评审判据见下「第 2 轮返工」节）：
    - `packages/storage/test/t13-drop-dead-columns.test.ts`（**新增**）：建 fresh 库 → 关 → `ALTER TABLE ... ADD COLUMN` 把四死列加回（真实 pre-T13 库就有这些列）+ 种入行数据 → 重开 `openSqlite` 触发迁移 → 断言「升级前四列确实存在（fixture guard）+ 升级后消失 + 存活列数据不变 + 二次重开幂等 + 升级后形状 == fresh 形状」。
    - `c10-a-identity-columns.test.ts` 的 `stripToLegacy` **补强**：把四个死列 ADD COLUMN 回 legacy 夹具，使其 `expect(upgradedInfo).toEqual(freshInfo)` 的全列形状比对**真正覆盖 DROP**（此前夹具从当前 SCHEMA_SQL 剥离、四列从不出现 ⇒ 删段也不红）。
  - **变异证伪（实测，两处都跑）**：① 注释掉 `dropColumns` 的 `DROP COLUMN` 执行行 → `t13-drop-dead-columns.test.ts` **2 failed（列仍在）**；恢复 → **2 passed**。② 把守卫改 `if (false && …)`（等价删整段）→ `c10-a` **1 failed（line 152 upgradedInfo≠freshInfo）**，14 passed；恢复 → **15 passed**。源码 `git diff` 复原为空。
  - `sqlite-comprehensive.test.ts:154-158` 的 `not.toContain` 断言**保留但如实标注**：它是 fresh 库形状检查、**不构成迁移证据**（fresh 库从不走迁移，删段也不红）；迁移证据由上述两文件承担。

### 4. `team.humanMemberIds`：纠正设计稿错误断言（不是「只在内存、重启丢失」）
- 实证：org-service 启动 `loadFromDB` 时从 `users.team_id` **重建** team.humanMemberIds（L995-1023），写侧 `addMemberToTeam/removeMemberFromTeam` 经 `userRepo.updateTeamId` **落库** ⇒ 它是 `users.team_id` 的**派生视图**（单团队模型下无损），重启不丢。
- 处置：不新增列（卡面 item4 的「或」分支选了正确的一支）；纠正设计稿的「只在内存」断言。**注**：设计稿 `docs/design/agent-model-review-2026-12-10.md` 的更正属 T14/docs 批，本卡不改该 SSOT 文件（避免与 T14 收口撞）。

### 5. 与 T4 分工
- T4 管 core 侧文案与读取；本卡管模块（tool-profiles/gui）与字段（storage DDL）删除。core 侧 `agent-manager` 的 concurrent 幻影读修复属本卡裁定项，已做。

## 第 2 轮返工：DROP COLUMN 迁移的验收从「静默绿」改为「可变异证伪」

**评审判据（三点打回）**：原验证明明写了「不让改同一批文件」却**没有任何用例在删除迁移段时会变红**——
1. `c10-a-identity-columns.test.ts:40-54` 的 `stripToLegacy` 是从**当前** SCHEMA_SQL 上剥离 C10-A 对象；四个死列早已不在 SCHEMA_SQL，**从不进入 legacy 夹具** ⇒ 删掉 `dropColumns` 段，`expect(upgradedInfo).toEqual(freshInfo)` 仍是绿的（两边都没有这四列，空对空）。
2. `sqlite-comprehensive.test.ts:154-158` 的 `not.toContain` 跑在 `openSqlite` 新建的 **fresh 库**上——fresh 库从不走迁移路径 ⇒ 同样删段不红。
3. `sqlite-storage.ts:1208-1220` 的 `dropColumns` 段**没有任何可变红的用例**独立约束它。

**修法（两条互补，均已变异证伪）**：

| # | 动作 | 落点 | 变异证伪读数 |
|---|---|---|---|
| 1 | **新增专用用例**：造一个 genuinely 含四死列的老库 | `packages/storage/test/t13-drop-dead-columns.test.ts`（新增） | 注释掉 `_db.exec(...DROP COLUMN...)` → **2 failed（列仍在）**；恢复 → **2 passed** |
| 2 | **补强既有夹具**：把四死列 ADD COLUMN 加回 legacy DB，使 fresh-vs-upgraded 全列比对真正覆盖 DROP | `c10-a-identity-columns.test.ts` 的 `stripToLegacy`（+ 顶部注释同步） | 把守卫改 `if (false && …)`（等价删整段）→ **1 failed（line 152 upgradedInfo≠freshInfo）**，14 passed；恢复 → **15 passed** |

**专用用例的断言链（防呆，不只是「列消失」）**：
1. **fixture 自检**：`ALTER TABLE ... ADD COLUMN` 后先断言四列**确实存在**（证明夹具是真的，不是空对空）；种入行数据（死列 + 存活列都有值）。
2. **升级后四列消失**（DROP 实跑）。
3. **存活列数据逐字段不变**（DROP 非破坏）。
4. **二次重开幂等**（列已无 → 守卫跳过，不抛错）。
5. **升级后形状 == fresh 形状**（`PRAGMA table_info` 全列比对，留余量防「删了但留下结构差异」）。
- `sqlite-comprehensive.test.ts:154-158` 断言**保留但如实标注**：它是 fresh 库形状检查、**不构成迁移证据**（fresh 库从不走迁移，删段也不红）；注释已改为诚实表述并指向上述两个真证据文件。

**源码复原证据**：两次变异各自 `cp` 备份 → 变异 → 跑 → `cp` 还原 → `git diff --stat packages/storage/src/sqlite-storage.ts` 为空（无变异残留进 commit）。

## 门禁读数（交付树实测；子树哈希见 completion_evidence）

| 门 | 命令 | 读数 |
|---|---|---|
| 编译 | `npx tsc -b`（13 project 全包） | **EXIT 0** |
| 架构守卫 | `node scripts/architecture-guard.mjs` | **EXIT 0**（31 命中全在白名单；契约不变量 29/29） |
| 安全守卫 | `node scripts/security-guard.mjs` | **EXIT 0** |
| 存储测试 | vitest 5 文件（c10-a/comprehensive/c9b/unread/messaging） | **71 passed (5 files)** |
| 核心+存储回归 | vitest 7 文件（agent-manager×3/tool-selector/capability-packs/sqlite-storage/sqlite-repos） | **187 passed (7 files)** |
| 全量 node | `npx vitest run --project node` | 见下「全量」行 |

### grep 验收（src 域，`packages/*/src/**`）
| 判据 | 读数 |
|---|---|
| `applyToolPolicy|getToolGroups|getAvailableProfiles|tool-profiles` | **0** |
| `packages/gui|@markus/gui`（excl docs/自身） | **0** |
| `compute_config`（excl storage DDL/drop-mig） | **0** |
| `active_task_ids`（同上） | **0** |
| `lead_agent_id`（同上） | **0** |
| `agent_alias`（KEEP，storage 内） | 保留（5 处：DDL/迁移/索引/契约测试） |

## 已知限制 / 未做
1. **未 push、未开 PR**：合入是 Owner 批的动作（T14 统一收口）。
2. **全量 node 测试的 pre-existing 红**：`packages/cli/test/commands-start-integration.test.ts > auto-runs quickInit when config is missing`（60s 超时）— T12 报告已归因：该用例自身删 `ANTHROPIC_API_KEY` + 塞假 `OPENAI_API_KEY`，与 a2a/T13 零因果。本卡不修、不 skip（属 T14/环境 stub provider）。
3. **`agent_alias` 保留**：C10-A H3 预留列（`docs/design/c10-external-adapters-plan-2026-11-19.md:197` 语义冻结），本卡不写者。若 H3 废弃需另立卡删列 + 撤 C10 计划。
4. **`concurrent` 不新增持久化**：改全局并发后重启仍生效依赖既有 markus.json 链路（api-server 写 → start.ts 读回 → restore 取全局），本卡未改该链路，只删了幻影读。
5. **web-ui `api.ts:1357` 的 `AgentConfigInfo.computeConfig` 类型字段**：属界面与客户端工程师地盘，本卡只删后端列；已按裁定告知需其改类型字段（或将随 T14 统一）。
6. **设计稿 `agent-model-review-2026-12-10.md` 的「humanMemberIds 只在内存」错误断言**：本卡未改该 SSOT（避免 T14 撞车），更正留 T14/docs 批。
7. **`agents.active_task_ids` 删列的语义后果（数据与治理工程师要求登记）**：该列的设计目的 `rehydrateAgentTasks`（`packages/core/src/agent-manager.ts:3289`）**生产链路零调用方**（全仓唯一调用是 `packages/core/test/agent-manager-integration.test.ts:136-139`，且传 `[]`）。删列等于宣告「任务跨重启恢复从未接上」，`agents` 表自此无该槽位；重启后的 in_progress 回灌实际由 `taskService.resumeInProgressTasks()`（`start.ts:3313`，在 `startRestoredAgentsInBackground()` 之后）与 `agent:incomplete → recoverLostTaskExecution`（`start.ts:1702-1714`）承担。若产品要 per-agent 任务恢复，须新卡设计，**不能靠 agents 表一列**。

## 三方复核收口（2026-12-10 19:30，运行时 / 数据与治理 / 界面与客户端 三方回执逐条核对）

**读数订正（运行时工程师 2 处，实测复核后采纳）**
- 行数：`git diff --numstat e4bc34f9 HEAD -- packages/core/src/agent-manager.ts` = `4	3`（+4/−3；第 2 hunk = 3 行注释 + 1 行替换）。此前口头说的「新增 3、删 2」不准，以此为准。
- 行号：改后 `concurrent:` 在 `packages/core/src/agent-manager.ts:2520`（hunk@:2517-2520）；同文件 `:1592` 是 create 路径既有行，非本次改动。

**「为什么删掉后不留后门」（运行时工程师要求原样入档）**
被删的 `row['concurrent']` 读的是一个**从来没建过的列**（`agents` SCHEMA 全文无 `concurrent`），它不是「预留的 per-agent 能力」，是幻影读。今天不存在 per-agent 并发通道：写侧只有全局 setter（`start.ts:841` / `api-server.ts` 的 `am.concurrentConfig`），读侧只有 `agent.config.concurrent` 快照。将来真要做 per-agent：新增列 + 唯一写者 + 改 setter 传播路径，**不得**回退成 row 读。

**已知死重（与 T13 零因果，运行时工程师独立发现）**
`packages/core/src/agent-manager.ts:3289 rehydrateAgentTasks` 生产链路零调用方（唯一调用方是测试，见上「已知限制 7」）。属 core 地盘，另卡处理；T13 删 row 字段**未制造功能缺口**。T14 基线报告请勿把它读成 T13 副作用。

**待收（不在 T13 代码域，未擅动）**
`packages/cli/src/commands/start.ts:836-839` 注释仍写「恢复的 agent 会以 `row.concurrent ?? manager._concurrentConfig` 取值（agent-manager L2350）」——三处失真：表达式已不存在、行号 2350≠2520、本来就没有这一列。cli 属界面与客户端工程师地盘，已发消息请其处置（他改或点头我改），本卡未改。
  - **前置条件（2026-12-10 19:35 按界面与客户端工程师实测订正）**：上述「表达式已不存在」只对 **T13 tip** 成立；在合并前基线 `f6b920f0` 上该 row 读仍在 `packages/core/src/agent-manager.ts:2684`（`concurrent: (row as Record<string, unknown>)['concurrent'] ?? this._concurrentConfig`）。因此注释改写必须**同时成立于 T13 前后**；他已采用「不写行号、不写 `row.concurrent`、只留编译前后都为真的不变量」的措辞，与 `api.ts:1357` 收进同一 commit（落 `refactor/agent-model-v1`）。我方本 tip 实测：`grep -n "row.*concurrent" packages/core/src/agent-manager.ts` 仅剩 :2519 注释行与 :2585 无关 CDP 注记。

**API 形状变更（数据与治理工程师口径，已登记）**
- 删 `agents.channels` 后 `GET /api/agents`（列表，走 storage `_map`）返回体少一个 `channels: []` 键（非破坏，非契约错误）。
- `GET /api/agents/:id` 的 `config` 块（`api-server.ts:8068-8082`，`channels: agent.config.channels`）与 `PATCH /api/agents/:id/config`（`:7295`，整个 `agent.config`）读的是**运行时** config，形状未变 ⇒ web-ui `api.ts:1358 AgentConfigInfo.channels` 保留（界面与客户端工程师裁定：字段真实存在且来自 core，删类型比留恒空字段更坏）。

**同改面复核（数据与治理工程师提出 4 项同改）**
- 测试调用方已随之清理：`sqlite-comprehensive.test.ts` 现仅 `:162 expect(agentCols).not.toContain('compute_config')`（形状断言，非往返）；`c9b-observability-tables.test.ts` 的 `createAgent` 调用不再传 `computeConfig`；`unread-scope.test.ts` 同。
- `agents.agent_alias` 保留（C10-A H3 活计划），见「已知限制 3」。
- 未新增 `agents.concurrent` 列（撤回①），只删幻影读。

## 回滚点
- 代码：本卡为两个 commit（`350eee60` 首轮 + 第 2 轮返工提交，见 completion_evidence 的 commit:），可 `git revert` 该范围或按需单 commit revert。
- 数据：DROP COLUMN 迁移只删死字段（全仓零 reader/writer），无业务数据依赖；如需保留旧列可从 git 恢复 DDL。
