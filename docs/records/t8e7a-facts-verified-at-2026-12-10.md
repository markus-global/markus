# T-8e7a · facts 写侧核验归属：verified_at 由写者打戳

**卡**：`tsk_8e7a6861d01ebca1b221ab17`（reviewer: Markus 运行时工程师）
**日期**：2026-12-10
**锚（内容寻址，N1）**：
- **代码锚**：`commit:1802bee628c633e82e09c79cca329dc6d0a3a9b2` / `tree:2cf6fa2e16aff465a1566599e823a82df0bcdf52`
  —— §5 的全部验证读数在这棵树上跑出；`packages:ee9ebcaea0cfaed2d147e2270fd1d0860cd0c2e4`、`docs:790ed75fb7b010eefc2c1a80dfbf9f89765b4d28`。
- **载体 tip**：在本文件追加后前进一个 docs-only 提交（内容哈希见任务台账 `task_note`，分支 `task/tsk_8e7a6861d01ebca1b221ab17`，易变）。文档提交不改任何代码，故不重跑读数。
- 父线：`commit:1939d104`（T9 tip，本卡 rebase 基线）

---

## 1. 结论

三条现象全部收口，**唯一写者仍是 `SqliteFactService`**：

1. **一个列一个时钟**：`verified_at` 只由 `insert()` / `verify()` 打戳；调用方供 `verified_at` ⇒ `rejected`（`/verification/verified_at`），不再「静默丢失」（静默丢失会让调用方以为生效）。
2. **无 pointer 的 pass 进不来**：`validate()` 对内联 `verification` 与 `verify()` 共用同一组语义检查 —— `result ∈ pass|fail`、`verification.evidence_refs ≥ 1`、`verified_by` 非空且 ≠ `asserted_by`。T9 引入的「row 级 `source_refs` 闸 ≠ `verification.evidence_refs` 闸」两层混同已消除：**两层都要**。
3. **`work_unit_ref` 不在 inline 路径伪造**：它的语义是 verifier 的回合，assert 那一刻不可知；调用方供 ⇒ `rejected`（`/verification/work_unit_ref`），写侧不补——审计页该栏空是诚实限制。

非契约面变更：不改 `FactVerification` 类型、不改 `packages/storage` / `packages/org-manager` 导出、无 schema/DDL。

---

## 2. 影响面（谁读 / 谁写 / 多少行）

| 项 | 内容 |
|---|---|
| 表 / 列 | `facts.verification_json`（JSON 列内部形状不变）。无 DDL、无迁移、无数据换算。 |
| 写入路径 | 仅 `packages/org-manager/src/fact-service.ts`：`insert()`（assert / assertDraft / supersede 三个入口共用）与 `verify()`。 |
| 读取路径 | `api-server.ts` 审计页读 `verification_json`（已下发 verifiedAt）；`deriveStage()` 只看 `result/verified_by`；`[FACTS:]` 块只渲染 result。**读侧零改动**。 |
| 行为变化 | 带内联 `verification` 的 `fact_assert` 若缺 `evidence_refs`、或带了 `verified_at` / `work_unit_ref` / 未知键，现在**拒收**（此前被建成行且 `state=active`）。生产代码里唯一构造内联 verification 的位置是 `packages/core/src/tools/fact-tools.ts:70`（模型入参），无内部调用点。 |
| 影响行数 | 存量数据零改动（纯校验/赋值）。真库 `data.db` 未读未写。 |

---

## 3. 改动

### 3.1 `validate()`（本树 `packages/org-manager/src/fact-service.ts:442`）

内联 `verification` 的语义检查（`:549` 起，与 `verify()` 的 `:272-:309` 同组语义）：

| 检查 | 返回 | path |
|---|---|---|
| 必须是对象（非数组/非标量） | `schema_violation` | `/verification` |
| 供 `verified_at` | `schema_violation`（「写者时钟」文案） | `/verification/verified_at`（:576） |
| 供 `work_unit_ref` | `schema_violation`（「verifier 回合不可知」文案） | `/verification/work_unit_ref`（:586） |
| 白名单外未知键 | `schema_violation` | `/verification/<key>`（白名单 `:592`） |
| `verified_by` 空 | `schema_violation` | `/verification/verified_by` |
| `verified_by === asserted_by` | `self_verification_forbidden`（保留原 code/文案位置，先于 result/证据检查，与 `verify()` 顺序一致） | — |
| `result ∉ {pass,fail}` | `schema_violation` | `/verification/result` |
| `verification.evidence_refs` 为空 | `schema_violation`（明说与 row 级 `source_refs` 是两层） | `/verification/evidence_refs`（:637） |

### 3.2 `insert()`（本树 `:649`）

```ts
const verification: FactVerification | undefined = input.verification
  ? { ...input.verification, verified_at: forcedAt ?? this.now() }   // :664
  : undefined;
```

- `forcedAt` 是回放通道（supersede 重放 / assertDraft），一并遵守同一时钟口径。
- **不补 `work_unit_ref`**（verifier 回合不可知）。
- `state` 派生（`:673`）未改：已带独立核验的行仍直接 `active`；但由于 3.1 的证据闸，「无 pointer 的 pass 直接 active」的绕过已不可能。

### 3.3 文档

`docs/architecture/facts.md` 增加一段「`verified_at` 只有一个时钟，且是写者的」（+10 行），写明 inline 白名单与 `work_unit_ref` 留空是设计而非遗漏。

---

## 4. 测试（先红 → 后绿）

新增 `packages/org-manager/test/fact-service.test.ts` describe「inline verification — writer owns verified_at」（7 条）：

| 用例 | 红的时候（T9 tip 1939d104） | 现在 |
|---|---|---|
| 供 `verified_at` ⇒ rejected + 库无行 | `'asserted'`（行被建成） | `schema_violation` @ `/verification/verified_at`，`COUNT(*)=0` |
| 供 `work_unit_ref` ⇒ rejected + 库无行 | `'asserted'` | `schema_violation` @ `/verification/work_unit_ref`，`COUNT(*)=0` |
| 未知键 ⇒ rejected | `'asserted'` | `schema_violation` @ `/verification/verifier_note` |
| `evidence_refs: []` ⇒ rejected | `'asserted'`（且 `state=active`） | `schema_violation` @ `/verification/evidence_refs` |
| `result:'maybe'` ⇒ rejected | `'asserted'` | `schema_violation` @ `/verification/result` |
| 仅三键 ⇒ 落库，`verified_at ∈ [t0,t1]`（真实时钟实例）、`work_unit_ref` 缺失、落库列与内存一致 | `verified_at === undefined` | 通过 |
| `verify()` 回归：打戳 + 保留 verifier 回合 + draft→active | （夹具自身时钟 bug，见下） | 通过 |

**红/绿读数**（本机）：
- 红：`Tests 7 failed | 18 passed (25)`，7 条全部 `AssertionError: expected 'asserted' to be 'rejected'` / `expected 'undefined' to be 'string'`。
- 绿：`packages/org-manager/test/fact-service.test.ts (25 tests)` + `thread-stage.test.ts (10 tests)` = **35 passed / 0 failed**。

**旧夹具修正（被新契约打红，属「旧夹具钉的是已被关掉的洞」）**：`thread-stage.test.ts` 三处内联裁决补 `evidence_refs: ['c1']`（第 70/104/113 行原无 pointer）；第 78 行自核验用例保留原样（仍 `rejected`，行为不变）。夹具自身一处时钟 bug 一并修正：`verify()` 回归用例原用固定 `NOW=2026-11-15` 实例，`verified_at ∈ [t0,t1]` 必假，改用真实时钟实例。

---

## 5. 验证读数（全部在本交付树 `commit:1802bee6` 上跑）

| 项 | 命令 | 读数 |
|---|---|---|
| 类型 | `npx tsc -b`（整仓 project references） | exit 0（先只建 4 包会留下 cli/remote 无 dist 的假红，见 §7） |
| 架构 guard | `node scripts/architecture-guard.mjs` | exit 0；35 处命中全在白名单；契约不变量 29/29 |
| 安全 guard | `node scripts/security-guard.mjs` | ok |
| lint | `npx eslint packages/org-manager/src/fact-service.ts` | exit 0 |
| 相关族 | `vitest run`（fact-service / thread-stage / claims-policy / fact-verifier-and-hooks / knowledge-view / core fact-tools / core facts-block） | **98 passed / 0 failed**（35 + 63） |
| 全量 node | `npx vitest run --project node` | **Test Files 1 failed / 650 passed (651)；Tests 1 failed / 7968 passed / 11 skipped (7980)** |

**唯一失败**：`packages/cli/test/commands-start-integration.test.ts > auto-runs quickInit when config is missing`（`Test timed out in 60000ms`）—— 本卡未改 `packages/cli`（`git diff 1939d104..HEAD -- packages/cli packages/remote` 为空），T1/T9 已登记的 pre-existing 红。

---

## 6. facts 直写点核对（`git grep -i -E 'insert into facts|update facts'`，本树）

| 文件:行 | 性质 |
|---|---|
| `packages/org-manager/src/fact-service.ts:218` | supersede 标记旧行（唯一写者） |
| `packages/org-manager/src/fact-service.ts:336` | `verify()` 写 verdict + draft→active |
| `packages/org-manager/src/fact-service.ts:682` | `insert()`（assert/assertDraft/supersede 共用） |
| `packages/storage/src/sqlite-storage.ts:1226` / `:1237` | **T9 一次性 schema 迁移回填**（`state IS NULL` 的旧行 / 枚举兜底）。不是业务写者，guard 已白名单（`[facts-single-writer]` 命中即此）。 |
| `scripts/identity-audit.mjs:102,141-148` | 免检探针：故意造脏行验证审计页，直写 SQL、绕开 `validate`，**本卡白名单对它无效，不修**（登记在册）。 |
| `scripts/architecture-guard.mjs:159-178` | 规则文本示例串，不是写者。 |
| `packages/storage/test/**`、`packages/org-manager/test/**` | 测试夹具。 |

> 卡面原文「`packages/*/src` 生产代码里只有 FactService 三处」在 T9 落地后需按上表读作：**FactService 三处 + storage 迁移回填两处（一次性、有 marker/条件守卫、guard 白名单）**；后者不经过 `validate`，也不写业务语义。

---

## 7. 顺序约束、已知限制、回滚

**顺序硬约束（卡面）**：本卡必须与 T10（`packages/core` 的 `readVerification()` 透传）**同批发布**。只透传不落本卡 ⇒ 模型供的时间戳会被原样写进库（可伪造时间），比现状「静默丢失」更糟；只落本卡不透传 ⇒ `verified_at` 由写者打戳、审计页照旧显示，安全但 T10 的透传无意义。T10 当前 `BLOCKED`，合入时以本卡 `commit:1802bee6` 为前置。

**已知限制（登记，不做）**：
1. inline 核验行 `work_unit_ref` 恒空 —— verifier 回合不可知，不用 row 的回合顶替。
2. `packages/core/src/tools/fact-tools.ts:159` 的工具 schema 描述仍写 `{result, verified_by, evidence_refs?}`（`?` 暗示可选），与本卡「inline 必须有 pointer」不一致。属 core（运行时工程师模块），本卡不改；建议 T10 同批把 `?` 去掉并补「verified_at/work_unit_ref 不接受」一句。
3. 内联 `verified_by` 的**身份可信性**不在本卡范围：assertor 仍可写 `verified_by: 'agt_other'` 而不经该 agent 实际核验（现状语义「评审闸自证」）。本卡只收掉「无 pointer 的 pass」与「调用方伪造时间戳」。

**回滚**：纯 TS 校验/赋值 + 测试/文档，单 commit `1802bee6` 可回退（`git revert`）。无 schema、无迁移、无存量数据改动，回退后库内容不变。

**未做 / 待收**：无待补代码项（子任务全部完成）；T10 同批发布与工具 schema 文案归 T10 卡。
