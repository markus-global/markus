# facts 可见性策略与拉取率指标（D1 第 6 步）

> 状态：已落地（tsk_96d61ec561c9afe03dbc07b1）。取代此前「三处各自内联过滤 if」的形状。
> 关联：`docs/architecture/facts.md`（结论表本体）、`docs/design/agent-model-review-2026-12-10.md` §8 D1。

## 一、一个不变量，一个执行点

**「谁能读一条结论」只有一维：读者集合（audience）。** 注入（`## Your Knowledge` / `[CLAIMS:]`）、
REST（`/api/facts`、`/api/agents/:id/memory`）、web-ui 记忆 tab 是**同一个读者集合的三个面**，
不是三个独立策略。

- **声明点**：`packages/shared/src/facts/predicates.ts` 的 `FACT_VISIBILITY_POLICIES`。
  每档 `visibility` 一行：`audience`（`self` / `team` / `org`）+ 一句话 `summary`。
- **执行点**：`packages/org-manager/src/fact-service.ts` 的 `buildVisibilityPredicate(viewer)`。
  SQL WHERE 由策略表派生；所有读路径都经 `queryActive({ viewer })` 走到这里。
- **禁止**：在任何读层再写一套 `if (visibility === ...)`。加一档可见性 = 加一行策略，
  不是加一条 OR。

为什么不把 `injectable` / `webUiVisible` 拆成独立字段：它们在当前三档里与 `audience`
**同源**，拆开只会制造三个必须同步维护的恒定值（恒定值字段一律删）。若将来某档需要
「可读但不可注入」，那是一个**新维度**，应当显式引入并写清语义，而不是靠复制字段。

为什么不加 `public`：单 org 部署下 `org` 已等于「全员」。`public` 会是**没有读者**的
不可达档位 —— 一个永远进不去的状态 = 一个没人能验证的语义。若将来出现跨 org 读者，
那是新增一维 scope，不是给这张表补一行。

## 二、三档矩阵

| visibility | audience | 谁能读 | 谁能被注入 prompt | 谁能在 web-ui 看见 |
|---|---|---|---|---|
| `private` | `self` | scope 内的 agent 自己（`scope_kind='agent' AND scope_id=自己`） | 同上 | 同上 |
| `team` | `team` | 同团队成员（`scope_kind='team' AND scope_id IN viewer.teamIds`）；历史行 `scope_id=''` 视为未记录归属（只可能来自迁移） | 同上 | 同上 |
| `org` | `org` | 全员 | 同上 | 同上 |

三列的读者集合**恒等**（这就是「一个不变量」）。`injection` 列（`index`/`pull`/`prereq`/`audit_only`）
是**正交**的另一维：它决定「是否进提示词」，visibility 决定「谁能进」。两者不可混用。

### 三视图如何共用同一执行点

- **注入**：`queryClaimsDirectory` / `[FACTS:]` provider / `buildKnowledgeViewFromFacts`
  都调 `queryActive({ viewer })`。
- **REST**：`/api/agents/:id/memory` 经 `ClaimsMemoryReadSource.read()`（内部 `queryActive({ viewer })`）；
  `/api/facts` 是 owner/admin 审计口，**故意**不传 viewer（显式能力，不是漏洞）——
  它读全量是「审计」这一档的显式语义，而不是「忘了过滤」。
- **web-ui**：记忆 tab 消费 `/api/agents/:id/memory`，服务端已按 viewer 过滤；
  前端不再筛一遍，也不需要（`packages/web-ui` 不能 import `@markus/shared`，
  策略枚举在 web-ui 侧只以 API 返回值为准）。

## 三、拉取率指标

**读点两个**（不是「每次 queryActive 都算」）：

1. `inject` —— 一条结论被**渲染进 prompt**：`queryClaimsDirectory` 返回的前 `maxRows` 行。
2. `search` —— 一条结论被 **memory_search 命中**：`ClaimsMemoryReadSource.read()` 在有 `text`
   的真检索时返回的条目。

**落点**：独立表 `fact_pull_counts(fact_id, kind, count, last_at)`，主键 `(fact_id, kind)`。
**唯一写者**：`SqliteFactService.recordFactPull(factIds, kind)`（UPSERT 累加，同批重复 id 只记一次）。
**查询面**：`/api/facts` 每行带 `pulls: { inject?, search? }`（owner/admin 审计页可见）。

为什么不给 `facts` 加聚合列：结论表由触发器 `facts_no_rewrite` 守着**不可改写**。
把计数器写进那一行就是给不可变表开一个可变洞。独立表 + UPSERT，计数器自己的写者只有一个。

判据：一条从未被拉取的结论在审计页显示 `pulls: {}` —— 「被写下来但没人用」的结论
因此可见，而不是静默躺在表里。

## 四、迁移（显式默认值，不依赖 NULL 语义）

- `facts.visibility` 列由 `ALTER TABLE` 补（可空是**迁移形状**，不是写入形状）。
- 旧行一次性回填 `'team'`（T9 口径，与 `scope_id=''` 的历史语义一致）。
- **幂等安全网**：每次 `openSqlite()` 跑 `UPDATE facts SET visibility='team' WHERE visibility IS NULL`。
  风险形态：库先升级过（`state` 列已存在）但 `visibility` 仍为 NULL（半升级 / 迁移中断）。
  NULL 在 `buildVisibilityPredicate` 里匹配不到任何一档 ⇒ 对所有人不可见（静默消失）。
- 新行的 `visibility` 由**谓词族策略**决定（`resolveFactPredicate`），不由 payload 指定 ——
  否则「策略」就不是数据了。

`facts_no_rewrite` 的 WHEN 子句只覆盖结论性列，`visibility` 不在其中，所以上述 UPDATE 合法。

## 四之二、`inject` 的口径与唯一写入点（第 2 轮返工）

**口径**：`inject` = 一条结论**本回合被渲染进 prompt 一次**。当前有两个注入块，两者都计：

| 注入块 | 由谁渲染 | 计数行 |
|---|---|---|
| `[CLAIMS:]` 目录 | `queryClaimsDirectory` 返回的前 `maxRows` 行 | 被渲染的那些行 |
| 视图①`## Your Knowledge` | `buildKnowledgeViewWithIds` 渲染出的段（删除段由 state/deleted_at 过滤，不靠「正文为空」） | 被渲染的那些行 |

**唯一写入点**：`agent-manager.applyFactsCapability` 里的 `recordInjection`（`'inject'` 字面量只此一处）。
两个注入块都只经过它；`queryClaimsDirectory` 与 `buildKnowledgeViewWithIds` 是**纯查询/纯渲染**，
不写计数 —— 它们在 L2 验收与 `scripts/l2-*` 里也被调用，若自带副作用，「查询一次」就成了一次假注入。

**为什么之前错**：第一版在 `queryClaimsDirectory` 与 `agent-manager` 两处对**同一批 rows** 各记一次
⇒ 一次 `[CLAIMS:]` 注入在账上变成 2 次，而视图①恒为 0（被命名却没有读者）。同一事件两个写者，
uri 台账失真 —— 这正是本卡要收口的那类缺陷。

**验收用例**（`packages/org-manager/test/facts-visibility-pull.test.ts`）：
- 「目录查询 0 次写 + 装配点 1 次写 ⇒ 每行 inject 恰好 1」：把 `recordFactPull` 加回查询面，该用例第 ①段立刻红。
- 「视图①渲染 N 段 ⇒ factIds=N，装配点记账 ⇒ 1」：已被删除（deleted_at 非空）/已取代（superseded_by 非空）的行不进 `factIds`。

## 四之三、删除 = 墓碑事件，不是「空正文的事实」

**口径**：删除一个 knowledge 段（`memory_update` 的 remove 动作）是**删除事件**，落地为
`SqliteFactService.retract({ factId, reason })` 单事务：该行 `state` 从 `active`/`draft` 转为
`superseded`、`superseded_at`/`deleted_at` 置时间戳；**`value_json` 不动**（历史仍可解释）。

**为什么不能写成 `supersede(value:'')`**：`agent.procedure.*` / `agent.conclusion.*` 开放族的值校验器
`validateProse` **拒绝空正文**（这是对的：一条空结论不是结论，`fact_assert` 也必须拒）。因此
「删除」不能用「写一条空正文的新事实」表达 —— 那会把两套判据放在同一个不变量上（R2）：
删除路径写空正文，准入路径拒空正文，只要迁移完成，生产上删段就会被自己的校验器拒掉。

**一个写者 / 一处判据**：
- 「当前行」= `superseded_by IS NULL AND deleted_at IS NULL`。该读判据同时出现在三处（唯一索引
  `ux_facts_active`、`findActive`、`queryActive(activeOnly)` 的 where）——三处同字面值，改一处就一起改。
- `deleted_at` 列是**迁移形状**（可空、无 DEFAULT）：旧库靠 ALTER 补列，旧行全 NULL = 未删除，
  与引入该列前**逐行等价**，零数据换算。唯一索引的谓词升级由 post-migration 块按 `sqlite_master`
  实况幂等 DROP+CREATE（SCHEMA_SQL 跑在 migrations 之前，那时旧库还没有该列）。
- 渲染层不靠「正文为空」判断删除：已删行因 `state='superseded'` 被 `states:['active','draft']` 过滤，
  `queryActive` 的 `deleted_at IS NULL` 是第二道闸。`renderKnowledgeMd` 里的空正文 skip 只是防御。

**验收用例**（`packages/org-manager/test/knowledge-delete-writepath.test.ts`，真实 SQLite，非桩）：
- 删段返回 ok；
- 该段不再出现在 `renderKnowledgeForSubject`；
- 历史可枚举：`activeOnly:false` + `states:['active','draft','superseded','expired']` 能查到该行，
  `value` 保留原正文、`deletedAt` 有值、`supersededBy` 为空（删除不是「被新版取代」）；
- `fact_assert` 仍然拒绝空正文（证明没靠放宽 `validateProse` 糊过去）；
- 删段后重写同名段不撞 UNIQUE（墓碑行不占「当前行」槽）。

## 五、验收

- `git grep -n "visibility" -- 'packages/*/src/**'`：读过滤只在 `buildVisibilityPredicate`。
  其余命中是类型 / 族策略数据 / 迁移 / 写侧 scope 派生（「谁拥有这行」，不是「谁能读」）。
- 行为用例（`packages/org-manager/test/facts-visibility-pull.test.ts`）：
  ① private 不出现在他人视角 ② team 对同团队可见、无关团队不可见 ③ 拉取一次 +1。
- fresh vs upgraded schema：`fact_pull_counts` 走 `SCHEMA_SQL` 的 `CREATE TABLE IF NOT EXISTS`
  （fresh 与升级都建）；`visibility` NULL 安全网幂等。
