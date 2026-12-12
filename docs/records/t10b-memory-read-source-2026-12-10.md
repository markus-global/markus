# T10b · 读路径切 claims：core 记忆检索收为单一读源

交付卡：`tsk_5557534a3ef552ddf3534001`（T10b）。范围：`packages/core` 读路径 + `packages/org-manager`
两个消费点 + 一只跨包 L2 守卫用例。分支 `task/tsk_5557534a3ef552ddf3534001`（**易变，仅附注**）。

## 0. 一句话

`MemoryStore` 曾有**三个同池读口**（`getObservations()` / `getEntries(type)` / `search(query)`）
读同一个 `this.entries`，而 `search()` 还把 knowledge.md 策展段、知识归档、观察归档混进同一结果集
（四个介质一个返回值）。本卡把它们收成**一个**入口 `readMemory()`，并让每条结果自带
`provenance: 'curated' | 'observation' | 'claims'` —— 「这条记忆从哪来」从调用方按 id 前缀猜，
变成数据字段。生产形态由 `ClaimsMemoryReadSource` 读结论表（T9 契约 `FactRecord` + `queryActive`），
遗留池保留为一个**实现分支**（不是第四种读法）。

## 1. 交付锚（内容寻址）

| 项 | 值 |
|---|---|
| `commit:`（交付树） | 见 §8 订正表 —— 本文件自身所在提交即交付树 |
| base `commit:` | `f2b8ea97`（T10 已验收交付树） |
| 相对 base 变更面 | 见 §4 实测 `git diff --numstat` |

三条可回滚单元，按序：
1. `24ece512` —— 主体实现（读源契约 + `readMemory` 收口 + 全消费点切换）。
2. `ca2ded1f` —— 追加验收①（`claims-directory.ts` 的 `queryClaimsDirectory` 纯函数 L1）。
3. `56bd8061` —— 追加验收②（两条 L2 harness 的 vitest 执行点）。
4. `13a39e9a` —— 追加验收②加固（断言点计数：`exit 0` 只证「跑过的断言没红」，不证「断言还在」）。
5. 本文件所在提交 —— 仅 `docs/records/`（代码零变更，见 §4 的 delta 说明）。

未 push、未建 PR（T14 收口；合入是 Owner 批的动作）。

## 2. 改了什么

### 2.1 `packages/core/src/memory/read-source.ts`（新建 212 行）

- `MemoryProvenance` 闭集三值；`MemoryReadEntry` / `MemoryReadQuery` / `MemoryReadSource` 契约。
- `provenanceOfPredicate()` —— 谓词 → 来源的**唯一**映射处（`agent.focus.*` ⇒ observation；
  `agent.procedure.*` / `agent.conclusion.*` ⇒ curated；其余 ⇒ claims）。加族只加一行，不在调用方写 if。
- `ClaimsMemoryReadSource`：agent 主体 + `predicatePrefix: 'agent.'`；`states` 缺省 `['active']`
  （**fail-closed**，draft 观察 2000+ 条，缺省放开就是把未判断的观察当结论读）；
  `orderBy: 'created_at_desc'`（缺省 `predicate_asc` 会把候选集截成「字母序前 N」再排序）；
  `limit` 窗口 1000（端口上限：取数完整，截断只发生在读侧的 `limit`）；
  `viewer` 是 thunk 且 `agentId` 为空即**抛错**（可见性参数不可选：漏传 = 能读全组织 private）。
- `rankByText()` 复用 `@markus/shared` 的 `tokenizeSearchQuery` / `scoreKeywordHaystack`，与遗留池
  同一打分实现（两个读源同一 query 给不同名次 = 换个地方重演 R2）。

### 2.2 `packages/core/src/memory/store.ts`（+99）

- `readMemory(query)` = 唯一检索口，分支只有两个：挂了读源就完全交给它；未挂读遗留池。
- `readLegacyMemory()`：行为与旧 `getEntries` / `search` 逐条等价，只多 provenance
  （`this.entries` 与观察归档 ⇒ observation；策展段与知识归档 ⇒ curated）。
- `observationPool()` 取代 `getObservations()` 的**写路径**语义：dream 循环 / `memory_organize` /
  `memory_delete` 的移动源与 `memory_stats` 的缓冲度量。它不是检索口。
- 实现类保留 `getEntries/getEntriesByTag/search/getObservations` 四个**委派型**兼容访问器
  （全部转到上面那条唯一路径），但**从 `IMemoryStore` 生产面删除** —— 生产消费者只能拿到接口，
  所以对它们而言只有一个读口。

### 2.3 消费点全切（`grep readMemory` 实测 8 处）

`tools/memory.ts:198/379`（memory_search / memory_list）、`agent.ts:10822/11012`（日报存在性、
心跳摘要）、`org-manager/src/api-server.ts:7406/7932`（记忆摘要端点、心跳摘要端点，两处显式
`states: ['active','draft']` —— 管理侧检查面必须看得见 draft）。`memory_stats` / `memory_organize`
改走 `observationPool()`（写路径语义）。

### 2.4 `agent-manager.ts`（+10）

`applyFactsCapability` 是 facts 能力的唯一装配点（两条建 agent 路径 + 运行期补装都过它），
读源在同一处挂接：`agent.getMemory().setReadSource(new ClaimsMemoryReadSource({facts, agentId, viewer}))`。
未注入 facts 的部署保持遗留池（`setReadSource(undefined)`）。

### 2.5 语义索引（semantic search）只在遗留读源下生效

claims 下再跑语义索引 = 同结果集混第二个源，正是本卡要杀的 R2。

## 3. 验收逐条

| # | 判据 | 落点 | 结果 |
|---|---|---|---|
| L1-a | 注入源单一 + provenance：每条记忆可追溯来源 | `test/memory-read-source.test.ts`（8 it） | ✅ provenance 闭集映射 / content 渲染 / 查询形状 / viewer 必填 |
| L1-b | 反向不变量：观察池写入 N 条 `type='fact'`，常规回合 prompt 不含其正文（且无 `## Relevant Memories` 常驻块） | 同上 | ✅ 挂 claims 读源后 `readMemory()` 一条观察都看不见；prompt 断言见 it「常规回合 prompt 不含观察正文…」 |
| L2 | scratch 预置 claims（draft / 他人 private / 过期）与 direct sqlite 逐条一致；draft 不默认出现；三口 states 显式 | `scripts/l2-memory-read-source-2026-12-10.mjs`（9 断言） | ✅ 9/9 全绿，exit 0 |
| 追加① | `queryClaimsDirectory` 纯函数 L1 且被根 `npm run test` 收集 | `test/claims-directory.test.ts`（8 it） | ✅ |
| 追加② | L2 脚本有**真**执行点（阻塞合并的门） | `packages/org-manager/test/l2-claims-memory.test.ts` | ✅ 见 §3.1 |
| L3 | Owner 真机 Gate-2 无常驻块回归 | —— | 待 Owner |

### 3.1 追加验收②的形态与证伪读数

- `ci.yml` **一处未改**（`git diff --stat f2b8ea97...HEAD -- .github/` = 空）：`backend-coverage`
  是 job 级 `continue-on-error: true`，把 step 加在那里红了不拦合并 = 假守卫。
- 守卫落 `packages/org-manager/test/l2-claims-memory.test.ts`，`execFileSync(process.execPath, [脚本])`；
  被 `vitest.config.ts` 的 node project include（`packages/*/test/**/*.test.ts`）收集 ⇒ 落在阻塞合并的
  `quality` job 的 Tests(node)。
- 4 个 it：两只 harness 各一条「退出码 0」+ 一条「断言点数为 N」。
- **证伪读数**（不是「先红」，是绿→变异→红→恢复）：把 claims harness 的期望值改成 28 →
  `× 断言点数为 28 … AssertionError: expected 29 to be 28`；恢复 29 → 4/4 绿。
  为什么必须断这个数：`exit 0` 只证明「跑过的断言没红」，把 29 条 check 删剩 2 条退出码依然 0。
- 计数口径（实测）：claims 脚本 `check(` 30 次总出现 / 1 处定义 / **29 调用点**；
  memory 脚本 10 / 1 / **9**。

## 4. 实测读数（本交付树，2026-12-10 17:5x–18:0x）

- `npx tsc -b` → **exit 0**，零诊断。
- 定向 9 文件（memory-read-source / memory-store / memory-tools / memory-tools-extended /
  memory-organize-tools / claims-directory / fact-query-read-surface / l2-claims-memory /
  api-server）→ **390 tests passed，9 files passed**。
- L2 `node scripts/l2-memory-read-source-2026-12-10.mjs` → 9 条断言全绿，exit 0。
- 全量 `vitest run --project node` → **1 failed / 8031 passed / 11 skipped (8043)**（658 文件）。
- 唯一红**已定位**：`packages/cli/test/commands-start-integration.test.ts` —— 单独重跑
  `npx vitest run --project node packages/cli/test/commands-start-integration.test.ts` =
  **1 failed / 15 passed (16)，71.15s**（超时型）。成因是该用例 :103-112 **删掉 `ANTHROPIC_API_KEY`
  + 塞入假 `OPENAI_API_KEY`**，`quickInit` 在这种环境里不收敛 ⇒ 60s 超时；不是端口冲突
  （该文件无 `8056` 字面量，`beforeEach` 用 `getFreePort()` 真起 server，相邻用例同 `runStart()` 通过）。
  【旧结论作废：本报告上一版把成因写成「本机 8056 端口被正在运行的 Markus 实例占用」，研发负责人
  18:04 复核否证，此处按实测归因改写 —— 归因会进 T14 基线报告，不能让下一手照错因去查端口。】
  **结论不变**：pre-existing、与本卡无关 —— 本卡改动面不含 `packages/cli`
  （`git diff --name-only f2b8ea97...HEAD` 零命中），同一红在 base 上也存在。
  同一红在 base 上也存在（上轮读数 1 failed / 8029 passed，差值 = 本卡新增 2 条断言用例）。
- 变更面：`git diff --numstat f2b8ea97...HEAD`（本文件所在提交仅追加 `docs/records/` 一个文件，
  代码零变更）。逐文件读数见 §8。

## 5. 契约面 / 消费方通知

- **`IMemoryStore` 生产面变更**：`getEntries` / `getObservations` / `search` / `getEntriesByTag`
  删除，新增 `readMemory` / `setReadSource` / `getReadSourceKind` / `observationPool`。
  已在实现类保留委派型兼容访问器，但**接口上不再有它们** ⇒ 任何用假 MemoryStore 的测试桩会编译断。
  本卡同步修了 `org-manager/test/api-server-test-helpers.ts` 与 `api-server.test.ts` 的两处假桩
  （实测断点是 `/api/agents/:id/memory` 被宽 catch 吞成 404）。
- **`/api/agents/:id/memory` 响应形状**：entries 从「MemoryEntry」变为带 `provenance` 的读结果。
  ⚠️ **界面消费方需确认**：`web-ui` 侧读取 `entries[].type` 的位置（AgentProfile 内存页）在本卡
  交付后取不到 `type`，属纯 UI 断链、无测试会红 —— 已在本卡登记并需界面工程师按新形状接线（卡
  `tsk_6f1f9d27090452840efd6f9c` 正在补 `timestamp`/`state` 两个诚实字段）。
- `src/index.ts` 导出**未变**（无新增公共导出）。

## 6. 已知限制（逐条，不静默）

1. **写路径未切**（本卡边界）：`memory_save` 仍写 observations.json，claims 只承载迁移后的行。
   写切 claims 是后续卡。因此今天「观察」有两个落点，读侧靠读源选择其一，不同时读。
2. **遗留池分支保留**：未注入 `FactService` 的部署（及测试桩）继续读遗留池。它带 provenance，
   但 provenance 由 `metadata.source` 推导，不是断言级事实。
3. **`memory_stats` 的观察缓冲口径仍读 `observationPool()`**：claims 部署下该值反映的是磁盘池，
   不是 claims 的 draft 行数。本卡不改度量口径（属写路径卡），但已在报告中明示，避免「数字对、
   含义错」。
4. **`getEntriesByTag` 在 store 上仍公开**：仅实现类，接口面无；遗留池用。claims 读源无标签概念，
   传 `tag` 如实回空而不是静默忽略。
5. **`setSemanticSearch` 端口在 claims 读源下无消费者**（T10 已登记为死端口，本卡未删，删会碰
   org-manager 装配面）。

## 7. 复跑方法

```bash
# 1) 建 dist（vitest 与两只 L2 脚本都读 dist）
npx tsc -b

# 2) 定向 L1
npx vitest run --project node packages/core/test/memory-read-source.test.ts \
  packages/core/test/claims-directory.test.ts packages/org-manager/test/l2-claims-memory.test.ts

# 3) L2（也可由上面的守卫用例代跑）
node scripts/l2-memory-read-source-2026-12-10.mjs
node scripts/l2-claims-directory-2026-12-10.mjs

# 4) 全量（提交前口径：全量 test:node，不是只跑 core 目录）
npx vitest run --project node
```

## 8. 台账订正表（保留作废读数，防翻案）

| 轮次 | 曾写 | 实测/订正 |
|---|---|---|
| 第 1 版报告 | 交付锚 `commit:9a82b8e6`、17 文件 +975/−96 | 该 commit 是追加验收②改形态前的孤儿提交（`git cat-file -e` 存在但不在 HEAD 链上）；交付锚改为 `56bd8061` + 18 文件 +1085/−98 |
| 同上 | 「取代已不存在的 9a82b8e6」 | 它存在，只是被取代；措辞错，已订正 |
| 本轮 | 追加验收②只断退出码 | 退出码不防「断言被删」⇒ 已补断言点计数（`13a39e9a`）+ 证伪读数 |
