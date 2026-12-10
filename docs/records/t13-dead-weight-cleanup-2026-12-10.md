# T13 死重清理 —— 交付报告（2026-12-10）

## 锚点（内容寻址；未 push、未开 PR —— 合入是 Owner / T14 的动作）

| 项 | 值 |
|---|---|
| 首轮 commit | `commit:350eee60` |
| 首轮 tree | `tree:9faeace3` |
| packages 子树 | `packages:9ac0eff7` |
| base | `commit:e4bc34f9`（T12 交付树） |
| 载体 worktree | `.../agt_467ad1a3960c6998887bb02d/worktrees/tsk_0f6b8917`（易变，仅附注） |

> 本报告先落「按裁定返工后的最终交付」。最终 commit/tree 以 `task_submit_review` 的 completion_evidence 为准（docs 提交后 head 前移，代码域 `packages/**` 子树不变 ⇒ 读数继续有效）。

---

## 0. 关键转折：按研发负责人裁定撤回 2 项（本轮返工）

首轮我在卡面原文下做了两件事，随后 **研发负责人 + 数据与治理工程师** 各自独立实读复核，一致裁定**撤回**，我已全部回退：

### 撤回 ① 不新增 `agents.concurrent` 列
- **卡面原要求**：「补 agents.concurrent 列（restoreAgent 在读取一个不存在的列，每 agent 并发配置重启即丢）」。
- **裁定**：并发配置的单一事实源是**全局** `AgentManager._concurrentConfig`，落 markus.json（写的唯一入口 `api-server.ts:10617/10641`；`cli/src/commands/start.ts:838-842` 读回，且**早于** `orgService.loadFromDB():1463`）⇒ `restoreAgent:2518` 的 `row['concurrent'] ?? this._concurrentConfig` 恒走正确 fallback，「重启即丢」**不成立**。
- **补列为什么是错的**：同一事实两个写者（markus.json + agents 行），restore 时 DB 优先 ⇒ 改全局并发后重启被**旧快照覆盖** = 我们亲手造的新回归。
- **正确修法（已落地，零迁移）**：删 `agent-manager.ts:2518` 的幻影读，直接 `concurrent: this._concurrentConfig`（L2519-2520，含注释）。

### 撤回 ② 保留 `agents.agent_alias`
- **卡面原要求**：删 `agent_alias`。
- **裁定**：它是 **C10-A 已落地产物 + H3 活计划**（`docs/design/c10-external-adapters-plan-2026-11-19.md:197` 语义冻结；`c10-a-identity-columns-2026-11-22.md` D3「no writer this card」= 本卡不写、非废弃）。DDL 列 + 迁移 + 部分唯一索引 + `c10-a-identity-columns.test.ts:333-359` 契约测试都在。
- **处置**：**保留**该列及其 DDL/迁移/索引/测试。已把我首轮误删的这 4 处全部恢复。

> 首轮把「concurrent 补列」「agent_alias 删除」写进 `sqlite-storage.ts` 的改动，已 `git checkout HEAD --` 回退到 base 后重做，工作区无残留。

---

## 1. 删除项逐条（按裁定修订后）

### 1a. `tool-profiles.ts`（生产链路零调用 · 已删）
- 删 `packages/core/src/tool-profiles.ts`（115 行）+ `packages/core/test/tool-profiles.test.ts` + `packages/core/src/index.ts` 的导出块。
- **措辞订正（运行时工程师复核）**：`tool-profiles.ts:12` 的 `TOOL_GROUPS: Record<string,string[]>` **未导出、文件内自用** ⇒ 删的是**私有死数据**（零导出零消费）。「组→工具」的**活事实源不变**，仍是 `capability-packs.ts:229 ACTION_TOOL_GROUPS`（已导出且有消费方）；`tool-selector.ts:36` 的 `ToolGroup[]` 只是选择器分组配置，不同层次——**不是**它的替代。
- **公开导出面变更**：`index.ts` 少 5 个名字（`applyToolPolicy / getToolGroups / getAvailableProfiles / ToolProfile / ToolPolicyConfig`）——仓内零消费方（`git grep` 仅命中 docs）。
- 读数：`git grep -n "tool-profiles\|applyToolPolicy\|getToolGroups\|getAvailableProfiles" -- 'packages/*/src/**'` = **0**。

### 1b. `packages/gui`（全仓零 import · 已删）
- `git rm -r packages/gui`（17 tracked 文件）。
- 清 5 处引用：`tsconfig.json` 的 project reference、`packages/core/package.json` 的 `@markus/gui` 依赖、`vitest.config.ts` 的 coverage exclude、`pnpm-lock.yaml` 两处（core deps 段 + `packages/gui:` 整段）。
- 读数：`git grep -n "packages/gui\|@markus/gui" -- ':(exclude)docs/**' -- ':(exclude)packages/gui/**'` = **0**。

### 1c. `packages/external`（无 git 对象 · 记录不删）
- `git ls-files packages/external` = **空**：该「空壳」是 untracked 残留（无 package.json、无 git 对象），git 侧无对象可删。记录，不 action。

### 1d. 死字段删除（4 列 · DDL + _map + create/updateConfig + DROP COLUMN 迁移）
| 列 | 删前实证（零写者/零读者） | 处置 |
|---|---|---|
| `agents.compute_config` | createAgent 只写 `{}`、updateConfig 可写但**零调用方传入**；restoreAgent 不读 | 删 DDL + create INSERT 列 + updateConfig 分支 + _map 读；DROP 迁移 |
| `agents.channels` | createAgent INSERT 不含该列（连写者都没有）；restoreAgent 硬编码 `[]`；无消费 row.channels | 删 DDL + _map 读；DROP 迁移。**API 形状变更**：GET /api/agents 响应少 `channels` 键 |
| `agents.active_task_ids` | 从无写者（仅 DDL + _map 两处）；读者仅 `agent-manager:3267` 的一行 log + `rehydrateAgentTasks`（无生产调用方） | 删 DDL + _map 读 + row 类型 `activeTaskIds?: unknown` + :3267 log；DROP 迁移 |
| `teams.lead_agent_id` | 全仓唯一定义在 DDL:148，零 reader/writer | 删 DDL；DROP 迁移 |

- **DROP COLUMN 迁移（关键，base 无此机制）**：只从 SCHEMA_SQL 删列**不删老库的列**（`CREATE TABLE IF NOT EXISTS` 对旧表是 no-op），而 `c10-a-identity-columns.test.ts:100` 的 **fresh-vs-upgraded 全列形状比对含 agents 表** ⇒ 老库残留列会打红它。故在 add-迁移循环后新增一个**按存在性守卫**的 drop 循环（列存在才 DROP，新库 no-op，幂等）。SQLite 3.53 支持 DROP COLUMN，四列均无索引/视图引用。
- **未改写** `messaging-gateway-migration.test.ts:51-53` 的 `LEGACY_SCHEMA` 夹具（研发负责人明确要求：改写 = 伪造历史；该测试不做全列形状比对）。
- **边界**：`:552/:3552/:3591/:3981` 的 `state.activeTaskIds` 是内存 AgentState，与行字段无关，**未动**。

---

## 2. `team.humanMemberIds`：纠正设计稿的错误断言（不新增列）

卡面 item4 说「只在内存、重启丢失」。**实测为假**：
- 启动时 `org-service.ts:995-1023` 从 `users` 行（`row.teamId`）**重建** `team.humanMemberIds`；
- 写侧经 `userRepo.updateTeamId` 落库（`addMemberToTeam`/`removeMemberFromTeam`）。
- ⇒ 它是 **`users.team_id` 的派生视图**（单团队模型下无损），**不是**「重启丢失」。
- 处置：**不新增列**；卡面与设计稿口径已按实况订正。这是「转发别人的失败归因 = 未经验证的事实」的又一例——设计稿断言未验证。

---

## 3. 验证读数（本 worktree 实测）

### L1 代码级
| 门 | 命令 | 读数 |
|---|---|---|
| 全包编译 | `npx tsc -b`（13 project） | **EXIT 0**，零诊断 |
| 架构守卫 | `node scripts/architecture-guard.mjs` | **EXIT 0**（31 命中全在白名单；契约不变量 29/29） |
| 安全守卫 | `node scripts/security-guard.mjs` | **EXIT 0**（no dynamic codegen, API gate invariants hold） |

### 受改动影响的测试（本 worktree 实跑）
- storage 5 文件 **71 passed**：`c10-a-identity-columns`(15) / `sqlite-comprehensive`(25) / `c9b-observability-tables`(5) / `unread-scope`(10) / `messaging-gateway-migration`(16)。
- core + storage 7 文件 **187 passed**：`agent-manager-core`(50) / `agent-manager-integration`(30) / `agent-manager-coverage`(37) / `tool-selector`(35) / `capability-packs`(6) / `sqlite-storage`(12) / `sqlite-repos`(17)。
- 合计 **258 passed / 0 failed**（受改动影响面全绿）。

### `compute_config` co-change（受裁定要求）
- 修 storage 测试 3 处：`sqlite-comprehensive.test.ts`（删 create 的 computeConfig 入参 + 把 updateConfig 的 computeConfig 往返断言改为「列已消失」断言）、`c9b-observability-tables.test.ts:229`、`unread-scope.test.ts:55`（删 create 的 computeConfig 入参）。
- 新增断言：升级后 `PRAGMA table_info(agents)` 不含 `compute_config / channels / active_task_ids`。

### `concurrent` 项（撤回后）
- 「构造一次重启验证」**不再需要**（不新增持久化）。既有 markus.json → `_concurrentConfig` 链路本身就是「改全局并发→重启仍生效」，由 `agent-manager-core`/`agent-manager-integration` 50+30 条回归覆盖。

---

## 4. 已知问题 / 交给评审核定
1. **API 形状变更**：删 `agents.channels` 后，GET /api/agents 的 config 少一个 `channels: []` 键。卡面已记。
2. **web-ui 类型残留（需界面与客户端工程师跟）**：`packages/web-ui/src/api.ts:1357` 的 `AgentConfigInfo.computeConfig` 是**类型声明**（无渲染消费者，integration/team 的 channels 是别的类型）。后端已不再产出该列 → 建议界面侧删该类型字段；本卡不改 web-ui（非我地盘）。
3. **任务跨重启恢复未落地**：`rehydrateAgentTasks` 无生产调用方，且其数据源 `active_task_ids` 列已删 ⇒ 该能力本就未接。登记为后续卡（不在 T13 range）。
4. **未跑 node 全量 vitest**（660+ 文件）：只跑「受改动影响面」258 条 + 全包 tsc + 两 guard。全量门建议 T14 收口统一跑（复用 T12 已知的 pre-existing cli quickInit 假红结论）。
5. **agent_alias 保留的代价**：仍在 DDL/迁移/索引里（C10-A H3 预留），本卡不碰；若 H3 最终废弃，再开卡删。

## 5. 回滚点
- 代码：单 commit revert（`commit:350eee60`）。因未 push，直接丢弃 worktree 即可完全回退。

---

## 6. 与裁定的一致性自查
- [x] `concurrent` 补列已回退，改 phantom-read 修复。
- [x] `agent_alias` 已保留（DDL/迁移/索引/测试恢复）。
- [x] `channels/active_task_ids/compute_config/lead_agent_id` 四列已删 + DROP 迁移。
- [x] 四列 co-change（row 类型/log/storage 测试/API 形状）已处理。
- [x] `messaging-gateway-migration` LEGACY_SCHEMA 未改写。
