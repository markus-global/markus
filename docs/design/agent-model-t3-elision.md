# T3 · 接上工具结果消枝 + 会话条数上限（成本主项）

> **卡**：`tsk_b7c8cac6de5fd34d3952baf2` · **分支** `refactor/agent-model-v1`（易变，仅附注）
> **交付锚**：`commit:a47189dc` / root `tree:754d769d`（第 3 轮；L1/L2 读数全部在该锚上实跑，见 §2.3）
> **基线**：`docs/design/agent-model-baseline.md`（T1 地基，代码域锚点 `commit:ea2d3dc4` / root `tree:927a0d6e`）
> **交付锚（本节读数所对应的树）**：`commit:a47189dc` / root `tree:754d769d`
> （易变信息仅附注：分支 `task/tsk_b7c8cac6de5fd34d3952baf2`）
> **日期**：2026-12-10 · **执行**：Markus 运行时工程师 · **范围**：`packages/core` + `scripts`（未动导出面、未动 schema、未动 `packages/shared`）

---

## 0 一页纸

| 层 | 判据 | 读数 | 判定 |
|---|---|---|---|
| L1 | `tsc -b packages/core packages/a2a` | exit 0 | ✅ |
| L1 | `tsc -b`（全仓） | exit 0 | ✅ |
| L1 | `eslint packages/core/src/` | 0 error / 122 warning（全部为既有 `any` 类警告，非本次新增） | ✅ |
| L1 | `architecture-guard.mjs` | 34 处命中全在白名单，契约不变量 27/27 | ✅ |
| L1 | `security-guard.mjs` | ok | ✅ |
| L1 | 新增单测 `tool-result-elision-wiring.test.ts` | **11/11 通过** | ✅ |
| L1 | `vitest run --project node`（全量） | **649 文件 / 7957 用例 / 1 failed / 7945 passed / 11 skipped** | ⚠ 唯一红是 T1 已记录的 pre-existing（见 §3.1） |
| L2 | `scripts/e2e-agent-model.mjs --scenarios s6`（scratch 实例 + stub provider） | **11/11 断言通过**；交付树下同一 commit 连跑 **2 次均绿且读数逐位相同** | ✅ |
| L2 | 同上，交付树 `71e5c47a` 上的**重跑**（用于验证「读数能否迁移」） | **2 红**：`six-rounds-observed` / `live-home-no-unexpected-writes` → 已修为 `a47189dc` | ➡ 已修（§2.3） |
| L3 | Owner 真机一天 avg promptTokens | **未跑（Gate-1，Owner 执行）** | ⏳ |

**一句话**：`elideStaleToolResults` 从「写了不调」变成两个真实调用点（请求包 / 持久化历史），并且会话历史有了**条数上限 + 先消枝后压缩**的超限策略；L2 在 scratch 实例里 6 轮固定夹具上看到斜率由 **+5 792 → +362**（每轮增量从千位数跌到百位数 = 收敛），请求里未消枝的工具结果停在 8 条（= `keepRecent`），`tool_call_id` 零孤儿。

---

## 1 改了什么（4 个 src 文件 + 测试 + 夹具）

| 文件 | 净变化 | 作用 |
|---|---|---|
| `packages/core/src/tool-result-elision.ts` | +91/−0 | 新增 `toolResultCountBoundary` + 两个命名入口 `elideForRequest` / `elideForStorage`。**策略集中在这一处**，两个调用点只提供边界。 |
| `packages/core/src/turn-boundary.ts` | +57/−0（新文件） | `isSyntheticMessage` + `findCurrentTurnStart` 抽成唯一事实源（原来只是 `ContextEngine` 的私有方法，而 `MemoryStore` 也需要同一口径）。 |
| `packages/core/src/context-engine.ts` | +57/−43 | `prepareMessages` 接入消枝（**唯一组装点**）：在 `sanitizeMessageSequence` / `dedupeTransientPrompts` **之后**、水位统计**之前**；删除重复的私有 turn 边界实现（3 处调用点合并为 1 次计算）。 |
| `packages/core/src/memory/store.ts` | +72/−13 | `checkAndCompact` 改为**先 elide 再 compact**；新增 `SESSION_ELIDE_AT=40`、`SESSION_MESSAGE_CAP=1000`（派生自共享 `SESSION_STORAGE_COMPACT_TRIGGER`，不引入第二个独立数字）。 |
| `packages/core/test/tool-result-elision-wiring.test.ts` | +244/−0 | 11 条断言：边界语义、`keepRecent`/`minChars` 生效、跨回合/单回合两种形状、`tool_call_id` 无孤儿、CE 真实组包、Store 40 条拐点与 1000 条上限。 |
| `scripts/fixtures/long-session.mjs` | +190/−0（新文件） | **可复现长会话夹具**（供后续卡复用）：6 轮 × 每轮 4 次大输出调用 + `roundOfRequest`/`lastRequestPerRound` 内容归因 + 斜率/收敛/id 成对的纯函数读数。 |
| `scripts/e2e-agent-model.mjs` | +260/−60 | 新增 s6 场景；stub 的 `prompt_tokens` 由常量 1000 改为**请求体字符数折算**；s6 回合边界用「LLM 行数静默 + rowid 水位」；scratch 实例显式 `MARKUS_FALLBACK_CONTEXT_WINDOW=200000`；`LIVE_HOT` 补齐 agent/团队自写文件。 |

合计：`7 files changed`（行数明细见 §4.1）。

### 1.1 三个关键设计判断（复核请先看这三条）

1. **两个入口，一条策略。** `elideForRequest` 保留「当前回合不动」（模块原本的契约，它是 agent 正在推理的工作内存）；`elideForStorage` 用**年龄窗口**（最新 8 条 verbatim，与回合无关）。差别只有一个参数，都写在 `tool-result-elision.ts` 里，调用点只传边界——不存在第二处决定「消什么」。
   为什么必须分开：一个 task 回合可以发 250+ 次工具调用，此时「最后一个真实 user 消息」在 index≈1，**回合制消枝对最贵的会话零效果**。持久化历史用年龄窗口，这条路径才真的动起来。

2. **`MemoryStore` 原地改写历史是被批准的例外，不是回归。** 旧代码在这里写着「禁止原地改写（前缀缓存安全）」。规则在**缓存真正被度量的地方**仍然成立——请求路径按请求生成、回合内字节稳定；而对持久历史，超过 40 条后「字节稳定」值不上「永远重放 240 条死重」。原注释已按此重写，不留一句与代码相反的说明。

3. **`tool_call_id` 不丢是硬不变量，三层都测了。** 单测（`elideForRequest`/`elideForStorage`/`Store` 三条路径各一条断言）、L2（最后请求里 `orphans=0`）。丢 id 是 provider 400，比缓存未命中严重得多。

---

## 2 L2 读数（scratch 实例，`scripts/e2e-agent-model.mjs --scenarios s6`）

夹具：同一会话连跑 **6 轮**，每轮 stub 触发 **4 次** `shell_execute`（`seq 1 1200` ≈ 4.6KB 输出，稳过 `minChars=2000`）。
为什么每轮 4 次而不是 1 次：`keepRecent=8`，一轮 1 条的话 6 轮才 6 条 < 8，**消枝根本不该触发**——那样的夹具跑绿了只能证明「没生效」。

> 夹具尺寸修正：原为 `seq 1 4000`（≈19KB/条）。实测该尺寸把上下文撑炸：stub 模型无 catalog 条目 ⇒ 走
> `DEFAULT_CONTEXT_WINDOW_FALLBACK = 32768`，而 agent 固定前缀（system+tools）已占 ~28k token ⇒
> 横幅实测 `[CONTEXT 114.7% used — window 33k]`，第一条结果即触发溢出续写、回合被切碎。
> 现为 `seq 1 1200` + scratch 实例显式 `MARKUS_FALLBACK_CONTEXT_WINDOW=200000`（`router.ts:57` 的文档化开关）。
> 两处必须同时改：仅缩夹具仍超 33k；仅抬窗口则夹具读不到收敛形状。

| 断言 | 期望 | 实测 |
|---|---|---|
| `six-rounds-completed` | 全 2xx | `[200,200,200,200,200,200]` |
| `six-rounds-observed` | 每轮跑到静默 | `[true ×6]` |
| `prompt-series-observed` | ≥4 个轮读数 | **6** |
| `slope-dropped` | `earlyDeltaMean > 0 && lateDeltaMean < earlyDeltaMean × 0.5` | **early `+5 792` → late `+362`** ✅ |
| `reading-sources-agree` | DB 与请求体两路同判 | **一致** ✅ |
| `elision-active` | >0 条被消枝 | **8** |
| `tool-results-converged` | ≤ `keepRecent + 本轮在途` = 12 | **8** |
| `no-orphan-tool-calls` | 0 | **0** |

**每轮读数（`execution_stream_logs.metadata.promptTokens`，每轮最后一次调用）**：

| 轮 | 1 | 2 | 3 | 4 | 5 | 6 |
|---|---|---|---|---|---|---|
| promptTokens | 30 973 | 36 738 | 42 557 | 44 650 | 44 891 | 45 375 |
| 环比 | — | +5 765 | +5 819 | +2 093 | **+241** | **+484** |

前 3 轮**逐轮大幅上涨**（每轮新增 4 条大结果），第 4 轮起增量掉到百位数并转平——与 `keepRecent=8` 的机械预期一致：
第 3 轮末历史里已有 12 条旧结果，超出窗口的 4 条开始被替换成 stub。
最后请求里工具消息共 16 条，其中 8 条已是 stub、8 条 verbatim ⇒ **正好收敛到 keepRecent**。

### 2.1 读数源：卡面指定的 `execution_stream_logs`（已实测可用）

> **撤回上一轮的结论。** 上一版 §2.1 写「这张表支撑不了、只能用 chars/4 代理」，依据是「1 行 type='llm_request'」。
> 2026-12-10 复核实测**推翻**该读数：同一 HEAD 连跑 3 次均为 19 行。原因是我当时在**错误时机**查了表——
> `execution_stream_logs` 经 `StreamWriteBatcher` **批量落盘**，回合刚结束时行还没落，于是读到了半成品。
> 这是一次「量具读数错误」，不是表的能力问题。

全绿那次 scratch 实测（`/tmp/markus-e2e-t3-r5-25243/.markus/data.db`）：

```sql
-- execution_stream_logs 总行数 / llm_request 行 / 带 promptTokens 的行
--   67      |  19  |  19    ← 19 行全带 promptTokens，零缺失
-- type 分布: llm_request 19 / status 15 / tool_start 14 / tool_end 14 / text 5
-- agent_activity_logs 对照: llm_request 18 行，18 行全带 promptTokens
```

于是本卡的斜率断言**主读数**改为该表：`provenance: "execution_stream_logs.metadata.promptTokens"`。
每轮读数由「**本 agent 作用域的 rowid 水位**」切分：该轮开始前记 `MAX(rowid)`，跑完后取水位之后的行、
取最后一条（= 该轮最后一次调用）。水位单位必须是 `rowid` 不能是 `COUNT(*)`——两者混用会让前面轮的尾行
混进来，序列尾值碰巧对、`roundRowCounts` 虚高（本轮自查发现并修正）。

stub 侧同一批请求的 `chars/4` 序列**降级为交叉校验**（`reading-sources-agree`），不再充当主读数。

### 2.2 可复现性：同一 commit 连跑 3 次，逐位相同

复审驳回的核心是「同一 commit 3 跑只 2 绿」。根因在**取样**：旧实现用「窗口中最后一个带 tool 的请求」
切回合，而回合是异步的——`ensureTwoAgents` 的启动期请求一多，索引就整体偏移。

改为「**LLM 行数静默 + 水位递增**」判据后（水位之后至少出现 1 行、且此后 4s 无新行 = 该轮结束），
在 `commit:c189d26f` / root `tree:846b203d` 上连跑 3 次：

| 次 | 断言 | promptTokens 每轮序列 | deltas | early → late | elided / verbose | orphans |
|---|---|---|---|---|---|---|
| RUN1 | 11/11 | 30 973 / 36 738 / 42 557 / 44 650 / 44 891 / 45 375 | +5 765 / +5 819 / +2 093 / +241 / +484 | +5 792 → **+362** | 8 / 8 | 0 |
| RUN2 | 11/11 | （逐位相同） | （相同） | 同 | 同 | 0 |
| RUN3 | 11/11 | （逐位相同） | （相同） | 同 | 同 | 0 |

三次 artifact 的 `generatedFrom` 均为 `commit:c189d26f` / `tree:846b203d`，**同锚点**；
读数**逐位相同**（非近似）。`earlyDeltaMean > 0` 保证基线确实在涨，避免「都不涨」被误判为斜率下降。

机制解释：每轮 4 条结果 ×≈4.6KB；`keepRecent=8` ⇒ 第 3 轮起超出窗口的旧结果开始被替换成 stub，
第 4 轮后每轮增量从 +5.8k 跌到百位数（+241/+484）= **收敛**。最后请求 16 条工具消息中 8 条已 stub、
8 条 verbatim，`orphans=0`。

### 2.3 交付树重跑：读**不能**从旧 commit 迁移；以及由此抓到的两个量具缺陷

> 上一版稿子里有一句结论：「相对 `c189d26f` 只改 docs / rowid 水位单位 / 白名单，**packages 与 scripts 的行为面未变**」，
> 所以三次绿读数可以沿用到交付树。**这句话是错的**，实测当场推翻——这也是本节存在的原因。

在交付树 `commit:71e5c47a` 上原样重跑（`--scenarios s6 --keep`）：**2 条红**。

| 断言 | 期望 | 实测（`71e5c47a`） |
|---|---|---|
| `six-rounds-observed` | 每轮跑到静默 | **`[true,false,false,false,false,false]`**（场景 **306.3s**） |
| `live-home-no-unexpected-writes` | 0 | `agents/*/session-fragments.json`、`session-fragments-archive.json` |

**红 1 是真功能性缺陷，由 `71e5c47a` 自己引入**：该提交把回合水位换成 `MAX(rowid)`（为了和切片条件 `rowid > watermark` 同单位），
但 `waitQuiet` 循环里**仍然拿 `COUNT(*)` 与这个 rowid 水位比较**。第 1 轮 `watermark=0`，`COUNT > 0` 侥幸成立；
第 2 轮起 `COUNT(8..19)` 恒小于 `rowid(24..)` ⇒ `n > watermark` 永不成立 ⇒ 每轮空等 60s。
**失败形状本身就是线索**：只有第 1 轮通过 —— 这是初值 `0` 掩盖了单位错配，而不是"量具抖动"。

**红 2**：`session-fragments.json` / `session-fragments-archive.json` 是运行中 agent 自己写的会话片段池，白名单漏项。

修法（`commit:a47189dc`）：删掉 `COUNT(*)` 版 helper，`waitQuiet` 只留 `maxLlmRowid()`——**读数与阈值同单位**；
`LIVE_HOT_RE` 补两条；顶层 `live-home-zero-new-paths` 不放宽。

修复后在同一棵树**连跑 2 次，均 11/11 全绿、读数逐位相同**：

| 次 | `generatedFrom` | 断言 | promptTokens 每轮序列 |
|---|---|---|---|
| RUN1 | `commit:a47189dc` / `tree:754d769d` | 11/11 | 30 966 / 36 732 / 42 550 / 44 644 / 44 884 / 45 369 |
| RUN2 | 同上（逐位相同） | 11/11 | （逐位相同） |

`deltas = [+5 766, +5 818, +2 094, +240, +485]`，`earlyDeltaMean +5 792 → lateDeltaMean +362`（`slope-dropped` 绿），
`elided=8 / verbose=8 / toolMessagesTotal=16 / orphans=0`，`roundRowCounts=[2,4,4,3,1,1]`，单跑 **28.3s**（修复前 306.3s）。

> **本节的可复用判据（写给下一个改 harness 的人）**
> 1. **改判据单位后必须同步改比较项**，并检查该 helper 的**全部**调用点；两套单位的 helper 并存 = 把错配留成可选项。
> 2. **出现「只有第 1 轮通过」的形状，先怀疑初值（0/null）掩盖了单位或类型错配**，不要当成随机抖动。
> 3. **读数不能跨树迁移**：同一条命令在旧 commit 上绿，不能证明新树上可用——`scripts` 的行为面会变。交付前必须在**交付树**上重跑。

---

## 3 未达成 / 已知限制

1. **L3 未跑**（Owner Gate-1）：真机跑一天核对 avg promptTokens（基线口径 `151 192.7`，设计稿记 `175 051`）。本卡只交 L1/L2。
2. ~~`execution_stream_logs` 口径未达成~~ **已达成（撤回）**：见 §2.1，该表实测 19 行全带 promptTokens，本卡主读数已改回该表。
3. **单回合超长会话：请求侧不消枝，只有持久化侧兜住。** `elideForRequest` 保留「当前回合不动」的模块原契约；一个 250 次调用的 task 回合在请求侧**仍是零消枝**，靠 `MemoryStore` 的年龄窗口逐条收敛。要不要把请求侧也改成年龄窗口，是一个产品判断（「本轮第 20 次调用读到的文件，第 200 次还要不要 verbatim」），不在本卡擅自决定。
4. **harness stub 的 `prompt_tokens` 由常量 1000 改为字符代理值**——T1 基线 JSON 里该字段是常量，跨版本对比该字段无意义；其余读数不受影响。已在脚本注释里写明。
5. **共享常量 `SESSION_STORAGE_COMPACT_KEEP`（=1000）仍是死常量**（`store.ts` 一直用 `floor(trigger/2)` 派生）。它在 `packages/shared`，超出本卡「范围：core」，留给 T13 死重清理。
6. **未 push、未建 PR、未跑远端 CI**（T14 收口）。本卡只有本地提交。

---

## 4 复跑方式

```bash
# L1
npx tsc -b && npx eslint packages/core/src/ \
  && node scripts/architecture-guard.mjs && node scripts/security-guard.mjs \
  && npx vitest run --project node

# L2（安全闸强制：MARKUS_HOME 必须指向 /tmp/markus-e2e-*）
SR=/tmp/markus-e2e-t3-$$; mkdir -p "$SR"
HOME="$SR" MARKUS_HOME="$SR/.markus" \
  node scripts/e2e-agent-model.mjs --scenarios s6 --out /tmp/t3-l2.json
```
