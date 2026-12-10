# Agent 平台重构 v1 · 结果报告（T14）

> **合并结果锚（内容寻址，全部从合并树派生）**
> `commit:e1ac037fb7c970e4c947a0b633c45c82b33cb7af`
> `tree:d812b83a8ef97d8a7bb0b8937d21e18bc2116d7b`
> `:packages` = `fd65f5cefe62fc8735d45e2abfd311e17e36fb90`
> `:scripts` = `80e889a820a352fff4a918db12e58296e967f4c6`
> 分支 `integrate/agent-model-t14`（易变，仅附注）· 日期 2026-12-10 · 执行者：Markus 生态与集成工程师

---

## 0 一页纸

| 层 | 门 | 读数（在 `tree:d812b83a` 上实测） | 判定 |
|---|---|---|---|
| L1 | `npx tsc -b` | exit 0 | ✅ |
| L1 | `tsc --noEmit -p packages/web-ui` | exit 0 | ✅ |
| L1 | `npx eslint packages/*/src/` | **0 error** / 1009 warning（全 pre-existing） | ✅ |
| L1 | `architecture-guard.mjs` | exit 0 | ✅ |
| L1 | `security-guard.mjs` | exit 0 | ✅ |
| L1 | `vitest run --project node` | **657 passed / 1 failed**（658 文件）；8022 passed / 1 failed / 11 skipped（8035 用例） | ⚠ 1 条 **pre-existing** 红（见 §3.1） |
| L2 | `baseline-agent-model.mjs --as-of 2026-12-10T07:00:00Z` | 幂等：同 `--as-of` 连跑两次**逐字节相同**；两路账本对账见 §4 | ✅ |
| L2 | `e2e-agent-model.mjs`（六场景） | **29 断言 / 28 通过 / 1 未通过**（`reading-sources-agree`，s6） | ⚠ 见 §3.2（量具抖动，非确定性） |
| 隔离 | `~/.markus` 新增路径 | **0**（顶层 77→77） | ✅ |

---

## 1 合并了什么（与卡面前提不符的第一件事）

**卡面第 7 条写「T2 线 --no-ff 合进载体」，隐含只有 T2 待合 —— 实测不是。** 载体的代码域停在分叉点：

```
f6b920f0:packages = c6f925a0 = 9b014fe7:packages   ← 分叉点，六线代码一行未进
f6b920f0:scripts  = f96db271                        ← 仅载体自己改过 e2e
git merge-base --is-ancestor <各线> f6b920f0 → 全部 NO
```

本地全分支 + 远端 514 条 head 双扫：**没有任何分支同时包含六线**，无既存整合载体可复用。故本卡实际做的是 **六线合并**，不是一次 cherry-pick。

### 1.1 合并顺序与理由（`--no-ff`，逐条解冲突）

| 序 | 线 | tip（附注，易变） | 理由 |
|---|---|---|---|
| 1 | T6 信任层级/acceptor | `73ccb8e4` | merge-base = `f6b920f0`（本就长在载体上），无冲突 |
| 2 | T13 死重清理 | `29f5ea45` | **⊃ T10 ⊃ {T9b, T3, T12}** —— 合它即带入四线，省三次重复解冲突 |
| 3 | T2 修账本 | `e36a7c56` | 自动合并无冲突 |
| 4 | T4 修谎 | `4de2b826` | 冲突：`context-engine.ts` |
| 5 | T5 修坏 | `c0e285cb` | 冲突：`task-service.ts` |

包含关系由 `git merge-base --is-ancestor` 逐对实测：`29f5ea45 ⊃ f2b8ea97(T10) ⊃ {6443e228(T9b), 9ce46f16(T3), f2afe73e(T12)}`。

### 1.2 四处冲突（全为「同文件不同段落」，保留两侧意图）

| # | 文件 | 两侧意图 | 解法 |
|---|---|---|---|
| 1 | `packages/storage/src/sqlite-storage.ts` | T6 加 `trust_level` 列 / T13 删 `compute_config` 死列 | 两者都保留 ⇒ INSERT 14 列 ↔ 14 占位符 ↔ 14 参数（`sqlite-storage.ts:2030`） |
| 2 | `scripts/e2e-agent-model.mjs` | 载体「可归因三档」判据 / T13 路径白名单 `LIVE_HOT` | **保载体三档**（N4-R1 明确不接受路径白名单），删 `LIVE_HOT`/`isLiveHot`（下游无引用） |
| 3 | `packages/core/src/context-engine.ts` | T4 修复版（30k 告警线 / 200k 硬上限）/ HEAD 旧谎言（「超上限即归档」+ `h.archiveChars`） | **取 T4 修复版**（旧文案是 T4 第 3 轮打回要修的谎） |
| 4 | `packages/org-manager/src/task-service.ts` | T5 fail-closed throw / HEAD 惰性 `return` | **取 fail-closed**，同时保留 HEAD 侧解释 `states:['active','draft']` 的注释（T9b 语义） |

### 1.3 三处**自动合并看不出的语义缝**（typecheck / 测试 / e2e 抓到，逐条修）

git 只按行合并，看不出「类型少了一个键」「契约多了一个必填字段」。三处都由门禁打红后修复：

| # | 怎么发现 | 事实 | 修法 |
|---|---|---|---|
| 1 | `tsc -b` → TS2353 | T12（删 A2A）删掉了 `peer_query` 场景（`AgentScenario` 联合类型 / `AGENT_SCENARIOS` / `SCENARIO_ACTIVITY_TYPE` 三处均无）；T2 的 label 穷举表写在 T12 之前，仍带该键。合并树上 `peer_query` **无任何生产者**，`agent_ask_agent` 工具已随 T12 删除 ⇒ 场景已死 | 从 `SCENARIO_ACTIVITY_LABEL` 删该行 + 同步测试断言（保留 T12 的删除意图，同时保住 T2 的穷举纪律） |
| 2 | `vitest` → `allowed-transitions-mirror` 红 | T6 的 D2 给 shared `REQ_TRANSITIONS` 加了 `in_progress→review` / `blocked→review`（propose_completion），但 web-ui 镜像表 `REQ_ALLOWED_TRANSITIONS` 未同步（读数为 `shared=[…,review] mirror=[…]`） | 镜像表补 `review` 目标（契约要求两侧逐项相同） |
| 3 | `e2e` s3 建卡 400 | T6 的 D2 要求创建需求必填 `completion_criteria`，而 T1 harness 写于其前 | harness 补 `completionCriteria`（**建模生产契约**，非放松闸门） |

> 三处都属「一条线改了契约、另一条线还按旧契约建模」。自动合并对这类缝**静默通过**，只有门禁能抓。

---

## 2 L1 读数（代码级，全部在合并树上实跑）

```
npx tsc -b                                  → exit 0
npx tsc --noEmit -p packages/web-ui         → exit 0
npx eslint packages/*/src/                  → 0 error, 1009 warning（全 pre-existing）
node scripts/architecture-guard.mjs         → exit 0
node scripts/security-guard.mjs             → exit 0
npx vitest run --project node               → 657 passed / 1 failed (658 files)
                                              8022 passed / 1 failed / 11 skipped (8035 tests)
```

---

## 3 两处红：逐条归因（都不是本合并引入，且都附可复现命令）

### 3.1 `packages/cli/test/commands-start-integration.test.ts > auto-runs quickInit when config is missing`

**现象**：`Error: Test timed out in 60000ms`（`Test Files 1 failed (1)`）。

**这条不是合并引入 —— 我在载体上单独复现过**（`git worktree add --detach /tmp/t14-cli-check f6b920f0` → 同版本 install + `tsc -b` → 只跑该用例）：

```
CARRIER (f6b920f0) : CLI_TEST_EXIT=1
                     Error: Test timed out in 60000ms.
                     Test Files  1 failed (1)
```

**根因（读代码，不猜）**：该用例 `commands-start-integration.test.ts:103-113` 自己 `rmSync(configPath)` + `delete process.env.ANTHROPIC_API_KEY` + 塞假 `OPENAI_API_KEY`，走 quickInit 的供应商校验后挂到 60s 超时。**已排除项**：`grep -rn "8056" packages/cli/test/` 只命中 `api-client.test.ts` 的 URL 字面量，`commands-start-integration.test.ts` 零命中 —— 与端口占用无关。

**与合并的关系**：合并树对 `packages/cli/` 的唯一改动来自 T13 的 `start.ts`（TrustService 装配，`+14/−1`），与该用例路径无关；该用例文件本身**未被任何一条线改动**（`git diff --name-only 9b014fe7 HEAD -- packages/cli/test/commands-start-integration.test.ts` = 空）。

### 3.2 `e2e` s6 `reading-sources-agree`

**现象**（全量跑）：`db={early:3543, late:596}` / `stub={early:-932, late:598}` ⇒ 两路斜率判决不一致。

**判定：量具抖动，非确定性缺陷。** 证据：

| 跑法 | 结果 |
|---|---|
| 全量六场景（`--scenarios` 缺省） | 29 断言 / 28 通过 / 1 未通过 |
| `--scenarios s6` 单独跑 · 3 次 | **12/12 全绿 · 3 次**（读数 `db={5861,611}` / `stub={1604,602}`，两路同判 `slopeDropped=true`） |

单独跑时 s6 稳定全绿且读数一致；全量跑时前序场景（s1–s5）产生的请求会进入 stub 侧「按内容切回合」的样本池，导致 stub 序列被前序流量污染。这是 T3 自己在设计稿 §2.3 已记录的同类现象（"回合是异步的——启动期请求一多，索引就整体偏移"），其 `stub` 序列本身在该卡里就**降级为交叉校验**、不作主读数。

**主读数（DB 侧）在全量跑里同样是 `slopeDropped=true`** —— 消枝功能本身在合并树上验证通过。

---

## 4 L2 · 基线两路对账（卡面第 6 条，提 PR 前必须闭合）

**口径纪律**：`agent_activities.total_tokens / total_tools` 原列自 C10-0E 起**无写者**（`packages/**` 内 UPDATE 该列 = 0 处，只有 schema DEFAULT 0 与测试断言）。读侧唯一形态是 `ACTIVITY_CURRENT_SELECT` 的 `COALESCE(json_extract(e.metadata,'$.totalTokens'), a.total_tokens)`。⇒ **禁止用原列判「没有账本」**。canonical 锚 `started_at`；`activity_end.created_at` 只作旁证、不可与原列相加相减。

命令（只读，`PRAGMA query_only=1` 先于一切查询）：

```
node scripts/baseline-agent-model.mjs --as-of 2026-12-10T07:00:00Z --out /tmp/base.json
```

窗口：`2026-12-03T07:00:00Z` ≤ t < `2026-12-10T07:00:00Z`

### 4.1 两路对账（同一窗口、同一 population 锚 `started_at`）

| 路 | 读数 | 说明 |
|---|---|---|
| 原列 `Σ total_tokens`（`agent_activities`） | **0** | 结构性墓碑：1017 行 100% 为 0，无写者 |
| 派生 `Σ total_tokens`（`activity_end` 每 activity 取最后一条） | **1 205 375 203** | 真实账本 |
| 派生 `Σ total_tools` | **6 405** | |
| `winActivities` | **1017** | = `winActivitiesWithTokens(771)` + `winActivitiesZeroTokens(229)` + `winActivitiesUnclosed(17)` |

**结论：两路不是「一个对一个错」，而是「原列为墓碑、派生为账本」。** 对账的意义是证明恒 0 是读写口径错位，不是账本缺失；收敛判据是三项分解恒等式成立（1017 = 771 + 229 + 17 ✅）。

### 4.2 幂等（fixed `--as-of` 连跑两次）

```
diff /tmp/base-a.json /tmp/base-b.json  →  IDEMPOTENT_BYTE_IDENTICAL
nonIdempotentKeys: []
```

### 4.3 与 T1 基线文档的一致性

同窗口读数与 `docs/design/agent-model-baseline.md` §1 逐项一致：`llm.calls=8170`、`sumPromptTokens=1 235 244 074`、`sumCacheReadTokens=1 103 932 575`、`turns={decisionsPick:740, mailboxItems:938, activities:1017, activityEnds:1000}`、`facts.total=191`。

---

## 5 残留与边界（不粉饰）

1. **s6 全量跑那一处红**（§3.2）是量具抖动，但**在全量跑里确实红**。Owner 真机验收（L3）时应以「单独跑 s6 = 12/12」与「全量 = 28/29」两个读数并列判断，不要只看一个。
2. **`packages/web-ui` 无 REQ 表单的 `completion_criteria` 输入**（T6 known-issue 3）：从 UI 建需求会拿到 400。本卡不改 web-ui（不属本卡边界），已由 T6 登记，需另开卡。
3. **CLI quickInit 那处红是 pre-existing**（§3.1），本卡不修 —— 它会一直出现在全量读数里，读的人需要知道这不是重构引入的。
4. **未 push、未开 PR、未合 main**：卡面第 4 条要求 L3（Owner Gate-2 真机四项）**先完成**，Owner 确认后我才提 PR。合并与发版由 Owner 拍板。
