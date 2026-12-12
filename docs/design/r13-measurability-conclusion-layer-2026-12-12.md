# R13 方案：可测量性先行 → 结论层收口 → 成本与死代码清理

日期：2026-12-12 · 载体：`refactor/agent-model-v1`（PR #544，唯一载体）· 前置：`docs/design/r12-facts-upgrade-compat-2026-12-12.md`、`docs/design/d1-notebook-facts-draft-2026-12-12.md`、评审稿 §6/§7

## 0. 三条判据（沿用，全文每处取舍都用它们衡量）

1. **一个动作必须有一个具名负责人**——没有负责人的动作不允许存在。
2. **一个事实只能有一个写者**——其余都是派生视图；文件是导出物，不是存储。
3. **不新增机制，除非删掉了同数量的机制**——加一行策略可以，加一套读写路径不行。

## 1. 为什么是这个顺序（第一性原理）

| 序 | 为什么在这个位置 |
|---|---|
| 1 仪表 | 成本主项是单回合体积（实测 prompt:output = 274:1），但**今天无法证明任何一刀有效**：三表三口径（7 天 pick 1 995 / mailbox 2 498 / activities 2 108）、`total_tokens` 全 0、Human Chat 被记成 `internal`。没有仪表，后面每刀都是信仰。 |
| 2 口径统一 | `ux_facts_active` 只判 `superseded_by IS NULL`，比「当前行」常量窄（`predicates.ts:123` 还要求 `deleted_at IS NULL`）⇒ **代码内真实分叉**。小且独立，先清掉，否则 T3 会在窄口径上再盖一层。 |
| 3 NOTEBOOK→focus | 结论层最大一块（写侧 + 三处读侧 + cap/evict 迁移 + 109 agent 存量）。必须在 T2 之后：否则 TTL/evict 会在两套口径上各算一遍（判据 ②）。 |
| 4 死代码清理 | **先删再搬**（奥卡姆）：TrustLevel 死字段、A2A、guest 边界都是「删/收口」，删完 T5 要搬的段更少。判死字段三证齐了才删。 |
| 5 缓存搬段 | 依赖 T1 的读数才能证明有效；依赖 T4 才能少搬一段。 |
| 6 独立验收 | 生产者 ≠ 确认者；R12 七形状矩阵重跑 + 全链证伪。 |

## 2. 六张卡的契约

### T1 · 仪表：让每一刀可测量（数据与治理）

**必须做**
1. token 汇总：`agent_activity_logs.metadata.promptTokens/outputTokens` 出 rollup（按回合 / agent / 活动类型）。⚠ 先查既有派生视图——`agent_activities.total_tokens` 原列零写者、写者是 `activity_end`，**别造第二写者**。
2. 回合口径唯一化：定义**一个**「回合」度量（建议 = work unit / pick），三表对同一窗口必须给同一个数；其余表为派生。
3. 活动类型归一：`internal` 不再吞 Human Chat（今天 `Human Chat|404` vs `chat|253` 同一件事两种类型）。

**验收（结构事实）**：同一窗口三表同数 · `total_tokens` 不再全 0（或显式声明派生视图在哪）· 类型分布读数写卡面。
**证伪**：把 rollup 删掉 ⇒ 「同窗口三表同数」必红。

### T2 · 口径统一（数据与治理）

**必须做**
1. `ux_facts_active` 索引谓词收进 `CURRENT_FACT_ROW_PREDICATE`（单一常量，`predicates.ts:123`）；索引 SQL 由常量生成，不再手写第二份。
2. dream 产物 82 行（`memory.consolidation_*`）处置二选一并写卡面：**退回 dream 流水**（默认）或**显式登记进闭集**。禁止现状（在表里、未登记、靠 draft+audit_only 隔离）。
3. 文档陈旧 3 处修：`mailbox-system.md:1593`（wakeups 不再进 mailbox）· `concurrent-processing.md:469`（`state.md` 已退场）· `architecture.md:5` / `tool-system.md:3`（Last updated）。

**验收**：索引 SQL 与常量同源 · 证伪 = 改回窄谓词 ⇒ 墓碑共存测试变红 · 行数零丢失（副本演练）。

### T3 · NOTEBOOK.md → `agent.focus.*`（数据与治理）

按 `docs/design/d1-notebook-facts-draft-2026-12-12.md` §3–§5 实施。

**必须做**
1. 写侧：`writeNotebookEntry`（`agent.ts:8593`）→ assert `agent.focus.<key>`（`ttl_ms` 96h；`managed:'system'` 条目 24h，用**行级 ttl** 区分，不新增族）。
2. 三处读侧收口共用**同一查询函数**：`## Notebook` 注入（`agent.ts:5151-5205`）· `notebook_read`（`mailbox-tools.ts:124`）· 分身快照（`getWorkingMemorySnapshot` → `context-engine.ts:647-652/1631-1636`）。
3. **cap/evict/TTL 迁到 facts 查询层唯一执行点**（今天在 `store.ts:436 pruneNotebookEntries`；上限常量 `limits.ts:699-739`：agent 4 / 总量 16 / 6000 字）。`notebook-lifecycle.test.ts` 锁的语义必须**换位置而不是消失**。
4. `memory_curate` 的 notebook 命名空间（`tools/memory.ts:762-777`）同线改，不得成为第二写入口。
5. 存量迁移三门禁（照 knowledge.md 先例）：marker 只在「全部行落地 + 渲染回读对账通过」后写 · 渲染 0 段而磁盘有正文时拒绝覆盖 · 解析失败宁可「未迁移」。109 个 agent 的真实 md 全部在副本上演练，服役库只读。

**验收**：NOTEBOOK.md 由 facts 渲染且直写被拒（write-guard 不变）· cap/evict/TTL 只有一个执行点 · 迁移前后条数一致 · 多实例并发不再整文件 last-writer-wins。
**证伪**：退回「写 md 不写 facts」⇒ 前两条必红。

### T4 · 死代码清理：先删再搬（生态与集成）

**必须做**
1. **TrustLevel 删**（U5 裁定）：判死字段三证齐（无写者 + 无读者含 web-ui 渲染 + 无已落地契约）⇒ 删提示词段（`context-engine.ts:1042-1055`）+ 类型（`:555`）+ 相关测试。
2. **A2A 废弃**（U4 裁定）：`dm:a2a` 通路 + `packages/a2a`；点对点提问改走「话题点名 + `rest(wakeOn)`」。`agent_ask_agent` 在 review/task 回合本就失败 ⇒ 无回归面。
3. **Channel member/guest**（U2 裁定）：`HumanRole` 已有 `guest`（`shared/types/org.ts:3`），Channel 层补区分；外部人永远 guest，变 member 只能显式邀请。
4. 顺带清 `task_status_update` 噪音（只通知不过回合的三个产物）。

**验收**：`dm:a2a` grep = 0 · `packages/a2a` 目录消失 · TrustLevel 三证 grep = 0 · 表驱动测试覆盖 guest/member 投递范围。

### T5 · 缓存搬段：让前缀真的稳（运行时）

**必须做**
1. 把 5 段「每回合会变」搬出 semiStable → volatile tail：About the Owner（`CE:1027`）· Organization Context（`CE:933`）· Environment（`CE:1058`）· L3 场景策略（`CE:1104`）· Activated Skills（`CE:1435`）。（TrustLevel 已在 T4 删掉，不再搬。）
2. 时间行 + locale 行补 `##` 标题，别粘在上一段 body 里（5 分钟抖动连带整段重发）。
3. 断点仍是 2 个（`CE:1687/1688`），搬段**不动**断点位置。

**验收（用 T1 的仪表读数）**：一次 `discover_tools` / 一次场景切换 / 一次改 USER.md **不再**作废整段 semiStable 前缀 · 同会话连跑 N 轮 prompt token 斜率下降 · 工具调用 id 全保留。
**证伪**：把任一段搬回前缀 ⇒ 前缀作废计数必红。

### T6 · 独立验收（验证工程师）

**必须做**：全链回归 · R12 七形状兼容矩阵重跑（副本，服役库只读）· 每卡证伪复核 · 逐条 pass/fail 报告（中文，`/Users/liuqian/.markus/shared/reports/`）。
**边界**：不改生产代码；发现缺陷只记录并回报，由对应卡返工。已知 pre-existing 红（quickInit）如实标注不算本链缺陷。

## 3. 依赖图（全串行）

```mermaid
graph LR
    T1["T1 仪表"] --> T2["T2 口径统一"]
    T2 --> T3["T3 NOTEBOOK→focus"]
    T3 --> T4["T4 死代码清理"]
    T4 --> T5["T5 缓存搬段"]
    T5 --> T6["T6 独立验收"]
```

串行理由：① Owner 口径（避免同线并行冲突）；② T3 依赖 T2 的口径统一（否则 TTL/evict 两套度量）；③ T5 依赖 T1 的读数与 T4 的删除结果；④ T6 依赖全部。

## 4. 不在本链（避免范围膨胀）

- HITL（`tsk_417600d6` → `tsk_e35b2397`）、删除异步化收口（`tsk_b31195b1`）、R9-V 验证（`tsk_5dbbf1ce`）——**已有卡**，与本链无文件耦合，可并行插空。
- U1（需求完成谁裁决）与 U3（多团队兜底转派）：机制已落地（acceptor ≠ createdBy；`resolveChannelOwner` 单 owner），剩组织口径，无代码工作。
- `memory_search` / `recall_activity` 对外契约不动；不动 write-guard 与锁域；不改 `SCHEMA_SQL` 旧谓词串。

## 5. 风险与回滚

| 风险 | 处置 |
|---|---|
| T3 的 `notebook-lifecycle.test.ts` 锁死现有 Map/TTL/evict 语义 | 验收第 3 条专门咬「语义换位置不消失」 |
| 多实例并发写语义变化（md 整文件覆盖 → facts 单行写） | 卡面写明 + 给读数；不是静默变化 |
| T5 搬段可能反而增加 volatile 段体积 | 用 T1 仪表读数判定，不看百分比 |
| 回滚 | 每卡独立 commit，可单独 revert；T3 迁移失败 ⇒ 不写 marker、md 保持真值 ⇒ 旧路径照常工作 |

## 6. 交付方式

- 全部 commit 进 `refactor/agent-model-v1`（PR #544 唯一载体），不另开 PR、不 merge、不打 tag。
- 每卡：先红后绿 + 与 CI 同序的本地门（typecheck / lint / architecture-guard / security-guard / 全量 test），读数写卡面。
- 卡面锚点只写 `commit:<sha>`（NORMS N1）。
