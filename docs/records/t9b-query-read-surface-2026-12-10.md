# T9b 读口收尾交付（2026-12-10）

> **读数署名（2026-12-10 17:0x 应运行时工程师要求显式化）**
> 本报告与 `task.completion_evidence`（`fact_0b8318c000b12d436e129e1d`）中的**全部实测数字**
> —— `220 行`、`13→19 列`、`audit_only 216 / index 4 → prereq 134`、`marker processed=134/total=220`、
> `复跑 skipped`、`124 passed` —— 都是**卡主（assignee，我本人）在本工作树 `commit:7187a40d` 上跑的**，
> 属 **assignee assert**。
> **运行时工程师没有在这些数字上跑过任何命令**（未执行 `git show` / `git diff --numstat` / `tsc -b` / 任何测试），
> 因此**不得**把本报告任何读数写成「由运行时工程师复算 / 复验 / 复核」。
> 该 `completion_evidence` 上的外部核验只有一条：`verification.verified_by = agt_d7f911…`（研发负责人，
> 依据是他自己在同工作树跑出的 review note），与本报告读数无关。
> 需要独立读数的场合，规格是「先看红 → 给命令 → 给读数」，由真正跑过的人署名。

**卡**：`tsk_6468a5f10c09a02016421de7`（T9b，唯一载体；分支/PR 复用 T9 载体线）
**基线**：T9 tip `commit:1939d104`（`packages@11560679` / `scripts@6695a350` / `tree:538e058c`）
**范围**：只动读 API（`FactQuery` 形状 + `queryActive` 归一化）、族策略表一处取值、以及 ⑧ 的策略对账迁移。
**不动**：DB schema（不增不删列）、写路径、模型面工具 schema（`fact-tools.ts` 的 `active_only` 删除归 T10，与 `claim_get(id)` 同批）。

---

## 1. 结论

| 项 | 状态 | 判据（可复算） |
|---|---|---|
| ① `orderBy` 三值（含 `created_at_asc`） | 完成 | 三值顺序在测试里冻结成**字面量清单**（`fact-query-contract.test.ts`）；未知值抛错 |
| ② `FactQuery.excludeSubject` | 完成 | 同一 WHERE `NOT (subject_kind=? AND subject_id=?)`；`limit=2` + 4 条靠前者被排除时仍取到 2 条（内存丢弃式实现返回 0 ⇒ 必红） |
| ③ 过滤型参数 fail-closed | 完成 | `limit ∈ {0,-1,1.5,1001}` / `states:[]` / `injections:[]` / 未知 `orderBy` / `viewer.agentId=''` / `teamIds:['']` 全抛 `InvalidFactQueryError`，文案含允许值 |
| ④ 模型面 `fact_query` 键白名单 | 完成（结构锁） | AST 读 `fact-tools.ts`：键集合 = 六键白名单 ∪ `{active_only}`（T10 待删）；`states/viewer/orderBy/includeExpired/injections` 一个都不在 |
| ⑤ 消费点归类不变量 | 完成 | AST 扫描 `packages/*/src` + `scripts/*` ⇒ 逐文件 `{6 packages + 3 scripts} = 9`，写死期望集合 |
| ⑥ `task` 族 `injection: audit_only → prereq` | 完成 | 族策略一处取值；`task.*` 断言 `prereq` 且 `injections:['index']` 取不到、`injections:['prereq']` 取得到 |
| ⑦ `audit_only` 文案面 | 完成 | 见 §5（历史 `docs/records/t9-*.md` 只追加勘误，不改写） |
| ⑧ 策略对账迁移（a+d） | 完成 | 真实副本：旧策略 `audit_only 216 / index 4` → 纠正 `prereq 134`；marker `processed=134, total=220`；复跑 skipped |

**tsc**：`pnpm exec tsc -b packages/storage packages/core packages/org-manager` → exit 0。
**测试**：11 个相关测试文件 **124 passed / 0 failed**（storage: facts-migration 5 / facts-schema 19 / facts-policy-reconcile 2；org-manager: fact-service 18 / claims-policy 11 / fact-verifier-and-hooks 16 / thread-stage 10 / fact-query-contract 11；core: fact-query-read-surface 5）。
**architecture-guard**：`35 处命中全部在已登记白名单内；契约不变量 29/29` —— 条数不减（脚本未改）。

---

## 2. ① orderBy 第三值

`FactQuery.orderBy: 'predicate_asc' | 'created_at_desc' | 'created_at_asc'`，SQL 走 `Record<FactQueryOrderBy, string>`
（**不是** `if/else + 兜底`：漏一个成员就是 `tsc` 报错，而不是静默落进字典序）。

- `predicate_asc`（缺省）→ `predicate ASC, created_at ASC`
- `created_at_desc` → `created_at DESC, predicate ASC`
- `created_at_asc` → `created_at ASC, predicate ASC`（「**目录＝最老优先**」，T10 目录 C2 的唯一合法表达）

未知值在归一化入口抛 `InvalidFactQueryError`，文案列出三个允许值。

---

## 3. ② excludeSubject（只留 port）

```ts
excludeSubject?: { kind: FactSubjectKind; id: string }
```
- 与其它条件**同一条 WHERE**（`NOT (subject_kind = ? AND subject_id = ?)`）；
- `kind ∈ SUBJECT_KINDS`、`id` 非空，否则抛错（不静默退化成「不排除」）；
- **不进模型入参**（④ 的键白名单里没有它）。
- 判据：`limit=2`，4 条 `agt_a` 的行走字典序排在最前 —— 若实现是「先取 L 再内存丢弃」会返回 0 条，测试必红。

---

## 4. ③ 单一归一化入口（fail-closed）

`normalizeFactQuery()` 是**唯一**入口，`queryActive` 只认归一化结果。被关掉的三个 fail-open：

1. `limit: 0` —— 旧实现 `Math.max(1, Math.min(limit ?? 200, 1000))` 把它静默变成 1 行（比截断更危险：调用方以为拿到了全量）。现为 `[1,1000]` 整数，其余抛错。
2. `states: []` —— 旧实现 `if (states.length > 0)` 把「什么都没选」读成「不限状态」。现为抛错。
3. `injections: []` —— 同构洞，同一个入口一起关。

另加：`viewer.agentId` 空白、`viewer.teamIds` 含空串（空 team id 会匹配**所有** team 作用域行）、未知 `orderBy`、非法 `excludeSubject`。
所有文案都给出允许值（模型可照它改调用，而不是靠猜）。

数据级断言：`SELECT COUNT(*) FROM facts WHERE created_at IS NULL OR julianday(created_at) IS NULL = 0`（排序依赖它的可比性）。

---

## 5. ④ ⑤ 结构不变量（AST，不 grep）

新文件 `packages/core/test/fact-query-read-surface.test.ts`（5 tests，用 `typescript` 编译器 API 读源码）：

**④** 找到 `name: 'fact_query'` 的工具字面量 → 读 `inputSchema.properties` 的键：
- 允许 = 六键白名单 `{subject_kind, subject_id, predicate, predicate_prefix, fact_id, limit}` ∪ `{active_only}`；
- `active_only` 是 **T10 的既定删除项**（必须与 `claim_get(id)` 同一提交）。本卡不删它，但锁死「**不许出现第二项**」：`extras ⊆ {active_only}` 且 `extras.length ≤ 1`；
- 反向：`states / viewer / orderBy / includeExpired / injections` 一个都不许出现（当前全不在）。

**⑤** `queryActive(` 的消费点 = 冻结集合，**逐文件**比对（不是只断总数）：

| 文件 | 调用数 |
|---|---|
| `packages/core/src/agent-manager.ts` | 1 |
| `packages/core/src/tools/fact-tools.ts` | 1 |
| `packages/org-manager/src/api-server.ts` | 1 |
| `packages/org-manager/src/routes/tasks.ts` | 1 |
| `packages/org-manager/src/task-service.ts` | 2 |
| `scripts/migrate-claims-2026-12-10.mjs` | 3 |
| **合计** | **9（packages 6 + scripts 3）** |

为什么用 AST 而不是 `git grep`：`scripts/architecture-guard.mjs` 的 check fixture 里就有 `queryActive({...})` 的**字符串**，grep 会把它算成调用点（假红）；AST 只认 `CallExpression`，声明（interface 方法签名）与实现（方法声明）天然不是调用 —— 也不用维护「排除 `core:212` / `om:349`」的豁免名单（本文件另有反向断言：这两个文件必须**不在**调用点集合里）。

**⑤a / ⑤b（已随 T9 落地，本卡不重复执行）**：`scripts/migrate-claims-2026-12-10.mjs` 的三处读点已显式 `states:['active','draft']` + 存在性检查 `includeExpired:true` + `rejectedByCode` 计数（`commit:c18e3858`，`scripts@6695a350`）。判据：存在性 ≡ `findActive`（含 draft、含 TTL 已过期但 state 仍 active），与写入路径的 `must_supersede` 判定同语义 —— 否则前次部分运行留下的 draft 被漏判，再 assert 撞 `must_supersede`，幂等性破。

---

## 6. ⑥ `task` 族 injection → `prereq`

`packages/shared/src/facts/predicates.ts`：`task` 族 `injection: 'audit_only' → 'prereq'`，summary 改为
「卡证据（完成证据 / 驳回理由）；评审闸自动落行，提交/打回前按 prereq 注入（reviewer 看得到未核验的 draft），不进每回合目录」。

理由：族 summary 原本写「不进提示词」，而 reviewer 读卡证据的路径实际按 prereq 读 —— 同一行为两个说法（R1）。
**目录（index）仍不读 task 族**，所以卡证据依旧不进每回合上下文；变化只在「提交/打回前的评审前置」。

连带：
- 未登记遗留谓词兜底仍是 `draft + audit_only`（`sqlite-storage.ts:1244` 不动）；
- `task.acceptance` 的显式 `injection:'prereq'` 保留（与族默认一致，让这条谓词在表里自解释）；
- `claims-policy.test.ts` 的 `task.*` 用例改成断 `prereq` **而不是删掉**（守的仍是「不进目录」），并补了正反两条（`index` 取不到 / `prereq` 取得到且含 draft）。

---

## 7. ⑦ `audit_only` 文案面

| 位置 | 处置 |
|---|---|
| `shared/src/facts/predicates.ts`（族表注释 :87、族策略 :148、`task.acceptance` 注释 :345） | 已改（task 族 → prereq） |
| `org-manager/src/fact-service.ts`（review-gate 族注释） | 族名与语义一并更新 |
| `org-manager/test/claims-policy.test.ts`（测试名 + 断言） | 改名 + 断 `prereq`（不删） |
| `storage/src/sqlite-storage.ts`（回填注释 :1220） | `task.* → prereq` |
| `storage/test/facts-migration.test.ts`（:99-100） | 断 `prereq` |
| `storage/test/facts-schema.test.ts:57`（`DEFAULT_CLAIM_COLUMNS` 夹具） | **保留**：夹具只验证「六列必须非空」，`audit_only` 仍是合法枚举值，改成 prereq 不增加任何信号 |
| `docs/design/agent-model-review-2026-12-10.md:612` | 已改：`audit_only` 行改为「未登记遗留谓词」，prereq 行补 `task.completion_evidence` / `rejection_reason` |
| `docs/records/t9-claims-migration-2026-12-10.md`（:37/:72） | **保留原样**，只在 §8 追加勘误（不批准追改历史） |

---

## 8. ⑧ 策略对账迁移（裁定 a + d）

**风险**：`facts.state`/`injection` 的一次性回填只在「补列那一次」跑，取值取的是**当时代码里的族策略**。若旧版先部署并重启过，`task.*` 会被写成 `audit_only`；族策略改成 `prereq` 后，评审前置按 prereq 读 ⇒ reviewer 静默看不到升级前的卡证据（台账不报错，只是少几行）。

**实现**（`packages/storage/src/sqlite-storage.ts`，仅一个执行点）：
- 逐谓词用 TS `resolveFactPredicate` 重算 `facts.injection` 并纠正（SQL 里**不**写族名前缀）；
- 纠正后**断言不一致数 = 0**，非 0 抛错（启动失败要显式 + 修复路径 = 修好策略/数据后重跑迁移）；
- marker 写 `data_migrations`（id 命名空间隔离；runner 只读写自己注册的 id，不共享行）：
  `status='done'`, `processed=纠正行数`, `total=扫描行数`, `updated_at=对账时刻`；
- marker 存在 ⇒ **不再重算**（启动侧只读 marker）。理由：`injection` 此后只有唯一写者（FactService 的 insert / backfill / reconcile），迁移后不可能自己漂移；每次启动重扫只是把「跑过迁移没有」换个说法，还要付全表扫描。
- 未登记遗留谓词兜底 `audit_only` 不变。

**真实数据副本读数**（`/tmp/t9b-reconcile`，只读导出 `~/.markus/data.db` 的 facts 220 行 → 旧 schema 新库 → `openSqlite()` 同一条升级路径）：

```
[1] live facts export: 220 rows, 13 columns
[3] after upgrade: facts columns=19
[3] byInjection = audit_only 82 | index 4 | prereq 134
[3] byState     = active 138 | draft 82
[3] marker(首次打开，回填已用当前策略所以 0 行待纠正) = {done, processed:0, total:220}
[3] created_at 不可解析 = 0
[4] 模拟旧策略回填(task.* → audit_only) = audit_only 216 | index 4
[5] 对账后            = audit_only 82 | index 4 | prereq 134
[5] marker after reconcile = {done, processed:134, total:220}
[5] task.* 仍非 prereq = 0 ；memory.consolidation_suggestion = audit_only 82
[6] 复跑：marker 不变 {done, processed:134, total:220}；手工改成 index 的行仍是 index（未重算）
```

> 说明：纠正行数 134 = `task.completion_evidence` 103 + `task.rejection_reason` 31（真实库当前分布）。卡面早前估的「81 行」来自更早一次读数，以本次 220 行实测为准。

**勘误（对 `docs/records/t9-claims-migration-2026-12-10.md`）**：该文 §2 记载 `task.* → audit_only` 为当时的族默认。T9b ⑥ 起 `task` 族默认是 `prereq`；���充在旧版本上跑过的库由 ⑧ 的 marker 守卫对账迁移纠正（本次真实副本 134 行）。该文正文保留原样。

---

## 9. 先红后绿（读数）

把 `FACT_QUERY_ORDER_SQL.created_at_asc` 临时改成 `'created_at DESC, predicate ASC'`：

```
✓ predicate_asc（缺省）= 字典序
× created_at_asc = 最老优先（顺序 ≠ 字典序）
✓ created_at_desc = 最近优先
...
Test Files 1 failed (1) | Tests 1 failed | 10 passed (11)
AssertionError: expected [ 'agent.procedure.p_c', …(2) ] to deeply equal [ 'agent.procedure.p_b', …(2) ]
```

还原后：`Tests 11 passed (11)`；全量相关集合 `Test Files 11 passed (11) | Tests 124 passed (124)`。

---

## 10. 已知限制 / 留给下游

1. **模型面 `active_only` 仍在**（④ 只锁「不许新增」）。删除必须与 T10 的 `claim_get(id)` **同一提交** —— 否则「取代历史」没有任何合法通道。T10 落地后 ④ 的 `PENDING_REMOVAL_IN_T10` 置空即完全相等。
2. **T10 C1-b 的旧文**（「加 states」）本卡未按它落：研发负责人 16:55 已明确作废。
3. **`[FACTS:]` / 目录不渲染 fact id**（`facts-block.ts`）⇒ `claim_get(id)` / `fact_verify` 目前不可达。归 T10，本卡只记约束（完整 id、禁缩写、页脚不写 `claim_get`）。
4. **目录上线初期 index+active 近乎空集属预期**：真实库 index 只有 4 行（`agent.capability_claim` 3 + `work.defect_class` 1），且 `work.defect_class` 是需第二核验的族（先 draft）。不是缺陷，是迁移尚未产生结论。
5. **完整 `.backup` 副本未跑**（同 T9 的 known issue）：本轮仍是「受影响表只读导出 + 旧 schema 重放」，不是 13.2GB 全量副本。
6. **⑧ 的写入发生在存储迁移块里**（与 T9 的一次性回填同形），因此 `architecture-guard` 的 `facts-single-writer` 会在 `sqlite-storage.ts` 命中一条 `UPDATE facts`（该命中已在既有白名单内，条数未变）。边界要写清：这是**迁移期**写入，不是运行期写路径；运行期 `facts` 的写者仍只有 `FactService` 一个。若将来要做运行期对账，必须先补 repo（R1 信号），不能在存储层加常驻写者。

---

## 11. 复现命令

```bash
# 类型 + 相关测试
pnpm exec tsc -b packages/storage packages/core packages/org-manager
pnpm exec vitest run \
  packages/storage/test/facts-migration.test.ts \
  packages/storage/test/facts-schema.test.ts \
  packages/storage/test/facts-policy-reconcile.test.ts \
  packages/org-manager/test/fact-service.test.ts \
  packages/org-manager/test/claims-policy.test.ts \
  packages/org-manager/test/fact-verifier-and-hooks.test.ts \
  packages/org-manager/test/fact-query-contract.test.ts \
  packages/org-manager/test/thread-stage.test.ts \
  packages/core/test/fact-query-read-surface.test.ts

# 结构门禁
node scripts/architecture-guard.mjs

# ⑧ 真实副本演练（只读导出真实库 → /tmp 旧 schema 库 → 升级 + 对账）
MARKUS_HOME=/tmp/t9b-reconcile/run node /tmp/t9b-reconcile/rehearse.mjs <worktree>
```
