# D1 承接设计：NOTEBOOK.md → agent.focus.* 派生视图 + observations 降 draft

日期：2026-12-12 · 状态：待实施 · 载体：PR #544（`refactor/agent-model-v1`，唯一载体）
对应需求：`req_ef72d4d6565ea154bc9f149c`

## 0. 结论先行

**这个需求此前没有详细设计**——`docs/design/` 下只有 R12 那份；本需求只有需求卡描述 + 数据与治理工程师补的一条已知问题评论。本文件补齐设计，按 Owner 口径「先设计、再建卡」。

盘点结论（只读取证，file:line 见下）：**facts 侧已经半就绪，缺口全在写侧与读侧收口**。
`agent.focus` 族已注册（`packages/shared/src/facts/predicates.ts:156-165`，96h TTL / private / injection:index，注释原文就写着「notebook 视图的数据源」）、读投影已接（`packages/core/src/memory/read-source.ts:88` `agent.focus.*` → provenance `observation`）、渲染闸已留（`packages/core/src/facts/facts-block.ts:274-279` agent.focus 免二次核验）、facts 行级 TTL 列已存在（`packages/storage/src/sqlite-storage.ts:749` `ttl_ms INTEGER`，迁移 `:1423`）。**但 src 内没有任何生产写点写 `agent.focus.*`**（只有 scripts/夹具在写）。

## 1. 现状（改造面）

| 面 | 位置 | 现状 |
|---|---|---|
| 写点 | `tools/mailbox-tools.ts:76-104` `notebook_upsert` → `agent.ts:8669 updateWorkingMemory` → `agent.ts:8593 writeNotebookEntry` | 已是**单写路径**（triage/deliberation/CPP 已收编） |
| 清 | `mailbox-tools.ts:106-120` → `agent.ts:8673 clearWorkingMemory` | 同上 |
| 第三写入口 | `tools/memory.ts:762-777`（`memory_curate` notebook 命名空间） | 必须同线改，否则漏 |
| 系统条目 | `agent.ts:8644 migrateRetiredStateFile` | 唯一 `managed:'system'` 写点（24h TTL） |
| 持久化 | 内存 `workingMemory: Map` → debounce ≤10s → `store.ts:507 saveNotebook`（`writeFileAtomic`） | 整文件 last-writer-wins，多实例互相覆盖是已知取舍 |
| 读/注入 | `agent.ts:5140 getDynamicContext` → `:5151-5205` `## Notebook` 块；`agent.ts:8685 getWorkingMemorySnapshot` → `context-engine.ts:647-652,1631-1636` | 读的是内存 Map |
| parse/serialize | `store.ts:320 parseNotebook` / `:371 serializeNotebook` / `:395 normalizeNotebookKey` | 磁盘格式 |
| 不变量常量 | `packages/shared/src/limits.ts:699-739`：NOTEBOOK_MAX_ENTRIES=16 / MAX_AGENT_ENTRIES=4 / MAX_CHARS_PER_ENTRY=6000 / TTL agent 96h、system 24h | **cap/evict/TTL 的唯一执行点在 `store.ts:436 pruneNotebookEntries`** |
| 直写防护 | `store.ts` write-guard `write-guard.ts:92-105` 拒绝 `file_write` 直写 NOTEBOOK.md | 已有 |

**结论**：NOTEBOOK.md 今天「实例内单写者」，但真源是磁盘 md；要变成 facts 派生视图，动的是写侧落点 + 三处读侧 + cap/evict 执行点。

## 2. 目标态与不变量

1. **facts 是唯一真源**：`notebook_upsert` 写 `agent.focus.<key>` fact 行（`ttl_ms` = 96h；system 条目 = 24h，用行级 `ttl_ms` 区分，不新增族）。
2. **NOTEBOOK.md 降级为只读派生导出**（与 knowledge.md 完全同构）：由 facts 渲染；`file_write` 直写仍被 write-guard 拒；直写端点返回 410 + 「请 assert fact」提示（照 `api-server.ts:7627-7630` knowledge.md 的既有措辞）。
3. **cap/evict/TTL 只有一个执行点**：从 `pruneNotebookEntries` 迁到 facts 查询/渲染层（agent 上限 4、总量 16、system 优先被逐、再按 updatedAt 逐最旧）。渲染层与注入层不得各自再算一遍（否则 R2：同一不变量两套度量）。
4. **`memory_curate` 的 notebook 命名空间同线改**，不得成为第二写入口。

## 3. 写路径

- `writeNotebookEntry` 改为：assert `agent.focus.<normalizedKey>`（`ttl_ms=96h`，`state='active'`，`injection='index'`，值 = 条目正文 + `managed` 元数据）；`clearWorkingMemory` 走 supersede/revoke。
- 不变量重建（cap/evict）在**同一执行点**内完成，不再靠写后回调 `enforceNotebookLimits`（`agent.ts:8607`）与加载期 normalize（`agent.ts:1785-1786`）两处。
- 条目正文上限 `MAX_CHARS_PER_ENTRY=6000` 与 key 上限 `KEY_MAX=64` 由同一常量校验（不得在工具层与存储层各写一份数字）。

## 4. 读路径

三处改为从 facts 渲染，且共用同一个查询函数（唯一执行点）：
1. `## Notebook` 注入块（`agent.ts:5151-5205`）；
2. `notebook_read` 工具（`mailbox-tools.ts:124`）；
3. 分身共享快照（`getWorkingMemorySnapshot` → `context-engine.ts:647-652,1631-1636`）。

NOTEBOOK.md 落盘改由渲染器产出（原子写），**仅作为导出**；渲染失败/丢段 ⇒ 不覆盖（见 §5 门禁）。

## 5. 存量迁移（数据兼容性 = 第一优先级）

照 knowledge.md 先例的三条保命纪律（`knowledge-refresh.ts:64-88`）：

1. **marker 只在「全部条目落地 + 渲染回读对账通过」后才写**；否则 md 仍是唯一真值，视图保持只读。
2. **渲染出 0 条而磁盘有正文时拒绝覆盖**（facts 被重置也不丢副本）。
3. **解析失败面宁可「未迁移」不静默清空**（嵌套形态、slug 碰撞、emoji 标题——数据工程师评论已实测这批 agent 在 knowledge.md 侧 fail-closed）。

幂等：重复跑迁移不得产生重复 fact 行（按 `<agentId, normalizedKey>` 唯一）；per-row `ttl_ms` 保持迁移前语义（system 24h / agent 96h），**不给历史行补一个「开始计时的时刻」= 伪造时间**（照 `sqlite-storage.ts:1494` 既有裁定）。

演练：全部在 `sqlite3 .backup` 副本 + 109 个 agent 的真实 md 上跑，服役库只读；产出「已迁移 / 未迁移（形态原因）」清单。

## 6. observations / memory_save：**不加 state，只收口「提炼路径」**（Owner 2026-12-12 15:50 修正）

### 6.0 先说清 draft 到底是什么（代码事实，非措辞）

`facts.state` 的闭集是 `draft|active|superseded|expired`（`packages/storage/src/sqlite-storage.ts:748`），状态机只能 draft → active → superseded|expired（`:1005-1009`）。但**它的真实判据是结构轴，不是审批轴**——存量回填时（`:1489-1515`）写得很直白：

> 「**登记在闭集里**的谓词（含开放族形状）→ active；未登记的遗留谓词（实测 `memory.consolidation_suggestion` 82 行，是 dream 产物）→ draft。这是设计稿 D1「梦的整理建议不占结论表」的落实：**数据不删，但不进目录**。」

⇒ draft = 「**不进结论目录、只给审计页看**」（injection 同时被置 `audit_only`）。它从来不表示「等别的 agent 认可」。Owner 的判断成立：agent 自己的观察是私有的，不存在验证者。

### 6.1 因此本节的裁定

1. **observations 不加 `state`**。它们住 `observations.json`（`packages/core/src/memory/store.ts:535-658`，H24 起是 JSON 记录文件），与 facts 表是两个介质：观察 = 原始记录（自己用、**不自动注入**、`memory_search` 可检索），结论 = facts（带证据、进目录）。把 facts 的状态轴套到 observations 上是**同一判据两套度量**（R2），加了也不会被消费。
2. **「转正 / 晋升」这个词换掉**，改成「**提炼**」：观察被提炼成结论时才写 fact 行；**唯一提炼路径 = 写 fact**，不存在第二条「晋升到 knowledge.md」。观察本身**不需要转正也有价值**——它一直被检索到。
3. `memory_save` 的产物就是原始记录，**不进 facts**（现状即如此，工具文档原文：observations.json「not auto-injected — retrieve later via memory_search」）。
4. **数据兼容结论**：observations 侧**零迁移**——条数不变、落盘格式不变、`memory_search` 契约不变。上一版设计的「存量判 draft ⇒ 默认注入不再带出旧观察」这条行为变化**取消**（它本来就不自动注入，没有东西可过滤）。
5. draft 只在 facts 侧保留既有语义（未登记谓词 / dream 产物不进结论目录），**不用来表达「私有观察待审」**。

## 7. 验收矩阵 + 证伪

| # | 形状/场景 | 期望 |
|---|---|---|
| 1 | 全新 agent（无 NOTEBOOK.md） | upsert → facts 有行；渲染出的 md 与内存快照一致 |
| 2 | 存量 agent（16 条上限、含 system 条目） | 迁移后条数不变；cap=4/总量=16/TTL 语义不变；evict 顺序一致 |
| 3 | 嵌套/碰撞/emoji 形态 | fail-closed：不写 marker、不覆盖 md、报形态原因 |
| 4 | 迁移重复跑 | 无重复 fact 行（幂等） |
| 5 | `file_write` 直写 NOTEBOOK.md | 仍被拒（write-guard 不变） |
| 6 | observations 存量 | **零迁移**：条数与落盘格式不变；不自动注入（现状即如此）；`memory_search` 仍可搜到 |
| 7 | 多实例并发写 | facts 为唯一真源，md 由渲染产生；不再整文件 last-writer-wins 覆盖 facts |

**证伪**：把写侧退回「写 md 不写 facts」⇒ 第 1、7 格必红；把 cap/evict 留在 `pruneNotebookEntries` 而渲染层再算一遍 ⇒ 第 2 格出现两套读数即红。

## 8. 卡切建议（挂本需求，先设计后建卡）

| 卡 | 内容 | 负责人建议 | 依赖 |
|---|---|---|---|
| D1-N1 | 收口「观察 → 结论」的**唯一提炼路径**（删掉第二条「晋升到 knowledge.md」）+ 措辞改「转正」为「提炼」；observations 侧零迁移 | 数据与治理 | — |
| D1-N2 | NOTEBOOK.md → facts 写侧 + 三处读侧收口 + 存量迁移（§3–§5） | 数据与治理 | 与 N1 同负责人 ⇒ 天然串行 |
| D1-N3 | 独立验收：形状矩阵 + 证伪 + 109 agent 副本演练 | 生态与集成 | N1、N2 |

N1/N2 触碰面不同（observations 读写 vs agent.ts + store.ts + facts 写侧），但同一负责人 ⇒ 按 Owner「串行避免冲突」口径排队即可，不需要额外拆分。

## 9. 风险与回滚

- **风险 1（最大）**：`notebook-lifecycle.test.ts` 等测试锁死现有 Map/TTL/evict 语义（`store.ts:436`）；派生后这些不变量必须**换位置而不是消失**——验收第 2 格就是为此而设。
- **风险 2**：多实例并发写语义变化（md 整文件覆盖 → facts 单行写）是行为变化，需在卡面写明并给读数。
- **回滚**：迁移失败 ⇒ 不写 marker、md 保持真值 ⇒ 旧路径照常工作；代码层每项独立 commit，可单独 revert。
- **不做**：不改 `memory_search` / `recall_activity` 对外契约；不含 knowledge.md 读+写双向切换（D1 主体已完成）；不动 write-guard 与锁域。
