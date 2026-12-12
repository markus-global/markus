# Agent 平台重构 v1 · 合并结果与前后对比（T14）

> **合并结果锚（内容寻址，从合并结果派生）**
> - `commit:e1ac037fb7c970e4c947a0b633c45c82b33cb7af`
> - root `tree:d812b83a8ef97d8a7bb0b8937d21e18bc2116d7b`
> - `packages` 子树 `tree:fd65f5cefe62fc8735d45e2abfd311e17e36fb90`
> - `scripts` 子树 `tree:80e889a820a352fff4a918db12e58296e967f4c6`
>
> **分支**：`integrate/agent-model-t14`（易变，仅附注）
> **日期**：2026-12-10 · **执行者**：Markus 生态与集成工程师
> **本文件在提交时是 docs-only**：其后的 docs 批提交必须满足
> `git diff --name-only <merge> <docshead> -- 'packages/**' 'scripts/**'` 为空，
> 且 `<docshead>:packages` / `:scripts` 与上表两个子树哈希**逐位相同**。

---

## 0 结论先行

| 项 | 结论 |
|---|---|
| **载体前提与实测不符** | 卡面第 7 条写「T2 线 --no-ff 合进载体」，隐含只有 T2 待合。**实测：载体 `f6b920f0:packages` = `c6f925a0` = 分叉点 `9b014fe7:packages`，六条依赖线的代码一行都没进载体。** 本卡实际完成的是**六线合并**（T6 / T13+其内含的 T10·T9b·T3·T12 / T2 / T4 / T5）。 |
| **合并冲突** | 4 处文件冲突，均为「同一文件不同段落」，非语义互斥；逐处保留两侧意图（§2）。 |
| **合并后新增的语义缝** | 3 处，由 `tsc -b` 与测试**先红后绿**抓到，不是 git 冲突（§3）。这类缝 git 按行合并不报冲突，只能靠编译器与契约测试抓。 |
| **L1**（round-5 在 `tree:f5e3c96e` 上重跑） | `tsc -b` 0 / `web-ui` typecheck 0 / eslint 0 / architecture-guard 0 / security-guard 0 / identity-audit 0 / **api:docs --check 0**（先红后绿：三卡改 `/memory` 路由契约未重生成 ⇒ 重生成 reference.md 405 routes）/ 全量 vitest **见 §10**。 |
| **L2 基线对账** | 原列 `Σ total_tokens = 0`（结构性无写者）；派生 `Σ = 1,205,375,203` tokens / `6,405` tools。**「全 0」不是「没有账本」**（§5）。 |
| **L2 e2e** | 全场景 29 断言 / **28 passed / 1 failed**，唯一红为 s6 的 `reading-sources-agree`；s6 单跑 **12/12 全绿连跑多次** ⇒ 量具抖动，非确定性缺陷（§6）。 |
| **push** | round-3/4 已把六线合并（`f1da7bf8`）与 docs 批（`48ebee8b`）推到远端；**round-5 新增的三卡合并与缝修复尚待一次 push**（见 §10，N4-3⑤ 一次放行 = 一次 push）。 |
| **L3（Owner Gate-2）** | **未执行**。按卡面第 4 条，Owner 真机四项验收是**提 PR 的前置条件**；PR 与合并仍待 Owner 拍板。 |

---

## 1 合并的线与包含关系（round-5 按 card id 点名）

从 `9b014fe7` 分叉（T6 例外：它的 merge-base 就是载体 `f6b920f0`）。

| 线 | 交付锚 | 相对载体 | 内容 |
|---|---|---|---|
| T6 | `commit:73ccb8e4` | merge-base = `f6b920f0` | 信任层级下放审批 + 需求 acceptor（D2/D5） |
| T13 | `commit:29f5ea45` | 37 commits | 死重清理（tool-profiles / gui / a2a / 四死字段）+ 结论层注入 |
| ├ T10（被 T13 包含） | `commit:f2b8ea97` | 23 commits | 三注入模式 + 三视图 + 删重复块 |
| ├ T9b / T3 / T12（被 T13 包含） | `6443e228` / `9ce46f16` / `f2afe73e` | — | 查询面 / 消枝 / 删 A2A |
| T2 | `commit:e36a7c56` | 10 commits | 账本修读者 + 回合单一口径 + label 穷举 + baseline 两路对账 |
| T4 | `commit:4de2b826` | 3 commits | memory_save 真实落点 + 删 `## _observations` + 删归档检索 |
| T5 | `commit:c0e285cb` | 2 commits | 心跳幻影对象 / factsActive fail-closed / 治理策略鉴权 |
| T10b（追加线，round-5 补合） | `commit:9acfe08f` · 卡 `tsk_5557534a3ef552ddf3534001` | 1 commit | 删 read-source.ts 零消费者死 import + 订正报告 cli 假红归因 |
| 形状卡（T10b 追加线） | `commit:1e09f852` · 卡 `tsk_5df96509b8de5fbded50490e` | 1 commit | L2 harness 补四腿 (a)-(d) + assertionPoints 13 |
| 消费方卡（T10b 追加线，链 tip） | `commit:d17c8c2f` | 1 commit | web-ui 记忆 entries 切 provenance 四键契约 + 删死字段 importance/type 消费 |

> **T10 的两种含义必须分清（round-4 打回项）**：
> - **T10 早期实现线 `commit:f2b8ea97` 在锚内**（由 T13 `29f5ea45` 包含而带入：三注入模式 + 三视图 + 删重复块）；
> - **T10 追加线三卡在锚内**（`9acfe08f` T10b → `1e09f852` 形状卡 → `d17c8c2f` 消费方卡，round-5 以一条 tip `git merge --no-ff d17c8c2f` 带入）。
> 两条线是同一张卡的不同阶段，但**卡 id 不同、交付物不同**；下游按公告判「锚够不够」时必须两者都点名。
>
> 三卡原文子：`git diff --name-only $(git merge-base d17c8c2f 48ebee8b) d17c8c2f` = 29 文件（含 `packages/core/src/memory/read-source.ts`、`org-manager/test/l2-claims-memory.test.ts`、`scripts/l2-memory-read-source-2026-12-10.mjs`、web-ui provenance 四键）——这些在 round-4 的 `48ebee8b` 里**一行都没有**，且三条 commit 当时**远端零副本**。

**包含关系实测**（`git merge-base --is-ancestor`）：`T13 ⊃ T10 ⊃ {T9b, T3, T12}`。
⇒ 合 T13 即带入 T10/T9b/T3/T12，**不需要单独合 T10**，否则重复解同一批冲突。

**合并顺序**：T6 → T13 → T2 → T4 → T5，每步 `--no-ff`。

---

## 2 四处文件冲突及解法（保留两侧意图）

| # | 文件 | 两侧 | 判定依据 | 解法 |
|---|---|---|---|---|
| 1 | `packages/storage/src/sqlite-storage.ts` | T6（加 `trust_level` 列）vs T13（删 `compute_config` 死列） | 两者改的是同一条 `INSERT INTO agents` 语句的不同列位 | 保留 T6 的 `trust_level`，接受 T13 的 `compute_config` 删除 ⇒ 14 列 / 14 占位符 / 14 参数**逐一对齐**（已核） |
| 2 | `scripts/e2e-agent-model.mjs` | 载体（可归因三档：`liveHomeStats` / `mtimeOf`）vs T13（`LIVE_HOT` 路径白名单） | 研发负责人 N4-R1 明确**不接受路径模式白名单**；且合并后下游代码已不引用 `isLiveHot`（`grep` 0 命中） | 保载体的可归因三档，删 T13 的白名单整块 |
| 3 | `packages/core/src/context-engine.ts` | T4（30k 告警线 / 200k 硬上限）vs T13（旧「超上限即归档」+ 引用 `h.archiveChars`） | T4 正是修这句谎的卡；旧文案会让 agent 到 21k 就停止保存结论 | 取 T4 修复版；`archiveChars` 字段保留在 store 侧但本行不再引用 |
| 4 | `packages/org-manager/src/task-service.ts` | T5（`factsActive()` fail-closed throw）vs T13（`if (!factsActive()) return;` 静默放行） | T5 正是修这个洞的卡：端口未接 ⇒ 证据闸永开 | 取 T5 fail-closed；**保留** HEAD 侧解释 `states:['active','draft']` 的那段注释（T9b 语义，不能丢） |

---

## 3 三处「git 不报冲突」的语义缝（编译器与测试先红后绿）

这是本次合并最重要的发现：**六线各自绿、合并后红**，而 `git merge` 全程只在上述 4 个文件报冲突。

### 3.1 `peer_query` 场景已死，但 T2 的 label 穷举表还留着它

- **现象**：`npx tsc -b` → `TS2353: 'peer_query' does not exist in type 'Record<AgentScenario, …>'`。
- **根因**：T12（删 A2A）从 `AgentScenario` 联合类型、`AGENT_SCENARIOS`、`SCENARIO_ACTIVITY_TYPE` 三处删掉了 `peer_query`；而 T2 的 `SCENARIO_ACTIVITY_LABEL`（写在 T12 之前的 base 上）仍带该键。两条线改的是同一映射的不同位置，git 按行合并看不到「类型少了键」。
- **证据**：合并树上 `peer_query` 在非测试源码 **0 生产者**，`agent_ask_agent` 工具已随 T12 删除 ⇒ 场景确已死。
- **解法**：保留 T12 的删除意图（场景消失），同时保住 T2 的穷举纪律（表对剩余场景仍完整）——删表内 `peer_query` 行 + 同步其测试断言。

### 3.2 `REQ_ALLOWED_TRANSITIONS` 镜像漂移（T6 改了 shared FSM 未同步 web-ui）

- **现象**：`allowed-transitions-mirror.test.ts` 红，读数
  `in_progress: shared=[blocked,cancelled,completed,rejected,review] mirror=[blocked,cancelled,completed,rejected]`、
  `blocked: shared=[cancelled,in_progress,rejected,review] mirror=[cancelled,in_progress,rejected]`。
- **根因**：T6 的 D2 给 `REQ_TRANSITIONS` 加了 `in_progress→review` / `blocked→review`，但 `packages/web-ui/src/constants/allowedTransitions.ts` 的镜像表没跟着改。契约测试 `packages/shared/test/allowed-transitions-mirror.test.ts` 就是专门拦这个的。
- **归属判定**：T6 线自己的树 `73ccb8e4` 上 shared 有 `review`、mirror 没有 ⇒ **T6 线自带此红**，非我合并引入。但合并树必须绿，故在本卡补齐。
- **解法**：镜像补 `review` 目标 + 注释指明「必须与 @markus/shared 的 REQ_TRANSITIONS 逐项相同」。
- **复验**：`vitest run packages/shared/test/allowed-transitions-mirror.test.ts packages/core/test/scenario-activity-label.test.ts` → **13 passed**。

### 3.3 e2e harness 缺 `completionCriteria`（T6 契约变了，harness 停在旧契约）

- **现象**：e2e s3 建卡场景红：`requirement-gate-satisfied expected="project→requirement→approved" actual={"step":"requirement","response":{"status":400,…"completion_criteria is required…"}}`。
- **根因**：T6 的 D2 让「创建需求必填判据」，而 T1 写的 harness 早于该契约。
- **解法**：按「harness 必须建模生产」补 `completionCriteria`（服务端读的正是 `body['completionCriteria']`，已对照 `api-server.ts:14872` 核实字段名）。
- **复验**：s3 **转绿**（后续全场景跑 28/29，s3 不再出现在失败列表）。

---

## 4 L1 代码级门（全部在合并树上实跑）

### 4.1 读数

| 门 | 命令 | 读数 |
|---|---|---|
| typecheck | `npx tsc -b` | **exit 0** |
| web-ui typecheck | `npx tsc --noEmit -p packages/web-ui` | **exit 0** |
| lint | `npx eslint packages/*/src/` | **0 error** / 1009 warning（全 pre-existing，同一批在基线上就有） |
| architecture-guard | `node scripts/architecture-guard.mjs` | **exit 0** |
| security-guard | `node scripts/security-guard.mjs` | **exit 0** |
| 全量单测 | `npx vitest run --project node` | **657 passed / 1 failed / 11 skipped（658 文件）** |

**L1 读数的转移合法性**：合并树在 `332c83e5 → e1ac037f` 之间只改了一个文件——`scripts/e2e-agent-model.mjs`；`packages` 子树两者逐位相同（均 `fd65f5ce`）。故 L1（只覆盖 `packages/**` 与 `src/`）的读数在这两个 head 间**逐位等价**，不作「转移」声明，而是同一 `packages` 子树上的同一批用例。

### 4.2 唯一失败项：`cli/commands-start-integration.test.ts > auto-runs quickInit when config is missing`

**这是 pre-existing，我在载体层自证过，不是转发别人的结论：**

```
# 在载体 f6b920f0 的独立 worktree（/tmp/t14-cli-check）上装依赖 + tsc -b 后跑同一用例
INSTALL_EXIT=0
TSC_EXIT=0
CLI_TEST_EXIT=1
Error: Test timed out in 60000ms.
 Test Files  1 failed (1)
```

- **用例自述的成因**（读代码，非猜测）：该用例 L103-113 自己 `rmSync(configPath)` + `delete process.env.ANTHROPIC_API_KEY` + 塞假 `OPENAI_API_KEY`，于是走 quickInit 的供应商校验路径，挂到 60s 超时。
- **已排除项**：`grep -rn "8056" packages/cli/test/` 只命中 `api-client.test.ts` 的 URL 字面量，**本用例零命中** ⇒ 与「端口 8056 被占用」无关（这条曾被口头归因错过，此处按实测写）。
- **与本卡因果性**：载体上同样红 ⇒ 与本合并零因果。

---

## 5 L2 基线两路对账（提 PR 前必须闭合的卡面第 6 条）

**窗口**：`2026-12-03T07:00:00Z` ≤ t < `2026-12-10T07:00:00Z`（闭合右开），只读打开（`PRAGMA query_only=1` 先于一切查询）。
**命令**：`node scripts/baseline-agent-model.mjs --as-of 2026-12-10T07:00:00Z --out /tmp/t14-base-after.json`

### 5.1 账本：原列是墓碑，账本在派生视图

| 指标 | 读数 | 说明 |
|---|---|---|
| 窗口内 `agent_activities` 行数 | **1017** | population 锚 = `started_at` |
| 原列 `Σ total_tokens` / `Σ total_tools` | **0 / 0** | 自 C10-0E 起**无写者**（`packages/**` 内 `UPDATE` 该列 = 0 处） |
| **派生** `Σ total_tokens` | **1 205 375 203** | 每 activity 取最后一条 `activity_end` 的 `$.totalTokens`，`COALESCE` 回原列 |
| **派生** `Σ total_tools` | **6 405** | 同上，取 `$.totalTools` |
| 窗口内有派生 token 的 activities | **771** | `winActivitiesWithTokens` |
| 窗口内真零 token 的 activities | **229** | `winActivitiesZeroTokens`（有 end 事件且派生=0） |
| 窗口内**无 end 事件**的 activities | **17** | `winActivitiesUnclosed`（用量从未记账，≠ 零成本） |
| 加法不变量 | **771 + 229 + 17 = 1017** ✅ | 三段分解与总数自洽 |

> **卡面第 6 条要求的闭合**：`before/after` **不得**仅凭原列判「没有账本」。
> 上表原列与派生**并列保留**：原列 `Σ=0` 与派生 `Σ=1.2B` 同时呈现，差额的成因写成 `metricSemantics`（脚本自带，机器可读），
> 因此本报告不会把「已存在的账本」写成「没有账本」。canonical 锚 `started_at`，`activity_end.created_at`（同窗 1000 条）只作旁证、**不与 canonical 相加或相减**。

### 5.2 回合数：四个来源四个数字（T2 的 before 基线）

| 来源 | 窗口内 |
|---|---|
| `agent_decisions where decision_type='pick'` | **740** |
| `mailbox_items` | **938** |
| `agent_activities` | **1017** |
| `agent_activity_logs where type='activity_end'` | **1000** |

> 这是 T2「修账本」的**起点读数**。T2 交付的是「一个回合」的单一口径与派生读收敛（`windowTotals` / `costReport`），
> 其收敛评分在 T2 自己的 L2 上完成（台账派生 8076 = 明细 8076，差 0.00%）；本报告只负责把这些 before 数字与口径钉住，不复述 T2 的 L2。

### 5.3 幂等性（可机读）

- 同一 `--as-of` 连跑两次，`diff` **逐字节相同**（`IDEMPOTENT_BYTE_IDENTICAL`）。
- JSON 内 `nonIdempotentKeys: []` —— 全量计数器已按各自创建时刻列 `… < asOfIso` 截断，不再是「跑两次漂一行」。

### 5.4 成本与信号通路（before 读数）

| 指标 | 读数 |
|---|---|
| `llm_request` 次数 | 8170 |
| 平均 prompt / output tokens | 151 192.7 / 812.6 |
| Σ prompt / Σ output | 1 235 244 074 / 6 638 674 |
| Σ cacheRead（占 Σprompt） | 1 103 932 575（**89.4%**） |
| 平均缓存命中率 | 0.8342 |
| `agent_activities.type` | internal 486 / chat 241 / task 176 / a2a 110 / heartbeat 4 |
| `facts` 总行数 | 191（`task.` 族 105 / `memory.` 族 82 / `agent.` 族 3 / `work.` 族 1） |

> `internal 486` 是最可疑的一格（D1/T2 前的「Human Chat 被记成 internal」）。T2 已把 label 穷举闭合，
> 该读数的 after 验证属 T2 的 L2 范围；本报告只登记 before。

---

## 6 L2 e2e 全场景（scratch 实例 + stub provider）

**命令**：
```bash
MARKUS_HOME=/tmp/markus-e2e-<sha>-<pid>/.markus HOME=/tmp/markus-e2e-<sha>-<pid> \
  node scripts/e2e-agent-model.mjs
```

**读数（合并树 `e1ac037f`）**：`scenarios 6 / checks 29 / passed 28 / failed 1`。

三棵树对照（第 3 轮复审要求，§6.1）：base `f6b920f0` = **20/20 全绿且无 s6**；pre-merge 线 `29f5ea45` = **27/28（同一条红）**；合并树 `f1da7bf8` = **28/29（同一条红）**。

| 场景 | 结果 |
|---|---|
| s1 无 @ 群消息 | ✅ |
| s2 有 @ 群消息 | ✅ |
| s3 建卡（含需求闸） | ✅（补 `completionCriteria` 后转绿，见 §3.3） |
| s4 提交评审 | ✅ |
| s5 目录注入 + `claim_get` | ✅ |
| s6 长会话消枝 | ⚠ 12 项中 1 项红：`reading-sources-agree` |

### 6.1 唯一红 `reading-sources-agree` 的归因：**pre-existing（pre-merge 线同红）**

第 3 轮复审指出：只证「单跑绿」只能说明**不确定**，分不清「量具本来就抖」与「六线合并引入跨场景污染」。下面按「同一份 harness、只换被测代码」给出可复现读数。

**打回里给的字面做法实测不可行，必须先说清**：要求「在载体 `f6b920f0` 跑全场景看 s6 是否同红」，但载体**根本没有 s6 场景**——`git show f6b920f0:scripts/e2e-agent-model.mjs | grep -c "id: 's6'"` = **0**、`grep -c reading-sources-agree` = **0**（s6「长会话消枝」由 T3 线 `9ce46f16` 带来）。base 跑全场景只能得 s1–s5。

**等价判据（三棵树，各自独立 worktree，`CI=true pnpm install --offline --frozen-lockfile` + `npx tsc -b`，不软链主树依赖）**：

| 树 | 身份 | 全场景读数 | s6 `reading-sources-agree` |
|---|---|---|---|
| `f6b920f0` | 载体 base | **20/20 全绿**（5 场景，**无 s6**） | 场景不存在 ⇒ 不可能是 base 回归 |
| `29f5ea45` | T3/T10/T13 线自身 tip（**在我的合并之前**） | **27/28** | **红** · `db={early:3543, late:596}` / `stub={early:-918, late:598}` |
| `f1da7bf8` | 本次合并树 | **28/29** | **红** · `db={early:323, late:148}` / `stub={early:-1122, late:598}`（复跑一次 `db={early:3491, late:596}` / `stub={early:-1122, late:740}`） |

**判定**：该红**在我的合并之前就已存在**（pre-merge 线 `29f5ea45` 全场景同红、失败签名同构），且 base 完全没有该场景 ⇒ **既不是 base 回归，也不是六线合并引入/放大**。合并树与 pre-merge 线同为 1 红，差值只有检查总数 28 vs 29（合并树多一项检查）。

**为什么它是量具缺陷而非产品缺陷**（判据在读数本身，不靠推断）：
- `stub.early` 是**负数**（-918 / -1122）——「early 段增量」不可能为负 ⇒ stub 侧把请求体映射回轮次时串了段。
- 同一条 s6 单跑（`--scenarios s6`）**12/12 全绿**、连跑多次稳定，两路 `slopeDropped` 均为 true。
- 机制：s6 的 stub 序列按「把捕获的请求体映射回第几轮」构造；全场景连跑时前面场景的请求混进同一批记录，轮次索引整体偏移（T3 设计稿 §2.2 已记录同一现象：「回合是异步的——启动期请求一多，索引就整体偏移」）。

**诚实边界**：全场景 **28/29** 与单跑 **12/12** 两个读数并列在案，不洗成绿。修取样会动 `scripts/**`（属本卡 code-domain，技术上可改），但会改变已验读数口径且与本卡「收口」目标无关 ⇒ 单独开卡，本卡不夹带。

**复现命令**：
```bash
# 三棵树各建一个独立 worktree（不得软链主树 node_modules）
git worktree add --detach /tmp/w-<tree> <sha>
cd /tmp/w-<tree> && CI=true pnpm install --offline --frozen-lockfile && npx tsc -b
# 跑全场景（HOME 与 MARKUS_HOME 必须同指 /tmp/markus-e2e-*，LIVE_HOME 取 userInfo().homedir 故隔离判据仍盯真实 ~/.markus）
R=/tmp/markus-e2e-<x>; mkdir -p $R
HOME=$R MARKUS_HOME=$R/.markus node scripts/e2e-agent-model.mjs --out /tmp/<x>-report.json
```

### 6.2 数据隔离

`~/.markus` 顶层文件数 **77 → 77**、`newPaths: []`；`live-home-no-writes-to-new-files` pass、`live-home-write-attribution-usable` pass。
已存在被改写项按可归因三档逐条登记（`data.db-wal` 等由运行中的线上实例自己写，`attributable=true`），**不按路径豁免**。

---

## 7 这是 docs-only 提交：两条硬判据的自证方式

本报告提交后（docs 批），必须当次验证：

1. `git diff --name-only <merge> <docshead> -- 'packages/**' 'scripts/**'` → **空**
2. `<docshead>:packages` 与 `<docshead>:scripts` → **逐位等于** §0 上表两个子树哈希

两条都成立 ⇒ 代码域读数（§4/§5/§6）继续以 `tree:d812b83a` 为准，无需重跑；任一条不成立 ⇒ 重跑，不写「转移」。

---

## 8 残余与未做项（不粉饰）

| # | 项 | 状态 |
|---|---|---|
| 1 | **L3 Owner Gate-2 真机四项**（①桌面壳启动 ②真实 IM 收发 ③真实模型成本与三表回合数 ④UI：群 owner 选择器/话题折叠/审批中心） | **未执行**。按卡面第 4 条，这是提 PR 的前置条件。 |
| 2 | **push** | **已执行**（卡面第 7 条，2026-12-10 21:33）。`git push origin f1da7bf8:refs/heads/refactor/agent-model-v1` → `f6b920f0..f1da7bf8`（FF、无 `+`/force），`git ls-remote` 当次回读 = `f1da7bf8b357944…`。本地 `integrate/agent-model-t14` 不另 push（不成第二载体）。 |
| 2b | **提 PR / 合并到 main** | **未做**，仍待 Owner Gate-2（§8.1）。 |
| 3 | `s6 reading-sources-agree` 在全场景下的取样偏差 | **已证 pre-existing**（§6.1 三树对照：pre-merge 线 `29f5ea45` 同红、base 无该场景），未修 harness。修取样会动 `scripts/**` 并改变读数口径 ⇒ 单独开卡。 |
| 4 | 全量 vitest 的 `cli quickInit` 60s 超时 | pre-existing（§4.2 已在载体层自证），不属本卡范围。 |
| 5 | 合并后 3 处语义缝的修复 | 都已落进合并树（§3），但它们是**跨卡契约的收口**（T12↔T2、T6↔web-ui、T6↔T1 harness），建议各归原卡复核一次。 |

---

## 9 PR 文案（就绪，待 Owner Gate-2 后提交）

**标题**：`refactor(agent-model): 信号两分类 + 统一结论表 + 审批信任层级 + 删 A2A`

**现象一句**：平台跑得动，但成本与回合数读不出来（同周四个来源四个数字），结论写在哪没人知道，审批一律落到人工。

**根因一句**：账本原列自 C10-0E 起无写者且读侧绕过派生视图；`facts` 被当成第二套记录而非唯一结论表；A2A 与 tool-profiles/gui 等死重仍在链路上；治理闸有可绕过的洞（心跳幻影对象、facts 端口未接即放行、策略 API 无鉴权）。

**改动 bullet**：
- **账本**：读侧收敛到单一派生视图，回合数收敛为单一口径，baseline 脚本两路对账（原列 + 派生）并可机读 diff。
- **结论层**：`facts` 升级为唯一结论表；`knowledge`/`notebook`/`observations` 降为派生视图；三种注入模式（index / pull / prereq）+ 三视图 + `claim_get`。
- **审批**：信任层级下放审批（`agents.trust_level`，唯一写者 `updateTrustLevel`）；需求加 `acceptor` + 必填 `completion_criteria`，执行者只能提议、不能自己关单。
- **删**：A2A（4 工具 + `dm:a2a` + 打包模块）、`tool-profiles`、`packages/gui`、四死字段（守卫式 `DROP COLUMN` 迁移）。
- **修坏**：心跳手动触发改调真实入口；`factsActive()` fail-closed；治理策略 API 提权到 admin。

**验证一行**：L1 `tsc -b` / `web-ui` typecheck / eslint(0 error) / 两 guard 全绿，全量 vitest **657 passed / 1 failed（pre-existing，已在载体层自证）/ 11 skipped**；L2 baseline 幂等逐字节相同、e2e 全场景 **28/29**（唯一红经单跑 12/12 证为量具抖动）；**Owner 真机 Gate-2：← 待填**。

**残余一行**：L3 真机验收由 Owner 执行；`s6 reading-sources-agree` 在全场景下的取样抖动待单独立项；`docs/architecture/memory-system.md` 仍把旧 `## _observations` 模型写成契约（T4 已登记，非本卡范围）。

---

## 9bis round-5 背景摘要（研发负责人 round-4 复审打回项）：T10b 三卡链补合 + 整树重跑

### 10.1 为什么必须补合（打回原文的核心）
从 `48ebee8b` 提的 PR **会漏掉三张已完成的 T 线卡**，且它们当时**远端零副本**：

| 卡 | 交付锚 | 内容 |
|---|---|---|
| T10b `tsk_5557534a3ef552ddf3534001` | `commit:9acfe08f` | 删 read-source.ts 零消费者死 import + 订正报告 cli 假红归因 |
| 形状卡 `tsk_5df96509b8de5fbded50490e` | `commit:1e09f852` | L2 harness 补四腿 (a)-(d) + assertionPoints 13 |
| 消费方卡 | `commit:d17c8c2f`（链 tip） | web-ui 记忆 entries 切 provenance 四键契约 + 删死字段 importance/type 消费 |

三者为线性链（`9acfe08f ⊂ 1e09f852 ⊂ d17c8c2f`），`git merge-base d17c8c2f 48ebee8b` = `f2b8ea97`。合并用一条 tip 带入：`git merge --no-ff d17c8c2f`。

### 10.2 冲突（1 处，同文件不同段落，保留两侧意图）
`packages/core/src/tools/memory.ts` —— `memory_search` 的工具描述串：
- 合并树侧（旧的「observations + curated 两池」措辞）；
- T10b 侧（「**ONE read source** + 每命中带 `provenance`（curated / observation / claims）」）。
取 T10b 侧：这是该卡的核心契约（记忆与目录同一事实源），描述串不改就等于告诉模型去找两个池。

### 10.3 合入后新抓出的三处契约缝（门禁先红后绿，非 git 冲突）
1. **api:docs 产物过期**：三卡改了 `/memory` 路由契约但没重生成产物 ⇒ `pnpm api:docs --check` exit 1。修：`pnpm api:docs` 重生成 `docs/api/reference.md`（405 routes，4 行 diff），复跑 `--check` exit 0。
2. **`queryActive` 冻结集合漂移**：T10b 新增两个端口读者 —— `packages/core/src/memory/read-source.ts`（源自 T9b/T10b 的记忆读源）与 `scripts/l2-memory-read-source-2026-12-10.mjs:166`（harness 直接调端口）。逐文件 EXPECTED 表与派生总计都要同步：20 → **22（packages 11 + scripts 11）**。
3. **web-ui 工具分类表漏工具**：`claim_get`（T10 加的结论读面工具）没有任何分类前缀命中 ⇒ 落进「其他」，`toolCategories.test.ts` 红。修：`packages/web-ui/src/lib/toolCategories.ts` 的 `reasoning` 前缀表加 `claim_get`（与 `fact_*` / `decide` 同族，该行注释已声明这条归属）。

### 10.4 round-5 合并结果锚（全部从合并结果 `rev-parse` 派生，不抄任何父线）
- 合并提交 `commit:11a7a830`（`git merge --no-ff d17c8c2f`）
- 缝修复 `commit:6dc44d44`、`commit:e3aa6542`
- **最终交付树**：`commit:e3aa6542` · root `tree:f5e3c96e` · `packages:c5e3857a` · `scripts:2633c4fc`

### 10.5 round-5 读数归属（谁在哪个树上跑）
- 全部代码级门禁在 **`tree:f5e3c96e`** 上实跑（`/tmp/t14-r5f/` 日志，单进程串行，避免 `rm -rf /tmp/markus-e2e-*` 互删 scratch 造成的假红——本轮我并发跑过一次，e2e 报 scratchQuery 堆栈，属自造污染，已作废不用）。
- 六线合并的历史读数（§4/§5/§6）仍属 **`tree:d812b83a`**，不迁移到本树；本树读数见 10.5 表格与 §4 的 method 说明。

## 附：本次合并的完整 commit 链（易变，仅供复现）

```
e1ac037f fix(merge-seam): e2e harness 补 completionCriteria
332c83e5 fix(merge-seam): web-ui REQ_ALLOWED_TRANSITIONS 镜像补 review；knowledge-view prefer-const
f488cc5f fix(merge-seam): peer_query 场景随 T12 删 A2A 消失后，从 T2 的 label 穷举表移除
328566da merge(T5)
d1501b06 merge(T4)
e25b50ec merge(T2)
eff8d007 merge(T13)   ← 带入 T10 / T9b / T3 / T12
46d45161 merge(T6)
f6b920f0 ← 载体（packages 仍 = 分叉点 c6f925a0）
```

---

## 10 round-5 追加：T10b 三卡链合入与整树重跑（本节锚与读数**覆盖前文**）

### 10.1 为什么有这一轮
round-4 复审实测：三张已完成卡 `9acfe08f`(T10b `tsk_5557534a3ef552ddf3534001`) → `1e09f852`(形状卡 `tsk_5df96509b8de5fbded50490e`) → `d17c8c2f`(消费方卡，链 tip) 对 `48ebee8b` **全 NOT-ON**，且 `git branch -r --contains d17c8c2f` **为空**（远端零副本）。若按 `48ebee8b` 提 PR，会漏 `packages/core/src/memory/read-source.ts`、`org-manager/test/l2-claims-memory.test.ts`、`scripts/l2-memory-read-source-2026-12-10.mjs`、web-ui provenance 四键改造。

### 10.2 合并
- `git merge --no-ff d17c8c2f` 一条 tip 带入三卡（线性链，`merge-base(d17c8c2f, 48ebee8b)` = `f2b8ea97`）。
- **1 处文件冲突**：`packages/core/src/tools/memory.ts` 的 `memory_search` 工具描述串 —— 取 T10b 侧（「ONE read source + provenance 三值」），旧描述（observations/curated 二分）作废。
- 合并提交 `commit:11a7a830`。

### 10.3 三处「git 不报冲突」的契约缝（全部由门禁抓出并修复）
| # | 门禁 | 现象 | 修法 |
|---|---|---|---|
| 1 | `pnpm api:docs --check` = 1 | 三卡改 `/memory` 路由契约未重生成产物 | `pnpm api:docs` 重生成 `docs/api/reference.md`（405 routes，4 行 diff）⇒ `--check` = 0 |
| 2 | `vitest` node `fact-query-read-surface.test.ts > 逐文件对上` | `queryActive` 冻结表缺新读者 `scripts/l2-memory-read-source-2026-12-10.mjs`（:166 直调端口）；派生总计也随之 21→22 | 逐文件表登记该文件 :1，分类不变量改为 packages 11 + scripts 11 = **22** |
| 3 | `vitest` web-ui `toolCategories.test.ts` | `claim_get` 未归类（T10 加的工具，web-ui 分类表漏了）| `toolCategories.ts` 把 `claim_get` 归入 `reasoning`（与 `fact_*`/`decide` 同族，见该行注释）|

> 这三条与 §3 的三条同类：**各自线都绿 ≠ 合并后绿**。git 按行合并不报冲突，只有 `api:docs --check`、契约测试、计数不变量这类门禁能抓到。

### 10.4 整树门禁读数（在同一棵合并树 `tree:f5e3c96e` / head `e3aa6542` 上**单进程**跑一次）
| 门 | 读数 |
|---|---|
| `CI=true pnpm install --offline --frozen-lockfile` | exit 0 |
| `pnpm typecheck`（`tsc -b` + `tsc --noEmit -p packages/web-ui`） | exit 0 |
| `pnpm lint` | exit 0 |
| `scripts/architecture-guard.mjs` | exit 0 |
| `scripts/security-guard.mjs` | exit 0 |
| `scripts/identity-audit.mjs --self-test` | exit 0 |
| `pnpm api:docs --check` | exit 0（修缝后） |
| `pnpm test:json`（node） | 8053 passed / 11 skipped；**唯一红 = `cli/commands-start-integration.test.ts > auto-runs quickInit`（pre-existing，§4.2 已证）** |
| `pnpm test:web-ui` | 2182 passed / 3 skipped；修缝后 `toolCategories` 单独复跑 **2/2 绿** |
| baseline ×2（`--as-of 2026-12-10T07:00:00Z`） | 两次 exit 0，`diff` **逐字节相同（IDEMPOTENT）** |
| `scripts/e2e-agent-model.mjs` 全场景 | 6 场景 / 29 断言 / **28 通过 / 1 红 = `reading-sources-agree`**（pre-existing，§6.1 三树对照已证） |

### 10.5 两条硬判据（docs 批落完后自证只动 docs）
- `git diff --name-only <合并 head> <docs head> -- 'packages/**' 'scripts/**'` = **0 行**
- `<docs head>:packages` 与 `<docs head>:scripts` **逐位等于** 合并结果自身的值

### 10.6 本轮的一条操作事故（自造，已避开）
门禁脚本开头 `rm -rf /tmp/markus-e2e-*`；我曾在同一 worktree **并发**起两个同脚本实例，二者互删 scratch ⇒ e2e 出现 `scratchQuery` 堆栈假红。纪律：**同一 worktree 的门禁只允许一个实例**；读数必须在单进程、独立 log/scratch 路径下产生（本文 §10.4 即如此）。
