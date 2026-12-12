# facts 存量库升级兼容性 + 当前行谓词 + shell 启动哨兵：设计（R12）

日期：2026-12-12 · 状态：待实施（本文件先于任何代码/卡面） · 载体：PR #544（`refactor/agent-model-v1`，唯一载体，不另开 PR）

## 0. 硬约束（Owner 2026-12-12 12:10 裁定）

1. **数据兼容性是第一优先级**：Markus 有大量开源用户在用，升级路径不得丢失、损坏或永久锁死任何存量库。
2. 不新建需求；全部工作作为任务挂在既有需求 `req_b669ffe450af08a484ab341c` 下，先设计后建卡。
3. 所有改动提交进当前 PR #544，不另开载体。
4. 禁止在服役库（`~/.markus/data.db`，13.1GB / facts 823 行 / 19 列旧形状）上做任何写路径演练；一切在 `sqlite3 .backup` 副本上做。

## 1. 问题面（三项，均已实测，非推测）

### 1.1 facts 唯一索引重建不健壮（storage）

`openSqlite` 打开的 DDL 顺序（`sqlite-storage.ts`）：

1. `SCHEMA_SQL`：`CREATE UNIQUE INDEX IF NOT EXISTS ux_facts_active ... WHERE superseded_by IS NULL`（**旧谓词，必须保持旧**：旧库此时还没有 `deleted_at` 列，改成新谓词会 `no such column`）
2. 列迁移（补 `deleted_at` 等）
3. 升级块：文本嗅探 `idx.sql.includes('deleted_at')` 判形状 → `DROP INDEX` 与 `CREATE UNIQUE INDEX`（新谓词 `superseded_by IS NULL AND deleted_at IS NULL`）是**两次独立 exec**

已实测的失败面：
- 库里若已存在同 triple 的两条当前行，**第 1 步就** `UNIQUE constraint failed (exit=19)` —— 早于一切迁移与升级块，应用**永久起不来**（每次启动撞同一错，诊断日志都读不到）。事务化升级块**修不到**它。
- 第 3 步 DROP 成功、CREATE 失败 ⇒ 索引已丢、open 抛错 ⇒ 永久 wedge。
- 形状判定是文本子串嗅探（R3：从载荷推断结构）。

### 1.2 审计 rule #9 用旧「当前行」谓词（shared）

`identity-audit.ts` rule #9 判「active 重复」用 `superseded_by IS NULL`；而「当前行」在 storage 升级块、`fact-service.ts` 读口与 `retract()` 三处的一致语义是 `superseded_by IS NULL AND deleted_at IS NULL`。`retract()` 只置 `deleted_at`、保留 `superseded_by IS NULL` ⇒ 删段后重写同名 predicate，墓碑行被数成 active ⇒ **假违规**（已在 823 行真库副本上复现：现行谓词 1 / 修法谓词 0）。

### 1.3 shell 会话启动噪声进 stdout（core/tools）

`ManagedSession` 把 stderr 合进哨兵缓冲，靠「banner 必早于第一哨兵」的隐式时序丢弃启动噪声（`onData` 按「此刻有无 pending 命令」丢数据）。无 tty 的 CI runner 上 banner 可落进下一条命令窗口 ⇒ 噪声被当作命令输出返回给 Agent（R4 相邻形态）。已在 CI run `48771400532` 实测红，同 job rerun 转绿。

## 2. 设计

### 2.1 原则（三条，适用于全部改动）

- **P1 存量库优先**：任何形状的库都必须能打开；打不开 = 最高等级缺陷。
- **P2 升级永不静默破坏**：禁止静默删行/丢数据；冲突要么保留墓碑可审计，要么跳过升级并留可读诊断。
- **P3 结构读数判结构**：形状判定用 `pragma index_list/index_info` + 列存在性，不用 SQL 文本嗅探。

### 2.2 facts 索引升级（卡 1）

顺序改为：

1. `SCHEMA_SQL` 保持旧谓词建索引（不动，旧库才能打开）。
2. 列迁移（`deleted_at` 等）照旧。
3. **判重前置**：升级前按「当前行（新谓词同串）」分组统计 `subject_kind, subject_id, predicate` 重复；命中则：
   - 默认路径：**跳过**本次唯一索引重建（保持旧索引/无索引的可用态），`log.warn` 输出冲突 triple 与计数，应用照常启动（P1/P2）；
   - 可选路径（仅显式运维开关）：把冲突行置 `deleted_at`（保留墓碑）后再重建 —— 不做默认行为。
4. **原子重建**：`DROP INDEX` + `CREATE UNIQUE INDEX` 收进同一事务（单 `exec` 多语句或 `BEGIN IMMEDIATE/COMMIT` + 失败 `ROLLBACK`），失败只回到「旧索引仍在」。
5. **降级不楔死**：上述任一失败都被捕获 → 保持可打开态 + 结构化日志（阶段、冲突数、SQL）；唯一索引缺席时不得让 open 抛错。
6. **形状判定**：`pragma index_info('ux_facts_active')` 比列 + 部分索引谓词结构判断，替换 `includes`。

### 2.3 当前行谓词单一常量（卡 2）

- 在 `packages/shared` 定义一次「当前行」谓词常量（`superseded_by IS NULL AND deleted_at IS NULL`），`identity-audit.ts` rule #9 引用它；storage 升级块与 fact-service 读口同一提交对齐，禁止第三套字面量。
- 对拍：只指向升级块那一串（不得指向 `SCHEMA_SQL` 旧串，旧串必须保持旧）；断言用归一空白后的谓词子串。
- 双向证据：① 真检测（无索引库 + 两行当前行 ⇒ 1，标注为量具自检）；② 假违规消（新索引形状：删段→重写同名 ⇒ 0）。

### 2.4 shell 启动哨兵（卡 3）

- 把「启动噪声丢弃」从时序假设改为**结构决定**：显式初始化窗口——首条哨兵前的所有数据一律丢弃；窗口由哨兵/标志位关闭，不依赖「有没有 pending」。
- 必带无 tty 复现：先在无 tty（Linux 容器 / `setsid`）下复现 banner 进 `stdout` 的红，再修绿；断言不得放宽 `shell-session-tools.test.ts`。
- 不动 `detached: !isWin`（setsid）语义与 Windows `cmd /Q` 分支。
- 实测（2026-12-12，bash 5.2.21 无 tty）：噪声的另一半来自 `-i` 本身（banner + 逐行输入回显，`set +o emacs` 无效）⇒ POSIX 分支同时去掉 `-i`（`--norc --noprofile`），窗口保留作纵深防御。

## 3. 兼容性验收矩阵（卡 4，独立验证；全部在 `.backup` 副本上）

| # | 存量库形状 | 期望 |
|---|---|---|
| 1 | 旧形状：19 列 / 无 `deleted_at` / 旧谓词索引 | 打开成功，升级后新谓词索引存在，行数不变 |
| 2 | 有 `deleted_at` / 无 `ux_facts_active` / 有重复当前行 | 打开成功（不抛 19），冲突 triple 有 warn 清单，行数不变 |
| 3 | 有 `deleted_at` / 旧谓词索引 / 有重复当前行 | 原子重建失败 → 回滚到旧索引，应用可开 |
| 4 | 无索引 / 无重复当前行 | 升级成功，`pragma` 读数确认新谓词 |
| 5 | 升级中断模拟（DROP 后杀进程） | 重启后库可打开且索引状态自洽（旧或新，无中间态） |
| 6 | 13GB 生产库 `.backup`（823 行 facts） | 打开耗时与内存可接受；行数零丢失；索引形状符合预期 |
| 7 | 重复行处置后审计 | rule #9 在新形状 = 0；无索引 + 两行同名 = 1（量具自检） |

每格给出：命令原文、退出码、结构读数（pragma / 行数 / 索引 SQL）、pass/fail。

**证伪**：关掉判重/降级（恢复当前 `15f7005f` 行为）⇒ 第 2 格必红（exit=19）；把谓词改回 `superseded_by IS NULL` ⇒ 第 7 格假违规复现。

## 4. 风险与回滚

- 风险 1：判重逻辑本身在大库上耗时 —— 用「按 triple 分组的聚合查询 + `superseded_by IS NULL AND deleted_at IS NULL` 部分索引后置」，先量在读（第 6 格给读数）。
- 风险 2：跳级升级后唯一索引缺席，重复行可继续写入 —— 由 rule #9（修后同串）在该形状上抓，属可观测缺陷，不等于静默。
- 回滚：每项改动是独立 commit，可单独 revert；数据库层无不可逆写（只建/删索引 + 可能的墓碑标记，后者默认关闭）。
- 不做：不改 `SCHEMA_SQL` 旧串；不动选择性索引；不引入自动清理重复行的静默逻辑；不触碰生产库写路径。

## 5. 交付方式

- 全部 commit 进 `refactor/agent-model-v1`（PR #544），不另开 PR。
- 每卡：先红后绿 + 与 CI 同序的本地门（typecheck/lint/guard/security-guard/全量 test），读数写卡面。
- 卡间依赖：卡 1 与卡 2 可并行（同属 storage/shared 语义，需按 §2.3 同提交对齐谓词）；卡 3 独立；卡 4 依赖 1–3 完成。
