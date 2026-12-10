# T3 · 接上工具结果消枝 + 会话条数上限（成本主项）

> **卡**：`tsk_b7c8cac6de5fd34d3952baf2` · **分支** `refactor/agent-model-v1`（易变，仅附注）
> **基线**：`docs/design/agent-model-baseline.md`（T1 地基，代码域锚点 `commit:ea2d3dc4` / root `tree:927a0d6e`）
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
| L2 | `scripts/e2e-agent-model.mjs --scenarios s6`（scratch 实例 + stub provider） | **8/8 断言通过**（6 s6 + 2 隔离） | ✅ |
| L3 | Owner 真机一天 avg promptTokens | **未跑（Gate-1，Owner 执行）** | ⏳ |

**一句话**：`elideStaleToolResults` 从「写了不调」变成两个真实调用点（请求包 / 持久化历史），并且会话历史有了**条数上限 + 先消枝后压缩**的超限策略；L2 在 scratch 实例里 6 轮固定夹具上看到斜率由 **+2 523 → −4 034**、请求里未消枝的工具结果收敛到 9 条（`keepRecent=8` + 1 条在途）。

---

## 1 改了什么（4 个 src 文件 + 测试 + 夹具）

| 文件 | 净变化 | 作用 |
|---|---|---|
| `packages/core/src/tool-result-elision.ts` | +91/−0 | 新增 `toolResultCountBoundary` + 两个命名入口 `elideForRequest` / `elideForStorage`。**策略集中在这一处**，两个调用点只提供边界。 |
| `packages/core/src/turn-boundary.ts` | +57/−0（新文件） | `isSyntheticMessage` + `findCurrentTurnStart` 抽成唯一事实源（原来只是 `ContextEngine` 的私有方法，而 `MemoryStore` 也需要同一口径）。 |
| `packages/core/src/context-engine.ts` | +57/−43 | `prepareMessages` 接入消枝（**唯一组装点**）：在 `sanitizeMessageSequence` / `dedupeTransientPrompts` **之后**、水位统计**之前**；删除重复的私有 turn 边界实现（3 处调用点合并为 1 次计算）。 |
| `packages/core/src/memory/store.ts` | +72/−13 | `checkAndCompact` 改为**先 elide 再 compact**；新增 `SESSION_ELIDE_AT=40`、`SESSION_MESSAGE_CAP=1000`（派生自共享 `SESSION_STORAGE_COMPACT_TRIGGER`，不引入第二个独立数字）。 |
| `packages/core/test/tool-result-elision-wiring.test.ts` | +244/−0 | 11 条断言：边界语义、`keepRecent`/`minChars` 生效、跨回合/单回合两种形状、`tool_call_id` 无孤儿、CE 真实组包、Store 40 条拐点与 1000 条上限。 |
| `scripts/fixtures/long-session.mjs` | +113/−0（新文件） | **可复现长会话夹具**（供后续卡复用）：6 轮 × 每轮 4 次大输出调用 + 斜率/收敛/id 成对的纯函数读数。 |
| `scripts/e2e-agent-model.mjs` | +147/−7 | 新增 s6 场景；stub 的 `prompt_tokens` 由常量 1000 改为**请求体字符数折算**（否则「提示词长了多少」被常量完全掩掉）；`LIVE_HOT` 补 `llm-logs/` 与 `agents/*/metrics.json`。 |

合计：`7 files changed, +781 −63`。

### 1.1 三个关键设计判断（复核请先看这三条）

1. **两个入口，一条策略。** `elideForRequest` 保留「当前回合不动」（模块原本的契约，它是 agent 正在推理的工作内存）；`elideForStorage` 用**年龄窗口**（最新 8 条 verbatim，与回合无关）。差别只有一个参数，都写在 `tool-result-elision.ts` 里，调用点只传边界——不存在第二处决定「消什么」。
   为什么必须分开：一个 task 回合可以发 250+ 次工具调用，此时「最后一个真实 user 消息」在 index≈1，**回合制消枝对最贵的会话零效果**。持久化历史用年龄窗口，这条路径才真的动起来。

2. **`MemoryStore` 原地改写历史是被批准的例外，不是回归。** 旧代码在这里写着「禁止原地改写（前缀缓存安全）」。规则在**缓存真正被度量的地方**仍然成立——请求路径按请求生成、回合内字节稳定；而对持久历史，超过 40 条后「字节稳定」值不上「永远重放 240 条死重」。原注释已按此重写，不留一句与代码相反的说明。

3. **`tool_call_id` 不丢是硬不变量，三层都测了。** 单测（`elideForRequest`/`elideForStorage`/`Store` 三条路径各一条断言）、L2（最后请求里 `orphans=0`）。丢 id 是 provider 400，比缓存未命中严重得多。

---

## 2 L2 读数（scratch 实例，`scripts/e2e-agent-model.mjs --scenarios s6`）

夹具：同一会话连跑 **6 轮**，每轮 stub 触发 **4 次** `shell_execute`（`seq 1 4000` ≈ 19KB 输出，稳过 `minChars=2000`）。
为什么每轮 4 次而不是 1 次：`keepRecent=8`，一轮 1 条的话 6 轮才 6 条 < 8，**消枝根本不该触发**——那样的夹具跑绿了只能证明「没生效」。

| 断言 | 期望 | 实测 |
|---|---|---|
| `six-rounds-completed` | 全 2xx | `[200,200,200,200,200,200]` |
| `prompt-series-observed` | ≥4 个轮读数 | **6** |
| `slope-dropped` | `lateDeltaMean < earlyDeltaMean × 0.5` | **early `+2 523` → late `−4 034`** ✅ |
| `elision-active` | >0 条被消枝 | **5** |
| `tool-results-converged` | ≤ `keepRecent + 本轮在途` = 12 | **9** |
| `no-orphan-tool-calls` | 0 | **0** |

**每轮读数（该轮最后一次带工具结果的调用，字符代理值）**：

| 轮 | 1 | 2 | 3 | 4 | 5 | 6 |
|---|---|---|---|---|---|---|
| promptTokens | 30 039 | 30 754 | 33 329 | 35 852 | **27 305** | **27 783** |
| 环比 | — | +715 | +2 575 | +2 523 | **−8 547** | +478 |

第 1–4 轮**逐轮上涨**（每轮新增 4 条大结果），第 5 轮起**掉下来并转平**（`+478`）——与 `keepRecent=8` 的机械预期一致：第 4 轮末历史里已有 12 条旧结果，超出窗口的 4 条开始被替换成 stub。
最后请求里工具消息共 14 条，其中 5 条已是 stub、9 条 verbatim ⇒ **收敛到窗口**。

### 2.1 读数来源必须如实分层（本卡唯一未达成的口径）

卡面写的是「读 scratch 库 `execution_stream_logs` 的 promptTokens 序列」。实测这张表**支撑不了**：

```sql
-- scratch 实例跑完 6 轮后的行数（harness 内实测）
agent_activity_logs  : 18 行有 promptTokens（实际 32 次 LLM 调用）
execution_stream_logs:  1 行 type='llm_request'
```

原因在写者侧，不在读数侧：`Agent.emitAudit` 只有存在 `workspaceActivity.id` 时才落 `agent_activity_logs`，`execution_stream_logs` 的 `llm_request` 事件同样依附于执行流——**普通 chat 回合没有 activity 载体，多数调用不落库**。于是本卡的斜率断言用的是 stub 记录的 `chars/4` **确定性代理值**（`provenance: "stub-estimate(chars/4)"`），DB 序列作为旁证一并记录（`dbSeries`，18 点，前 16 点也是逐点上涨、末点因压缩骤降）。

**这是未达成项，不是等价替代**：斜率判据只关心同一曲线在改造前后的形状，线性代理足以支撑；但「成交额级的绝对读数」仍必须用线上库。→ 已立为后续卡：让 `llm_request` 审计不必依赖 workspace activity 即可落库。

---

## 3 未达成 / 已知限制

1. **L3 未跑**（Owner Gate-1）：真机跑一天核对 avg promptTokens（基线口径 `151 192.7`，设计稿记 `175 051`）。本卡只交 L1/L2。
2. **`execution_stream_logs` 口径未达成**，见 §2.1。读数改用代理值并如实标注。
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
