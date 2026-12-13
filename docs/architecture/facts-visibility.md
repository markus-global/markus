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
- 「当前行」的唯一定义 = 常量 `CURRENT_FACT_ROW_PREDICATE`
  （`packages/shared/src/facts/predicates.ts`，取值 `superseded_by IS NULL AND deleted_at IS NULL`）。
  **只允许引用，不允许再手写一份谓词**；四个读点全部引用它：
  | 读点 | 位置 | 用途 |
  |---|---|---|
  | 唯一索引 `ux_facts_active` | `storage/src/sqlite-storage.ts` 的 `rebuildFactsActiveIndex`（post-migration 重建块，:1167） | 库层执行点 |
  | `findActive`（私有） | `org-manager/src/fact-service.ts:1082` | assert / supersede 取单条当前行 |
  | `queryActive({ activeOnly })` | `org-manager/src/fact-service.ts:593`（过滤在 :620） | **facts 的唯一对外读口**：`fact_query` / 知识视图 / 焦点视图 / `[CLAIMS:]` 目录全部经它 |
  | 审计判据 #9 | `shared/src/identity-audit.ts:171` | 「同一 subject+predicate 不得有两条当前值」 |
- **例外且必须留在旧谓词的只有一处**：`SCHEMA_SQL` 里 `CREATE UNIQUE INDEX ... ux_facts_active`
  的 DDL 文本。它跑在 migrations **之前**——旧库那时还没有 `deleted_at` 列，写进新谓词就是
  `no such column`，打开即失败。升级块随后按 `sqlite_master` 实况幂等 DROP+CREATE 换成新谓词
  （见 R12-A 设计 `docs/design/r12-facts-upgrade-compat-2026-12-12.md` §2.3）。**这不是第二份语义，
  是同一份语义在「列还不存在」时刻的执行形态。**
- `deleted_at` 列是**迁移形状**（可空、无 DEFAULT）：旧库靠 ALTER 补列，旧行全 NULL = 未删除，
  与引入该列前**逐行等价**，零数据换算。唯一索引的谓词升级由 post-migration 块按 `sqlite_master`
  实况幂等 DROP+CREATE（SCHEMA_SQL 跑在 migrations 之前，那时旧库还没有该列）。
- 渲染层不靠「正文为空」判断删除：废止行（`state='superseded'`）被 `states:['active','draft']` 过滤，
  `queryActive` 的 `deleted_at IS NULL` 是第二道闸。`renderKnowledgeMd` 里的空正文 skip 只是防御。

**验收用例**（`packages/org-manager/test/knowledge-delete-writepath.test.ts`，真实 SQLite，非桩）：
- 删段返回 ok；
- 该段不再出现在 `renderKnowledgeForSubject`；
- 历史可枚举：`activeOnly:false` + `states:['active','draft','superseded','expired']` 能查到该行，
  `value` 保留原正文、`deletedAt` 有值、`supersededBy` 为空（删除不是「被新版取代」）；
- `fact_assert` 仍然拒绝空正文（证明没靠放宽 `validateProse` 糊过去）；
- 删段后重写同名段不撞 UNIQUE（墓碑行不占「当前行」槽）。

## 四之四、审计判据 #9 的「当前行」口径（R2 收口 + 双向回归锁）

**缺陷形态**：判据 #9「同一 subject+predicate 多条 active（结论有两个当前值）」原先只用
`WHERE superseded_by IS NULL`。而 `retract()` 的墓碑行 **`superseded_by` 仍为 NULL**（见四之三），
于是「删段 → 重写同名 predicate」这个**合法**操作会让墓碑行与新当前行同时被算作当前值 ⇒
对做过删段的库**报假违规**。同一个不变量「当前行」有两套判据 = R2。

**收口**：判据 #9 改为引用 `CURRENT_FACT_ROW_PREDICATE`，与索引 / 读口同口径；
老库靠 `requiresColumn: { table: 'facts', column: 'deleted_at' }` 降级跳过。

**双向回归锁**（`packages/shared/test/identity-audit-rule9-current-row.test.ts`，真实 SQLite；
夹具**故意不建**唯一索引 —— 审计正是索引之外的第二道闸，索引在夹具里会先把样本拒之门外）：

| 守卫 | 断言 | 靶向变异 ⇒ 只有它红 |
|---|---|---|
| A 假违规必须消 | assert → retract（墓碑）→ 重写同名 predicate ⇒ 判据 = 0；同一夹具旧谓词 = 1 | 判据退回旧谓词 ⇒ A 红（`expected 1 to be +0`） |
| B 本职不能丢 | 两条真当前值（绕过索引）⇒ 判据 = 1；正确取代其一 ⇒ 0 | `HAVING n > 9999`（永不咬人）⇒ 只有 B 红 |
| C 单一来源 | 判据 SQL 引用常量，且整条 SQL 里 `superseded_by IS NULL` 只出现一次 | 手搓第二份谓词 ⇒ 只有 C 红（`expected 2 to be 1`） |
| D 老库降级 | 声明 `requiresColumn`；老形状表直跑新 SQL 必抛 `no such column` | 摘掉 `requiresColumn` ⇒ 只有 D 红 |

A 的失效模式必然连带 C/D 红（旧谓词既不引用常量、也不含 `deleted_at`）—— 那不是冗余，
是同一回归在三层（行为 / 单一来源 / 降级）分别被抓住；而 C、D 各自能在 A 绿时单独红，
证明它们不是 A 的同义重复。

**同文件其余规则的逐条扫描结论**（只改有实际证据的项）：

- 判据 1/2/5/11/14/15 读 `mailbox_items`、判据 3 读 `work_units`，不涉及 facts 的当前行。
- 判据 6（无来源身份）/ 7（无 `source_refs`）/ 8、12、13（`verification_json`）/ 10（谓词闭集）
  读 `work_unit_ref` / `source_refs_json` / `verification_json` / `predicate` ——
  **`retract()` 一个都不改**（只改 `state` / `superseded_at` / `deleted_at`）。
  墓碑行仍是「必须可追溯、可解释」的历史事实，把这些列上的残缺算违规是对的，故**不改**。
- 结论：本文件里唯一依赖「当前行」语义的规则就是 #9，已收口。

## 五、验收

- 「当前行」单一来源：`git grep -n "superseded_by IS NULL" -- 'packages/*/src/**'` 只应命中
  `facts/predicates.ts` 的常量声明与 `SCHEMA_SQL` 的迁移前形态（附注释），其余全是引用。
- 判据 #9 双向锁：`npx vitest run packages/shared/test/identity-audit-rule9-current-row.test.ts`。
- `git grep -n "visibility" -- 'packages/*/src/**'`：读过滤只在 `buildVisibilityPredicate`。
  其余命中是类型 / 族策略数据 / 迁移 / 写侧 scope 派生（「谁拥有这行」，不是「谁能读」）。
- 行为用例（`packages/org-manager/test/facts-visibility-pull.test.ts`）：
  ① private 不出现在他人视角 ② team 对同团队可见、无关团队不可见 ③ 拉取一次 +1。
- fresh vs upgraded schema：`fact_pull_counts` 走 `SCHEMA_SQL` 的 `CREATE TABLE IF NOT EXISTS`
  （fresh 与升级都建）；`visibility` NULL 安全网幂等。
