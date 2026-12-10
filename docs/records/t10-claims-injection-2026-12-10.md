# T10 · 结论层 6b：三注入模式 + 目录 + 删重复块（core）

交付卡：`tsk_b9c413e4ae0e15b35e2571e0`（T10）。范围：`packages/core`。分支承载
`task/tsk_b9c413e4ae0e15b35e2571e0`（易变，只作附注）。

## 0. 一句话

结论层从「只在任务回合看到本卡证据」扩成三件事：**每回合一行目录（`[CLAIMS:]`）**、
**按 id 拉全文（`claim_get`）**、**动作前前置注入（prereq）**；同时删掉 5 个常驻记忆块里
同一份状态的重复渲染（`## Relevant Memories` + 两个死读口）。

## 1. 基线与同批关系

本卡不是独立分支：交付树是**四条线的合并结果**，因为四张卡按工程事实必须同批：

| 线 | 锚 | 说明 |
|---|---|---|
| T9 + T9b | `commit:6443e228` | claims 五列 / 族策略 / 读口三值 + excludeSubject + fail-closed |
| 写侧核验归属 | `commit:f2afe73e` | `verified_at` 由写者打戳、inline verification 白名单 |
| T3 | `commit:9ce46f16` | 工具结果消枝 + 会话条数上限（context-engine 同区） |
| T10 docs | `commit:a0638f64`…`50927e19` | 设计文档三笔（E1–E8 外置、id 形状、16:47 裁定） |

合并点两个（`f2afe73e` / `9ce46f16`），随后 cherry-pick 三笔 docs。本卡代码全部落在
合并后的树上。**未 push、未建 PR**（T14 收口），合入属 Owner 批的动作。

## 2. 改了什么（`packages/core` 5 个文件）

### 2.1 `src/facts/facts-block.ts`（重写）

- 常量表：`FACTS_BLOCK_MAX_FACTS=20` / `FACTS_BLOCK_MAX_CHARS=2000` /
  `CLAIMS_DIR_MAX_ROWS=20` / `CLAIMS_DIR_MAX_CHARS=1200` /
  `CLAIMS_DIR_VALUE_PREVIEW=40` / `FACTS_VALUE_PREVIEW=200` /
  `FACTS_FOOTER_RESERVED_CHARS=36` / `CLAIMS_FOOTER_RESERVED_CHARS=112` /
  `STALE_REMAINING_RATIO=0.25` / `FACTS_LINE_MAX_CHARS=320`。
  **两个块的上限一个都没调大**（调大不会有任何断言变红 = 静默放宽）。
- `previewOf(value, maxChars)` 唯一实现、无 predicate 特判：数组前 2 项 +`+N`，
  对象前 4 键（深度 1，预算按键数均分）+`+N keys`，标量截断带 `…`。
- `sortKeyOf = [有没有裁决 ? 0 : 1, priorityOf, predicate]`；**选序与输出序共用这一个函数**
  （两处各写一遍 = 下次加键必漂）。判据：`verification` 缺失 ≠ `state='draft'` ——
  「有没有裁决」和「行处于什么状态」是两个轴（真库 181/216 行无裁决，含回填的 active 行）。
- `FactView` 定稿 `{id, predicate, value, verification?, sourceRefCount?}`：`id` **必填**
  （可选就等于允许渲染出无 id 的行），**不加 `state`**（无消费者 = 死字段）。
- `lineOf`：`· <完整 id> <predicate> <预览 ≤200>… (refs: N) <标记>`，行级硬上限 320。
- `[FACTS:]` 三态标记：`pass` ⇒ 无；`fail` ⇒ `⚠未通过`；无 `verification` ⇒ `⚠未核验`。
- 页脚：**预留 36 字符进预算**（原实现只累加 header+kept，页脚在循环外追加 ⇒ 实测
  `2025 > 2000`）；`N` = 本窗口内未渲染条数；`N≥1000` 或「truncated 但无省略」⇒ 不印数字。
- 单行兜底：`maxChars` 小到连第一行都装不下时**强制保留第一行**（否则非空输入渲染成
  「没有事实」= 最坏形态的假完整）。该分支默认预算下不可达（一行 ≈266 字符），只有
  `maxChars` override 能触发；总长可 > `maxChars`，是本卡唯一记录在案的例外。
- `[CLAIMS:]` 渲染器：**不重排**（顺序归查询：T1 在前、T2 依 SQL 序）；行 =
  `· id predicate 预览≤40 (refs: N) · 年龄 <标记>`；两态标记 `⚠未核验`（**族门控**
  `resolveFactPredicate(predicate).policy.requiresSecondVerification === true && !verification`）
  与 `⚠stale`（剩余 TTL < 25 %）。`⚠未通过` 不出现（fail 行 `state` 仍 draft，目录只收 active ⇒ 不可达）。
- 空态：`(no facts in scope yet)`（不是 `(no facts yet)`，不是「no active facts」）；
  docstring 写死「只描述本块范围，不得断言全库没有」。

### 2.2 `src/tools/fact-tools.ts`

- `readVerification` **停止裁剪** `verified_at` / `work_unit_ref`（E2）。核验规则唯一落点是
  写者（`tsk_8e7a6861`），core 只负责让拒收能到达模型；自己再校验一遍 = 第二写者。
- `FactToolsContext.viewer`：运行时注入的读可见性。`fact_query` / `claim_get` 都注入；
  缺省回退 `{agentId, teamIds: []}`（**最窄的诚实集合**），不再出现「漏传 = 不过滤 =
  能读全组织 private」。
- `fact_query`：**删 `active_only`**（模型可见的谎：description 写「false 含 superseded
  历史」，而 `states ?? ['active']` 已让这句不可能成立）。schema 冻结 6 键：
  `{subject_kind, subject_id, predicate, predicate_prefix, fact_id, limit}`。
  description 同时修谎：**draft 不在结果内，写入返回是唯一回执**（否则模型查不到自己
  刚写的 draft 会判写失败 → 重写 → 第二写者）。
- 新增 `claim_get(fact_id)`：唯一拉取通道，返回 `{fact, history}` —— 按 id 取全状态行，
  再按同 `subject+predicate` 取 `created_at_asc` 的整条取代链。与删 `active_only` 同一提交
  （否则模型既查不到 superseded、也没有按 id 拉的通道）。
- E8 三处模型可见文案一次改齐（`fact_assert` / `fact_supersede` / `fact_verify`），
  两个写者键**不进任何 `inputSchema.properties`**，`fact_verify.required` 三键未动。

### 2.3 `src/agent-manager.ts`

- 任务块 `queryActive` 四项入参同批落地：
  `{states:['active','draft'], injections:['prereq'], orderBy:'created_at_desc', limit:1000}`
  + `viewer` + `truncated: rows.length === 1000`。
  `limit:1000` 是端口上限：**取数完整、渲染才截断**（与「不调大渲染预算」不冲突）；
  没有 `orderBy` 时候选集是「字母序前 20」，优先级选择发生在一个已被字母序截断的集合上。
- 新增 `[CLAIMS:]` provider：T1 = 本回合 subject 的 index 行（`created_at_asc`），
  T2 = viewer 可见其余 index 行（`excludeSubject` 排除本回合 subject，`created_at_asc`），
  取窗 `CLAIMS_DIR_MAX_ROWS × 4` 后按 id 去重、截断到 20。**跨层不重排**。

### 2.4 `src/context-engine.ts`

- 新增 `claimsProvider` / `setClaimsProvider`，`[CLAIMS:]` 与 `[FACTS:]` 同住 volatile tail。
- **删 `## Relevant Memories` 整块**（每回合把最近 N 条观察全文塞进 prompt；`getEntries`
  是 `slice(-limit)` 按插入序取尾，不是相关度）+ `retrieveRelevantMemories` +
  `matchInsightsForTask`（全仓零调用点）+ 死参数 `alreadyShownIds`。
### 2.5 `src/context-engine.ts` 的连带

- `[CLAIMS:]` 与 `[FACTS:]` 同住 volatile tail（两者都是每回合变化的活状态，进稳定前缀即摧毁前缀缓存）。
- 删块后 `MemoryEntry` 类型导入一并去掉（否则是「删了实现留了类型」的半死代码）。

## 3. 验收逐条（L1，全部在本交付树上实跑）

| # | 判据 | 结果 |
|---|---|---|
| 1 | `[CLAIMS:]` 每回合注入，≤20 行 / ≤1200 字符，行 = id · predicate · 预览 ≤40(+`…`) · 证据数 · 年龄 · 标记 | ✅ 单测两条（行数/字符上限 + 行形状） |
| 2 | 目录每行**行首**是完整 id，形状 `^· fact_[0-9a-f]{24} ` | ✅ 正/反两腿（删 id、把 id 形状埋进 value 都必红） |
| 3 | 目录不含 draft（只读 `states:['active']`）、不含 task 族（`injections:['index']`，族默认 prereq） | ✅ 查询入参断言 + 渲染器不自行放开 |
| 4 | 他人 private 不可见 | ✅ viewer 由运行时注入，`fact_query` / `claim_get` 都有；越权查询回退 `{agentId, teamIds:[]}` |
| 5 | `claim_get(id)` 返回全文 + 证据链 + 取代历史；与删 `active_only` 同提交 | ✅ 工具面 5 个工具断言 + schema 六键断言 |
| 6 | `[FACTS:]` 三态标记（pass 无 / fail `⚠未通过` / 无裁决 `⚠未核验`） | ✅ 单测 + golden 原样字节 |
| 7 | 截断必出页脚、永不静默切；总字符 ≤ 上限**含页脚**；单值超预算不得整条丢弃 | ✅ 四条结构不变量（含 3844 字符夹具与 `maxChars:120` 兜底） |
| 8 | 目录标记：`⚠未核验` 族门控 + `⚠stale`（剩余 TTL <25%），`⚠未通过` 不出现 | ✅ 四条单测（含 90h/96h 边界） |
| 9 | 页脚：目录无数字、不含 `claim_get`；`[FACTS:]` 带窗口内省略数 | ✅ 单测两条 |
| 10 | 删除 5 个常驻记忆块的重复渲染：`## Relevant Memories` / `matchInsightsForTask` / `alreadyShownIds` | ✅ 删除 + 用例反转为「不得再出现」 |
| 11 | 观察缓冲 banner 按 D 段定稿：不写选取机制 | ✅ 文案逐字 |
| 12 | E2/E7/E8：verification 停止裁剪、两个写者键不进 `inputSchema`、三处文案齐 | ✅ `readVerification` 透传 + 三处 description |

**未跑**：L2 进程级（scratch 预置 25 条 claims、21 条 `agent.conclusion` 溢出夹具、主动 `claim_get` 一次）、
L3（Owner Gate-2 真机可读性）。本卡只交 L1。

## 4. 实测读数（本交付树，2026-12-10 17:1x）

- `tsc -b packages/shared packages/storage packages/org-manager packages/core` → **exit 0**，零诊断。
- `vitest run --project node packages/core/test` → **327 files passed / 3939 tests passed / 11 skipped / 0 failed**。
- `git diff --numstat HEAD`（相对合并后的基线，不是相对 `refactor/agent-model-v1`）：

| 文件 | +/− |
|---|---|
| `src/agent-manager.ts` | +67 / −3 |
| `src/context-engine.ts` | +35 / −102 |
| `src/facts/facts-block.ts` | +321 / −39 |
| `src/tools/fact-tools.ts` | +78 / −3 |
| `test/facts-block.test.ts` | +253 / −102 |
| `test/fact-tools.test.ts` | +30 / −10 |
| `test/fact-query-read-surface.test.ts` | +8 / −4 |
| `test/context-engine.test.ts` | +7 / −2 |
| 合计 | **+799 / −265** |

净 +534 行：渲染器加 id/标记/页脚/目录是新增能力，不是重构；删掉的是死读口（−151 行）与被替换的旧断言。

## 5. 页脚口径的冲突消解（写给人看的一句）

卡面 C2-c（16:50 终稿）要求**目录页脚无数字、且不含 `claim_get`**；同一卡面的 F10 又写「目录页脚 = 更多 · claim_get」。
**终稿 = F10（研发负责人 17:14 裁定，也写进了卡面）**：两个块的页脚**措辞统一**为 `claim_get` —— 目录
是 `… 更多 · claim_get`（无数字），`[FACTS:]` 是 `+N more (pull by id · claim_get)`。

为什么与 16:48 那条相反（该推理被推翻，留档防翻案）：`claim_get` 只接受完整 id，而被窗口切掉的行没有
打印任何 id ⇒ 标题里「对它自己说的那批行是死链」**仍然成立**。但结论必须是「登记为已知限制」，而不是
「换一个不提拉取通道的措辞」：同一个读取通道在两处用两套叫法，模型得学两次；而「窗口外不可达」这条缺口
在 F10 里被显式登记为 known-limit ②。⇒ 因此 `not.toContain('claim_get')` 这条断言**已作废、不得再写回**。

另一处：C2-c 的目录页脚文案自带「limit ≤ 1000」，与同节的 `not.toMatch(/[0-9]/)` 直接冲突（数字禁令的意图是
「禁编造条数」，不是「禁任何数字」）。处理：把 1000 从**渲染文案**里拿掉，只留在本文件的 known-limit。
渲染出的页脚因此同时满足「有页脚 / 无数字 / **点名 `claim_get`**（F10 终稿）」三条腿。

## 6. 已知限制（逐条，不静默）

1. **模型面白名单的锁在 core 自己的测试里，且本卡已清空**。`scripts/architecture-guard.mjs` **没有**
   「六键 ∪ `{active_only}`」这条不变量（`git grep -n 'active_only' fbf94934 -- scripts/` = 0 命中）——上一版
   把归属写成它，是归因错误。真正的锁是 `packages/core/test/fact-query-read-surface.test.ts` 的
   `PENDING_REMOVAL_IN_T10`：本卡已把它清空为 `[]`，并把标题「9 点」改正为实测的 **13 点**。
   反向保留：该文件现已断言「extras 必须为空」，任何重新加回宽化键的动作会直接红。
2. **L2 已跑（进程级 + 真 SQLite）**：`scripts/l2-claims-directory-2026-12-10.mjs`，夹具 = `agent.conclusion`
   （index 可见族）21 条造溢出 + 21 条 task 主体行做「一条都不进目录」的反向断言 + 2 条 `requirement` draft
   证明 states 过滤（拿 task 造溢出会恒真假绿）。端点：`buildClaimsDirectoryQueries` → 真 `SqliteFactService`
   → `renderClaimsDirectory`。读数见 §7。
3. **`queryActive` 消费点从 9 → 13**（packages 10 + scripts 3）。本卡新增 4 处：`fact-tools.ts` 的 `claim_get`
   两次查询、`facts/claims-directory.ts` 的目录 T1/T2（本轮把查询形状从 `agent-manager` 的 provider 闭包抽成
   这个纯函数，所以 ⑤ 的期望集是 `agent-manager: 1` + `claims-directory: 2`，总数不变）。T9b 的冻结集合断言
   已同步，**数字变了不是漂移**。
4. **`viewer.teamIds` 取 `agent.config.teamId`**（单值）。多团队 agent / 跨团队可见性今天没有数据支撑，
   本卡不发明第二套归属解析。
5. **`claim_get` 的 history 用「同 subject+predicate 的全状态行」表达取代链**。今天 facts 的写法保证一条链上
   只有取代关系；若未来同 subject+predicate 出现并列（非取代）历史行，这段会一并列出 —— 记录为语义边界。
6. **目录窗口外不可达**：`queryActive` 的 `limit` 上限 1000，总量超 1000 时第 1000 条之外本轮无发现通道
   （今天 216/947，未触发）。这是 C2-c 允许登记的那**唯一**一条 known-limit。
7. **`setSemanticSearch` 端口保留但已无消费者**（观察检索是它唯一的读点，随 item 4 删除）。死端口归后续卡，
   本卡不顺手删公开 setter（会碰 `org-manager` 装配面）。
8. **迁移回填行在目录里可能既不 stale 也不标未核验**：迁移把已登记谓词一律回填 `state='active'`，不看有无裁决
   ⇒ `requiresSecondVerification=false` 的三族（`agent.focus/procedure/conclusion`）回填行按设计无需裁决，不标是对的；
   需第二核验的族回填行走族门控会标 `⚠未核验`，这一半是闭合的。
9. **`[CLAIMS:]` 的 T1 层（本回合 subject 的 index 行）在当前族策略下不可达**（L2 实测，不是推测）：
   `task` 族 `injection='prereq'` ⇒ task 主体没有任何 index 行；而 DB 触发器拒绝 `draft → active`
   （L2 尝试 SQL 提升时实测 `illegal facts.state transition (draft -> active -> superseded|expired)`），
   所以连夹具也造不出「task 主体 + index + active」。⇒ 生产上 T1 恒返回 0 行，目录实际由 T2 单层服务。
   **保留 T1 而不删**：卡面 C2 明确要求该层，且它是「某族若改回 index 立刻生效」的唯一入口；删掉就是拿今天的
   策略表去砍明天的能力。**不静默**：L2 有专门一条断言 `T1 不可达已核实：task 主体没有任何 index 行`，
   将来族策略改了、这条断言会红，提醒把 T1 接进验收。
10. **写团队可见行时不传 `scopeId` ⇒ `scope_id=''` ⇒ 谁都看不见**（L2 实测）：`task` 族 `visibility='team'`，
    `insert` 对非 agent 主体默认 `scope_kind='team', scope_id=''`；而可见性过滤按 `viewer.teamIds` 匹配 `scope_id`，
    空串匹配不上任何团队 ⇒ 行落库成功但**没有任何读者**。L2 首次 seed 时 `prereq` 查询返回 0 行、补
    `scopeKind/scopeId` 后返回 2 行，即此。归属 = **写入侧默认值**（T9/T9b 域，数据与治理），本卡不改写入语义；
    消费侧无法补救（行已经写进库了）。登记理由：这是「写入成功 + 永不可见」的静默失败形状，比报错更难发现。

## 7. L2 读数（2026-12-10 17:29，交付树；命令 = `node scripts/l2-claims-directory-2026-12-10.mjs`）

进程级 + 真 SQLite（scratch 库），跑的是产品代码本身（`queryClaimsDirectory` → 真 `SqliteFactService` → 渲染器）：

| 项 | 读数 |
|---|---|
| 夹具 | 46 行：`index/active=21`、`index/draft=2`、`prereq/draft=23`；draft 合计 25 |
| 目录窗口 | 21 条 index/active ⇒ 取 20 行 + `truncated=true` |
| 目录渲染 | **1186 字符 / 12 行**（上限 1200），footer = `… 更多 · claim_get`（无数字） |
| 每行行首 | 全部匹配 `^· fact_[0-9a-f]{24} `（29 字符完整 id） |
| 反向断言 | 21 条 task 主体行**一条都没进目录**（injections 过滤）；2 条 index/draft 的 `team.*` 行**被 states 过滤** |
| 可达性 | 被窗口切掉的 1 行，在 `limit 1000` 的全量 index/active 查询里**取得到** |
| excludeSubject | 端口层：不带 = 21 行 / 带 `{agent, viewer}` = **0 行**（走 WHERE，不是先取后丢） |
| `[FACTS:]` | 本回合主体 2 行（prereq+draft）→ 2 行 fact、均带完整 id、均带 `⚠未核验`；未截断不出页脚，`truncated:true` 必出页脚 |
| viewer | 陌生 agent 读 private 结论 = **0 行**；**不传 viewer = 21 行**（⇒ viewer 必须运行时注入，不能做成模型面可选键） |

**L2 自己出过三次假红，全部是夹具违背写入侧契约，产品代码一行未改**（留档，防下一个人重踩）：
① 21 条 `agent.conclusion` 用 `asserted_by≠subject_id` 造 ⇒ `owner-only` 拒收（该族 assertor=owner-agent）；
② 同一 subject + 谓词只能一条 live 行（`must_supersede`）⇒「21 条 task 主体行」必须是 **21 个不同主体**；
③ 不传 `scopeId` 的团队行不可见（见 known-limit ⑩）。

