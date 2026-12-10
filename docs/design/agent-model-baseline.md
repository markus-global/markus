# Agent 平台重构 v1 · 验收地基（T1）

> **锚点（代码域）**：`commit:ea2d3dc4645ae910383e4dda1a62582576ad309a` · root `tree:927a0d6ea62ba3016809631ec580476afb24deeb`
> （T1 三件产物落在该提交。本文档的修订是 docs-only：`scripts` 子树 `tree:d6910f2e`、`packages` 子树 `tree:c6f925a0` 与 `ea2d3dc4` 逐位相同，故代码域读数继续以 `ea2d3dc4` / `927a0d6e` 为准，无需重跑 e2e 或全量门。）
> 基线：`commit:b0b07e456347bf140fc0597eaf219cb355e0b79f` · root `tree:9f9a1d77e8701249e22aa8da947158f2189e709b`
> · `docs/design` 子树 `tree:61d229c22e63621831ad5801ac43f9a2e363a6cb`（= 设计稿所在目录；卡面写的 `tree:61d229c2` 是这个子树，不是 root tree）
> **分支**：`refactor/agent-model-v1`（易变，仅附注）
> **日期**：2026-12-10 · **执行者**：Markus 生态与集成工程师
> **用途**：后续每一张卡都用本文的读数做前后对比。改了什么、有没有效，只认这里的结构事实。

---

## 0 一页纸

| 层 | 门 | 读数 | 判定 |
|---|---|---|---|
| L1 代码级 | `tsc -b` + `tsc --noEmit -p packages/web-ui` | exit 0 | ✅ |
| L1 代码级 | `eslint packages/*/src/` | exit 0 | ✅ |
| L1 代码级 | `architecture-guard.mjs` | exit 0 | ✅ |
| L1 代码级 | `security-guard.mjs` | exit 0 | ✅ |
| L1 代码级 | `vitest run --project node` | 648 文件 / 7946 用例 / **1 failed** / 11 skipped | ⚠ 1 条 pre-existing 红（见 §3） |
| L2 进程级 | `scripts/e2e-agent-model.mjs`（scratch 实例 + 五场景） | **5 场景 / 19 断言 / 19 通过 / 0 失败** | ✅ |
| 数据隔离 | `~/.markus` 零新增路径 + `find -newer` 无意外写入 | 新增 **0**，顶层 75→75，意外 newer **0** | ✅ |

**两条脚本**（本次交付）：

- `scripts/baseline-agent-model.mjs` —— 对线上库**只读**取 7 天窗口读数，输出可 diff JSON。**幂等范围当前限定为窗口键**：同一 `--as-of` 连跑两次，窗口内读数逐字节相同；全量计数器**当前未按 `asOf` 截断**故随线上写入漂移（**可实现、非机制限制**；修好后升级为整份 JSON 逐字节相同，见 §2.5 与 §3.3 #5）。
- `scripts/e2e-agent-model.mjs` —— 起第二实例（`MARKUS_HOME` + `HOME` 都指向 `/tmp/markus-e2e-*`、空闲端口、stub provider），跑五场景并断言 scratch 库。**后续所有卡的进程级验收都用它。**

---

## 1 基线快照（线上库，7 天窗口）

命令（只读，`PRAGMA query_only=1` 先于一切查询）：

```bash
node scripts/baseline-agent-model.mjs --as-of 2026-12-10T07:00:00Z --out /tmp/base.json
```

**窗口**：`2026-12-03T07:00:00Z` ≤ t < `2026-12-10T07:00:00Z`（闭合右开）

### 1.1 成本（唯一有逐次明细的介质：`agent_activity_logs.metadata`）

| 指标 | 读数 |
|---|---|
| `llm_request` 次数 | **8170** |
| 平均 `promptTokens` | **151 192.7** |
| 平均 `outputTokens` | **812.6** |
| prompt : output | **≈ 186 : 1** |
| Σ promptTokens | **1 235 244 074** |
| Σ outputTokens | **6 638 674** |
| Σ cacheReadTokens | **1 103 932 575**（占 Σprompt 的 **89.4%**） |
| 平均缓存命中率 | **0.8342** |
| 失败调用 | 0 |

> 设计稿 §0.1 记的是 `175 051` / 8 654 次（取数窗口不同）。**本文读数才是后续对比的锚**——窗口端点写在 JSON 的 `window` 字段里，对比时先核对窗口。

### 1.2 三个回合数：三个表三个答案（现状）

| 来源 | 窗口内 | 全量 |
|---|---|---|
| `agent_decisions` where `decision_type='pick'` | **740** | **212 768** |
| `mailbox_items` | **938** | **4 065** |
| `agent_activities` | **1017** | **254 153** |
| `agent_activity_logs` where `type='activity_end'` | **1000** | — |

> 同一周同一台机器，四个来源四个数字（740 / 938 / 1017 / 1000）。**这是 T2「修账本」的验收起点**：T2 完成后，这里必须收敛到同一个数。

### 1.3 账本：原列是结构性墓碑，账本在 `activity_end`（2026-12-10 更正）

| 指标（窗口 2026-12-03T07:00Z→2026-12-10T07:00Z，population 锚 = `started_at`） | 读数 |
|---|---|
| 窗口内 `agent_activities` 行数 | **1017** |
| 原列 `agent_activities.total_tokens = 0` | **1017**（**100%**） |
| 窗口内原列 `Σ total_tokens` / `Σ total_tools` | **0** / **0** |
| 窗口内**派生** `Σ total_tokens`（`activity_end` 每 activity 取最后一条） | **1 205 375 203** |
| 窗口内**派生** `Σ total_tools` | **6 405** |
| 窗口内缺 `activity_end` 事件的 activities | **17** |
| 全量 `agent_activities` 行数 | 254 153 |

> **更正（2026-12-10，数据与治理工程师指出，本卡独立复现）**：`agent_activities.total_tokens` 自 C10-0E 起**零写者**（全仓 `UPDATE agent_activities SET …total_tokens` = 0 处；只有 schema `DEFAULT 0` 与测试断言 0）。唯一写者是 `SqliteActivityRepo.appendActivityEnd`（追加 `agent_activity_logs` 的 `activity_end`，payload 在 `metadata`）；读侧唯一形态是 `packages/storage/src/sqlite-storage.ts` 的 `ACTIVITY_CURRENT_SELECT` → `COALESCE(json_extract(e.metadata,'$.totalTokens'), a.total_tokens)`。
>
> ⇒ 原列全 0 是**结构性墓碑，不是「没有账本」**：同一窗口里账本已有 **1.2 亿+ tokens**（本表第 4 行）。**禁止**用原列单独判「账本缺失」或「账本未修」——那会把已存在的账本判成不存在。
>
> **canonical 口径**：派生值 + 窗口锚 `started_at`（与 `activities` 同一 population；读侧 `windowTotals` 的谓词也是 `started_at`）。`activity_end.created_at` 口径（同窗 **1000** 条）只作**旁证**，与 canonical 行数不同、**不可相加或相减**，报告里只引 canonical。
>
> 本表第 2/3 行（原列）与第 4/5 行（派生）**并列保留**，用于对账：两路差的收敛过程就是「写路径/读路径口径对齐」的进度。

### 1.4 信号通路与活动分类

`channel_messages` 命名空间（窗口内 119 条）：

| 命名空间 | 条数 |
|---|---|
| `dm` | 112 |
| `group` | 6 |
| `notes` | 1 |

`agent_activities.type`（窗口内 1017）：

| type | 条数 |
|---|---|
| `internal` | 486 |
| `chat` | 241 |
| `task` | 176 |
| `a2a` | 110 |
| `heartbeat` | 4 |

`mailbox_items.source_type`（窗口内 938）：

| source_type | 条数 |
|---|---|
| `system_event` | 339 |
| `human_chat` | 216 |
| `task_status_update` | 164 |
| `a2a_message` | 108 |
| `callback_result` | 57 |
| `review_request` | 37 |
| `requirement_update` | 12 |
| `requirement_comment` / `task_comment` | 2 / 2 |
| `mention` | 1 |

> `internal: 486` 是最可疑的一格（设计稿 R1：Human Chat 被记成 internal）。T2 的判据是「活动类型不再把 Human Chat 记成 internal」，本表是它的 before 读数。

### 1.5 结论层（facts）现状

| 指标 | 读数 |
|---|---|
| `facts` 总行数 | **191** |
| 谓词族 `task.` | 105 |
| 谓词族 `memory.` | 82 |
| 谓词族 `agent.` | 3 |
| 谓词族 `work.` | 1 |

> D1 要把 facts 升级为唯一结论表。**191 行、`task.` 一族占 55%** 就是「facts 被饿死而非多余」的读数——T9/T10 之后这张表要长出 `agent.conclusion.*` / `agent.procedure.*` / `team.*` / `org.*` 等族。

---

## 2 进程级 harness（`scripts/e2e-agent-model.mjs`）

### 2.1 怎么跑

```bash
SHA=$(git rev-parse --short HEAD); P=$$
SCRATCH=/tmp/markus-e2e-$SHA-$P
mkdir -p $SCRATCH/home
HOME=$SCRATCH/home MARKUS_HOME=$SCRATCH/home/.markus \
  node scripts/e2e-agent-model.mjs --out /tmp/e2e.json
```

可选：`--baseline <json>` 逐项对比、`--scenarios s1,s3` 只跑部分、`--keep` 保留 scratch 排障、`--deep-scan` 跑全深度 `find -newer`（慢，默认关）。

### 2.2 安全闸（不通过即 exit 2，没有 `--force`）

| # | 断言 | 实现位置 |
|---|---|---|
| 1 | `MARKUS_HOME` 必须显式设置，且以 `/tmp/markus-e2e-` 开头 | 脚本 §1 |
| 2 | `MARKUS_HOME` 不得等于 / 位于真实 `~/.markus` 之下 | 脚本 §1 |
| 3 | `HOME` 也必须指向 `/tmp/markus-e2e-*`，且 `MARKUS_HOME === $HOME/.markus` | 脚本 §1 |
| 4 | 线上库读一律 `sqlite3 -readonly` + 第一条语句 `PRAGMA query_only=1;` | `query()` / `scratchQuery()` |
| 5 | 端口自动探测，探测到 8056 立即中止 | `freePort()` |
| 6 | scratch 目录名含 `$pid`；跑完默认自删 | 调用方 + `main()` |

**第 3 条是实测换来的**：`packages/cli/src/commands/start.ts:732/1198` 等 **69 处**硬编码 `join(homedir(), '.markus')`，只设 `MARKUS_HOME` 时 `sharedDataDir` / `FileKnowledgeStore` / `logs/` 仍会写进**真实** `~/.markus`。必须同时把 `HOME` 指到 scratch。

> 另一个坑：安全闸自己不能用 `homedir()` 判断「线上目录」——脚本会把 `HOME` 指到 /tmp，`homedir()` 跟着变，于是它把 scratch 判成线上、把自己锁死。改用 `os.userInfo().homedir`（来自 passwd，不随环境变量漂移）。

### 2.3 五场景读数（本次实测，全绿）

报告：`5 场景 / 19 断言 / 19 通过 / 0 失败`；scratch 库 `41 表 / 2 agents / 1 task / 6 mailbox_items / 23 次 stub LLM 请求`。

| 场景 | 断言 | 读数 |
|---|---|---|
| **s1 无 @ 群消息** | group-created / message-accepted / turn-enqueued / recipients-observed | `201` / `200`（`reply=E2E-STUB-OK`）/ mailbox **1** 条 / 收件 agent **1 个** |
| **s2 有 @ 群消息** | 同上 | `201` / `200` / mailbox **1** 条 / 收件 agent **1 个** |
| **s3 建卡** | requirement-gate-satisfied / task-created / task-row-persisted | 项目→需求（人类建自动 `in_progress`）→任务 `pending`，`requirement_id` 已挂 |
| **s4 提交评审** | task-approved-to-in_progress / review-transition-accepted / transition-row-audited | `approve 200` → `PUT status=review 200`，`status_transitions` **2** 行 |
| **s5 目录注入 + claim_get** | dm-accepted / prompt-observable / claims-baseline-recorded | 捕获 **11** 次请求；prompt **136 743** 字符 / system **51 423** 字符 / **4** 条消息 / **68** 个工具 / system 标题行 **65**；`[CLAIMS:` **未注入**、`claim_get` 工具 **未提供** |

**s3 的真实契约（重要，后续卡会踩）**：`POST /api/tasks` 被闸门拒绝——「top-level tasks must reference an approved requirement」。必须先把 项目 → 需求 → 建卡 走完。人类建的需求**自动批准**（直接 `in_progress`），不需要再调 `approve`。

**s4 的真实生命周期**：`pending → review` 直跳在 FSM 上非法（实测该路径返回 **500 Internal server error**，而不是 4xx —— 这本身是一条缺陷，见 §3）。正确路径是 `pending → approve → in_progress → review`。

**s5 是两个「还没接的线」的 before 读数**：`[CLAIMS:]` 目录与 `claim_get` 工具都还不存在（`grep -rn "claim_get" packages/*/src` 零命中）。T9/T10 完成后，这两个布尔值必须翻成 `true`——这就是 D1 结论层的进程级判据。

### 2.4 数据隔离读数（硬指标）

| 指标 | 读数 |
|---|---|
| `~/.markus` 顶层条目（前 → 后） | **75 → 75** |
| 新增路径 `newPaths` | **0** |
| `find ~/.markus -maxdepth 3 -newer <标记>` 命中 | **1**（`~/.markus/data.db-wal`，运行中的线上实例自己写的，属预期内热文件） |
| 其中「非预期写入」 | **0** |
| 删除路径 | 0 |

> **已知限制**（写进 §3）：全深度 `find ~/.markus -type f -newer <标记>` 在 78 万文件上 >120s，默认跳过（`--deep-scan` 才跑）。判据降级为「顶层结构逐条比对 + depth≤3 的 -newer」，覆盖 `shared/ logs/ knowledge/ agents/*/*` 这些会踩到的位置。这是**能力边界**，不是「全绿」。

### 2.5 幂等与收敛

- `scripts/baseline-agent-model.mjs`：**窗口键**幂等——同一 `--as-of`（闭合窗口）连跑两次，窗口内读数逐字节相同（`diff` 为空）。体积等易变项打到 stderr，不进正文。
- ⚠️ **`all*` 键当前未按 `asOf` 截断**（2026-12-10 更正；**可实现，不是机制限制**）：`allDecisionsPick` / `allMailboxItems` / `allActivities` / `allActivitiesWithTokens` 是全表计数，线上实例持续写入即漂。**修好前**：「同一 `--as-of` 连跑逐字节相同」**只对窗口键成立**（验证时须**显式排除 `all*` 键**），`all*` 键**暂不可作幂等性或前后对比证据**。修法归 T2：按各表「创建时刻」列截断 —— `agent_decisions.created_at`、`mailbox_items.queued_at`（该表**无** `created_at`）、`agent_activities.created_at`、`agent_activity_logs.created_at`。**修好后本条删除**，幂等性验收升级为**整份 JSON（含 `all*`）逐字节相同**。
- ⚠️ `baselineVersion` 在 T2 同批排除前会作为「变化键」出现在 `--compare` 里：对比说明**暂不引它**，排除后恢复。
- `scripts/e2e-agent-model.mjs`：逐场景硬超时（默认 60s）+ 增量落盘（`--out`，每个场景跑完写一次）+ 看门狗（默认 240s）。**任何场景挂住只会让该场景记一条失败断言，不会拖死整轮**，报告照常产出。

---

## 3 红清单与缺陷（harness 自己跑出来的，附复现）

### 3.1 pre-existing 红（L1，与本卡改动无关）

**唯一的 vitest 红**：

```
FAIL  node  packages/cli/test/commands-start-integration.test.ts
      > start command integration > auto-runs quickInit when config is missing
Error: Test timed out in 60000ms.
```

**归因（按已更正的版本写）**：该用例 L103-113 自己 `rmSync(configPath)`、`delete process.env.ANTHROPIC_API_KEY`、塞入假 `OPENAI_API_KEY`，随后让 `start` 走 quickInit 的供应商校验 → 挂到 60s 超时。

**已排除的错误归因**：曾有人把这条红归为「硬编码端口 8056」。可复核的反证：

```bash
grep -rn "8056" packages/cli/test/ | grep commands-start-integration
# → 零命中
```

（`8056` 只出现在 `api-client.test.ts` 的 URL 字面量里。）所以这条红**不是端口问题**，不要照端口去改。

### 3.2 harness 跑出来的三条结构事实（不是红，是后续卡的 before 读数）

| # | 现象 | 证据 | 关联卡 |
|---|---|---|---|
| 1 | `pending → review` 直跳返回 **500 Internal server error**（FSM 非法转移应回 4xx） | s4 首轮：`{"status":500,"before":"pending","after":"pending"}` | T6（审批/信任层级） |
| 2 | 建卡时 `reviewerId` 传了但 `reviewer_agent_id` 落库为空 | s3 观测：`reviewerId: null`（`tasks.reviewer_agent_id` 默认 `''`） | T6 / D5（manager 档 = 该卡 reviewer 批） |
| 3 | `[CLAIMS:]` 目录未注入、`claim_get` 工具不存在 | s5：`claimsDirectoryInjected=false`、`claimGetToolOffered=false`；`grep -rn "claim_get" packages/*/src` 零命中 | T9 / T10（结论层） |

### 3.3 本次交付的已知限制

1. **全深度 `find ~/.markus -newer` 默认跳过**。线上 `~/.markus` 有 **787 945** 个文件，全深度扫描（每文件 stat）在 macOS 上 >120s，实测把 harness 拖到超时。判据降级为：① `~/.markus` 顶层条目逐条比对（75 → 75）；② `-maxdepth 3` 的 `-newer` 扫描（覆盖 `shared/ logs/ knowledge/ agents/*/*`）。需要全深度证据时加 `--deep-scan`（慢，且超时记为 inconclusive 而非「绿」）。
2. **s5 目前只能证明「观测得到提示词」**。`[CLAIMS:]`/`claim_get` 尚不存在，所以该场景的硬断言是 `prompt-observable`（本次捕获 11 次请求、system 51 423 字符、68 个工具）；两个布尔值是**留给 T9/T10 翻转的读数**，不是今天的能力。
3. **stub provider 不模拟真实上游异常**。今天覆盖的是「正常 200」路径；限流 / 402 / 403 / 超时这些「上游返回奇怪状态」还没进 harness（渠道类卡需要时补，属 T13/T14 之外的后续项）。
4. **`s1/s2` 的 `recipients` 目前恒为 1**，因为种子实例只有 1 个可路由 agent（第二个 agent 已建但群成员路由没选中它）。这是**观测值**，不是「已验证 owner 义务」——D4 的目标态判据要在 T7/T8 用真实多 agent 群验证。
5. **全量计数器当前未按 `asOf` 截断**（2026-12-10 实测补记；**可修，不是机制限制**）：`ledger.allDecisionsPick` / `allMailboxItems` / `allActivities` / `allActivitiesWithTokens` 是全表计数，线上 8056 每回合都在写 ⇒ 固定 `--as-of` 连跑两次仍会漂。**修好后删除本条**——不要把它写成永久限制，也不要给它建长期白名单。
   ```bash
   node scripts/baseline-agent-model.mjs --as-of 2026-12-10T07:00:00Z --out /tmp/a.json
   node scripts/baseline-agent-model.mjs --as-of 2026-12-10T07:00:00Z --out /tmp/b.json
   diff /tmp/a.json /tmp/b.json      # 实测差异键：allMailboxItems 4187 → 4188（窗口键 0 差异）
   ```
   另一处同因读数：本文 §1.2 记 `allActivities = 254 153`，同一 `--as-of` 复测为 **254 209**——差 56 行全部来自全表计数随写入增长。
   **后果（仅修好前成立）**：`--compare` 对全量键会报 diff，把「线上在跑」误读成「改造引起的变化」。**判据纪律（修好前）**：before/after 对比只用**窗口键**（`window.*` / `turns.*` / `ledger.win*`），并**排除 `all*` 与 `baselineVersion`**；全量键只作「当前体量」参考，不参与判定。
   **修法（归 T2；列名已核）**：按各表「创建时刻」列截断——`agent_decisions.created_at`、`mailbox_items.queued_at`（该表**无** `created_at`）、`agent_activities.created_at`、`agent_activity_logs.created_at`，即 `WHERE <col> < :asOfIso`（注释写明选列依据）。**验收（修好后）**：固定 `--as-of` 连跑两次，**整份 JSON（含 `all*`）逐字节相同**——届时本条与「排除 `all*`」的临时纪律一并删除。本卡不改该脚本。

---

## 4 后续卡怎么用这份地基

```bash
# ① 改代码前：取 before
node scripts/baseline-agent-model.mjs --as-of <ISO> --out /tmp/before.json
HOME=/tmp/markus-e2e-$SHA-$$ ... node scripts/e2e-agent-model.mjs --out /tmp/e2e-before.json

# ② 改代码后：取 after，并与 before 逐项对比
HOME=/tmp/markus-e2e-$SHA-$$ ... node scripts/e2e-agent-model.mjs \
  --out /tmp/e2e-after.json --baseline /tmp/e2e-before.json
```

对比只看 `observation.*`（行为读数）与 `scratchDb.*`（结构读数），**不比端口 / 路径 / 时间戳**。

每张卡的判据建议直接引用本文的具体行：

| 卡 | 用哪一节做 before | 翻绿的条件 |
|---|---|---|
| T2 修账本 | §1.2 三个回合数、§1.3 **两路对账**（原列 0 / 派生 1 205 375 203） | 回合数收敛到同一个数；读路径与写路径口径统一后，原列与派生值**对账一致**（两路差收敛）。**不得**只用原列判绿——原列是墓碑，全 0 是结构事实，不是「账本未修」 |
| T3 成本主项 | §1.1 `avgPromptTokens` 151 192.7 / prompt:output 186:1 | 同会话多轮后斜率下降 |
| T6 审批信任 | §3.2 #1 / #2 | 非法转移回 4xx；`reviewer_agent_id` 落库非空 |
| T9/T10 结论层 | §3.2 #3、§1.5 facts 191 行 | `claimsDirectoryInjected=true`、`claimGetToolOffered=true`、facts 谓词族长出 `agent.conclusion.*` |
| T7/T8 信号入口 | §1.4 `channel/activities/mailbox` 分布、s1/s2 `recipients` | 无 @ 群消息 `recipients=1` 且自动回写 = 0 |

---

## 附录 A · 本次两个脚本的实测缺陷（都已在代码里修掉，写下来防止复发）

| # | 缺陷 | 后果 | 修法 |
|---|---|---|---|
| 1 | 安全闸用 `homedir()` 判断「线上目录」 | 设了 `HOME=/tmp` 后把 scratch 判成线上，闸门自锁 | 改 `os.userInfo().homedir`（passwd，不随 env 漂移） |
| 2 | 只设 `MARKUS_HOME` 不设 `HOME` | 69 处硬编码 `homedir()/.markus` 会写进真实目录 | 两者都指向同一棵 scratch 树，并加断言 |
| 3 | `execFileSync('find')` 遇无权限子目录非零退出 | 被 catch 成「0 文件」，隔离断言永远为真（假绿） | 改 `spawnSync`，只读 stdout |
| 4 | stub provider `server.close()` 等 keep-alive 连接 | 整个 harness 挂死到超时 | 记账 socket，关闭前 `destroy()` |
| 5 | `inst.stop()` 里 `child.once('exit')` 在已退出时不触发 | 再挂一次 | 改同步 `killNow()`（SIGKILL，不 await） |
| 6 | 场景等待超时累加（4 × 90s） | 单轮跑不完 | 逐场景硬超时 60s + 增量落盘 + 看门狗 |
| 7 | 假设 `tasks.reviewer_id` / `status_transitions.item_id` | SQL 报 `no such column` | 实际是 `reviewer_agent_id` / `entity_id` |
| 8 | 假设人类建的需求需要 `approve` | `400 ... is in status 'in_progress' and cannot be approved` | 人类需求自动批准，只有 `pending` 才 approve |

> 这 8 条的共同教训（与 ROLE 的纪律对齐）：**外部系统与自己的假设都会撒谎，先验证再重试；失败要读错误本身，不要按猜测改别的**。


