# T9 · 结论层 6a：claims 表五组策略列 + 谓词族策略 + 迁移

> 依据：`docs/design/agent-model-review-2026-12-10.md` §5.6 / §5.7（D1）。范围：`packages/storage` + `packages/org-manager`（+ `packages/shared` 的谓词族策略、`packages/core` 的 facts 端口类型**纯增量**字段）。

## 1. 结论先行

1. `facts` 升级为**唯一结论表**：新增 `scope_kind/scope_id · visibility · state · ttl_ms · injection` 六列（五组），迁移**幂等**，旧行按谓词族策略回填。
2. 准入从「一个 if 闭集」变成**一族一行策略**（数据，不是分支）：7 族 + 5 个开放族形状；未登记谓词一律拒绝，拒绝信息给出族形状。
3. 写者仍然**只有一个**：`SqliteFactService`（`fact-service.ts`）。新状态由同一个写者沿 `draft → active → superseded|expired` 推进，库里用触发器守。
4. `knowledge.md` 降为**导出物**：`packages/org-manager/src/claims/knowledge-view.ts` 是它唯一的格式定义（parse ↔ render 是纯函数，可 round-trip 断言）；admin REST 直写入口已封（410）。
5. 在**真实数据副本**上跑过迁移：199 行 facts（含 113 行已取代）+ 109 个 `knowledge.md` + 2487 条 observations。真库零写入。
6. 本轮（第 2 轮）按 T10 消费方的契约复核补齐三处收口：读口 `states` 缺省 **fail-closed**、`FactQuery.orderBy`、team 可见性 `missing_scope` 拒绝（详见 §7.7–§7.9）。测试与全量读数已随之重跑（§5）。

## 2. 事实源与写者（判据：这个字段有几个写者？）

| 事实 | 唯一写者 | 结构守卫 |
|---|---|---|
| `facts` 六列 + `state` 机 | `packages/org-manager/src/fact-service.ts` | `architecture-guard` 的 `facts-single-writer`（新增「六列必须进 INSERT」检查）+ DB 触发器 `facts_require_claim_columns` / `facts_state_transition` |
| 族策略（谁可写/证据/第二核验/TTL/visibility/注入） | `packages/shared/src/facts/predicates.ts`（`FACT_FAMILIES`） | 未登记 → `unknown_predicate`；DB 只守**形状**（`source_refs_json` 必须是 JSON 数组、枚举 CHECK），族名**不写进**触发器 |
| `knowledge.md` | 无直写者（导出物） | 新守卫 `no-admin-knowledge-write`：`api-server.ts` 不得出现 `updateLongTermMemory(` |

`openSqlite()` 的一次性回填是**schema 升级**，不是运行时写者：只在 `facts.state` 刚被 `ALTER` 补上时执行一次，白名单 `facts-single-writer` 里写了理由。

## 3. 表与迁移（三件事）

### 3.1 向前怎么走

- `SCHEMA_SQL`：新库建表即含六列（可空，带枚举 `CHECK`）。
- `migrations[]`：旧库 `ALTER TABLE facts ADD COLUMN` × 6。
- 顺序（这是本卡最容易炸的地方）：`SCHEMA_SQL` → 老触发器 → **migrations** → **一次性回填** → **新触发器（引用新列）** → 索引 `idx_facts_claim_scope`。
  引用「迁移后才存在的列」的触发器必须排在 ALTER 之后 —— 否则旧库打开即 `no such column`，storage 初始化整体失败。

### 3.2 已有数据怎么换算（真实副本读数）

| 旧行类别 | 行数（副本） | 回填结果 | 依据 |
|---|---|---|---|
| 登记谓词（`task.*` / `agent.capability_claim` / `work.defect_class`） | 117 active | `state=active` + **族默认 injection**（task.\* → `audit_only`，agent/team 族 → `index`） | 族策略表，不在迁移里另抄一份清单 |
| 未登记遗留谓词（`memory.consolidation_suggestion`，dream 产物） | **82 draft** | `state=draft` + `injection=audit_only` | 设计稿 D1：「梦的整理建议不占结论表」——数据不删，但不进目录 |
| 全部旧行 | 199 | `scope_kind`：agent 主体 → `agent:<subject_id>`，其余 → `team:''`（**如实说“未记录归属团队”**）；`visibility=team`；`ttl_ms=NULL`（给历史行补计时起点 = 伪造时间） | 卡面口径 + 设计稿 §5.6.1 |
| `knowledge.md` 段 | 371 段 | `agent.procedure.<slug>` / `agent.conclusion.<slug>`；映射表外的段（215 段）→ `agent.procedure.<slug>` + `source_refs` 带 `manual:` 标记 + `draft` | 不猜 |
| `_observations` 段（7 个文件） | 2 段正文 | 落 `agent.focus.obs-md-<n>`（draft） | 缓冲区不是 knowledge，但**迁移即丢**更坏 |
| `observations.json` 行 | 2481 | `agent.focus.obs-<id>`（draft，`created_at` 用原始 timestamp） | 卡面：「observations.json 行变 state='draft'」 |

读数：`nullStateRows = 0`；`byState = {active:117, draft:82}`（未含新迁入的 observations/知识行）。

### 3.3 失败怎么退

- 迁移脚本默认 **dry-run**；`--apply` 才写，且每个被改写的 `knowledge.md` 先复制 `.bak`，`observations.json` → `observations.json.migrated`（原归档文件不再有读者）。
- 分类不出来的文件（`content` 类）**不自动改写**：保留原样 + 报告列出，人来判（不猜）。
- 代码回滚：本次改动可单 commit revert（新增列/新增触发器/新增方法；旧代码忽略新列，`state` 为 NULL 时读路径仍按 `superseded_by` 判活）。

## 4. knowledge.md 可由行重新生成（内容可 diff）

`knowledge-view.ts` 同时提供 `parseKnowledgeMd` 与 `renderKnowledgeMd`（纯函数，9 条单测）。真实 109 个文件的 `parse → 行 → render` 对比：

| 分类 | 文件数 | 含义 |
|---|---|---|
| identical（normalize 后逐字相同） | 0 | — |
| cosmetic | 80 | 只差「空章节」（没有行的标题不保存）与 `_observations` 缓冲区（已抽成 draft 行） |
| structural | 26 | 正文集合完全一致，只是标题换成确定性 slug（中文/emoji 标题）/ 章节按 canonical 顺序 |
| content | **3** | 正文不同 → 不自动改写，留人判（见 §7 已知限制） |

判据是**正文集合**（每段 trim 后排序比较），不是字节相等：文件是导出物，标题的确定性归一不改变内容。

## 5. 验证读数（L1 代码级；最终一次全量运行，在本轮代码改动之后）

- `tsc -b`（shared/storage/core/org-manager）：**exit 0**。
- `node scripts/architecture-guard.mjs`：35 处命中全部在白名单内，**契约不变量 29/29 满足**（含 `no-admin-knowledge-write` 与增强后的 `facts-single-writer`）。
- 改动/新增的测试（逐个实跑，全部通过）：
  - `packages/storage/test/facts-migration.test.ts`（5）：旧 schema → 升级、回填按族策略、幂等二次打开、漏填六列被拒。
  - `packages/storage/test/facts-schema.test.ts`（19）：四触发器齐备；`source_refs` 只守形状（空数组允许、非数组拒绝）。
  - `packages/org-manager/test/claims-policy.test.ts`（11）：未登记拒绝（含族形状建议）、族策略落地、owner-agent、证据必填、第二核验 draft→active、task.\* audit_only、private/team/org 可见性、过期派生、supersede 状态一致。
  - `packages/org-manager/test/fact-service.test.ts`（18）、`fact-verifier-and-hooks.test.ts`（16）、`thread-stage.test.ts`（10）：读口 fail-closed 改造后的调用点（终态闸门 / 阶段派生 / 审计过滤器）逐条实跑。
  - `packages/org-manager/test/knowledge-view.test.ts`（9）：round-trip、确定性、映射与 manual、`_observations` 跳过、嵌套 `###`、slug。
- 全量 `npx vitest run --project node`（最终一次，读数如下，逐字照抄终端）：
  - `Test Files  1 failed | 650 passed (651)`
  - `Tests  1 failed | 7961 passed | 11 skipped (7973)`
  - **唯一**失败：`packages/cli/test/commands-start-integration.test.ts > start command integration > auto-runs quickInit when config is missing` —— **本卡范围外的 pre-existing 红**（T1 已登记），与本卡改动无关；本轮未改 `packages/cli`。
  - 同一次日志里另有 `listen EADDRINUSE 0.0.0.0:8056`（2 次）：并发环境下其它 worker 的测试进程占用了该端口，属**环境噪声**，未计入失败数 —— 同一测试文件单跑时全绿。

## 6. 数据隔离（Owner 硬约束的执行情况）

- 迁移脚本有**双重安全闸**：`MARKUS_HOME` 必须已设置且不指向 `~/.markus`；`--db` / `--agents-root` 必须在 `/tmp`（或 `/private/tmp`）下，落在 `~/.markus` 之内一律退出码 2。
- 真库只以 **readOnly + `PRAGMA query_only=1`** 读取（并回读断言），只导出 `facts` 行与各 agent 的 `knowledge.md` / `observations.json`。
- 全部 DDL/DML 只发生在 `/tmp` 副本上。**13 GB 真库零写入。**

## 7. 已知限制 / 交接

1. **完整 `.backup` 副本未跑完就跑完了验证**：`sqlite3 .backup` 拷 13 GB 需数分钟，本轮以「真实 facts 行 + 旧 schema DDL」的副本（199 行，含 113 已取代）演练了升级路径与回填；其他表不参与本卡迁移，所以没有影响，但**这不等于**「完整 .backup 副本跑过」——T14 收口时应以完整副本复跑一次本脚本（命令见脚本头注释）。
2. **3 个 `knowledge.md` 是 content-diff**（`agt_1bd0b1b0…`、`agt_623a4a9a…`、`agt_a968fcbd…`）：同一文件里两个标题映射到同一 slug（跨族同名），投影会合并成一段。正文都已入行，但文件不自动改写，留人判。
3. **observations 的可见性在 T10 之前是「可查不可见」**：它们落成 `agent.focus.*` 的 `draft` 行，draft 不进目录；`memory_search` / notebook 视图切到 claims 读取是 T10 的活。
4. **core 端口是纯增量改动**（`FactRecord` 可选字段、`FactAssertInput.scopeKind/scopeId` 可选、`FactQuery.states/injections/viewer/includeExpired`）——非破坏性，老 fake 无需改；但它是**共享契约**，已通知运行时工程师（T10 消费方）。
5. **web-ui 的 `FACT_SUBJECT_KINDS` 镜像未含 `team`/`org`**（`packages/web-ui/src/lib/factsAudit.ts`）：属界面工程师模块，未改，已在交接里点名。
6. **D2 要求的「证据必填」只在族层落地**；`team-member` / `review-gate` 这类「谁可写」在存储层不可结构校验（需要成员表/角色），由工具层与评审闸守，报告不假装它已被结构强制。
7. **读口缺省是 fail-closed（本轮按 T10 消费方复核落地）**：`queryActive` 不传 `states` 只返回 `active`；`draft` / `superseded` / `expired` 必须显式索取。四个既有读点已同步：`task-service` 两个终态闸门与 `routes/tasks` 阶段派生 → 显式 `['active','draft']`（它们问的是「证据行写了没有」，核验是之后的事）；`api-server` 审计页 → 显式四态 + `includeExpired`；`core` 的 `[FACTS:]` 注入不传 ⇒ 只读 active，这正是目录要的。
8. **`FactQuery.orderBy`**：缺省 `predicate_asc`（审计页与既有读口的稳定序），目录用 `created_at_desc`。理由：`LIMIT` 发生在 SQL 里，先按字母序截断再在内存排序，拿到的是「字母序前 N」而不是「最近 N」。
9. **team 可见性收口（`missing_scope`）**：`visibility='team'` 且作用域解析为空 ⇒ 拒绝写入。派生顺序：private 族 → `agent:<subject_id>`；team 主体 → `team:<subject_id>`；review-gate（task/requirement 审计行）→ 主体行；org 可见 → `agent:<asserted_by>`；其余（team 可见 + 非 agent/team 主体）必须显式给 `scope_id`。迁移行 `scope_id=''` 是**历史豁免**（读侧原样保留），新行进不来 —— 不用 `created_at<=迁移时刻` 那种时钟口径，也不写 DB 触发器（族策略在 TS，无条件触发器会误伤回填）。
10. **`observations.json` 改名的执行顺序（T10 消费方复核指出，重要）**：`core` 的 `observations.json` 目前仍是**权威容器**（`memory-convergence.test.ts` / `memory-store.test.ts` 断言它），所以 `--apply` 里的「`observations.json` → `.migrated`」**不得在 core 写路径切到 claims 之前执行** —— 否则 core 下一次写观察会重建一份 JSON，与 claims 的 draft 行形成两份真相。顺序只能是：先切写路径（T4）→ 再切读路径 → 最后跑 `--apply` 改名。本卡只在 `/tmp` 副本上演练过，真库从未执行该改名。
11. **`verified_at` 已存在，缺的是读口透传**：`FactVerification.verified_at`（`core/facts/fact-service.ts`）由写侧 `verify()` 落库；`core` 的 `tools/fact-tools.ts` 里 `readVerification()` 未透传该字段 —— 属 T10 消费方文件，未改，已在交接里点名。

## 8. 复现命令

```bash
# 安全闸自证（应 exit 2）
MARKUS_HOME=$HOME/.markus node scripts/migrate-claims-2026-12-10.mjs --db /tmp/x/data.db --agents-root /tmp/x/agents
# 副本上演练（dry-run / apply）
MARKUS_HOME=/tmp/mig/home node scripts/migrate-claims-2026-12-10.mjs \
  --db /tmp/mig/data.db --agents-root /tmp/mig/agents --report /tmp/mig/report.json [--apply] [--strict]
```
