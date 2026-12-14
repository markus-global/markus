# 删除异步化：把团队 / 成员 / 技能的文件清理移出事件循环

> **Engineering record.** Moved here from `docs/design/` on 2026-12-14: this shipped in the same PR,
> and `design/` only holds work that is not shipped yet. The behaviour it produced now lives in the
> code and in the deletion-job contract in [`architecture/state-machines.md`](../architecture/state-machines.md).

> 需求：团队/成员删除改为后台异步清理：不再阻塞事件循环，全站不再卡死
> 卡片：`tsk_1201ea2c93b7db9d9c9a4391`（1/3 后端）
> 日期：2026-12-08

## 1. 现象

删除团队（尤其勾选「同时删除成员 + 清除文件」）时，若团队目录或成员 agent 家目录文件多，
整个应用卡住：所有页面、轮询、聊天全部无响应，直到删除完成。

实测读数（本机 APFS）：成员 agent 家目录含 `worktrees/`，单目录最高 196 万文件；
25 秒扫描 330 万文件仍未扫完。

## 2. 根因

单线程 Node 事件循环被**同步递归删除**占满，请求全部排队。

| # | 位置 | 问题 |
|---|---|---|
| 1 | `packages/org-manager/src/api-server.ts` DELETE `/api/teams/:id` | `await orgService.deleteTeam(...)` 完成后才 `json(200)`；请求线程等整个删除 |
| 2 | `packages/org-manager/src/org-service.ts` `deleteTeam` | 成员**串行** `fireAgent`；团队目录 `rmSync(recursive)` |
| 3 | `packages/core/src/agent-manager.ts` `removeAgent` | 成员 agent 家目录 `rmSync(recursive)`（含 worktrees） |
| 4 | `packages/org-manager/src/routes/skills.ts` 技能卸载 | 直接 `rmSync(skillDir, recursive)`，同一阻塞模式 |

`rmSync` 是**一次同步系统调用循环**，期间事件循环不返回 —— 因此不是「慢」，是「全站停」。

## 3. 设计

> ⚠️ **§3.3 / §3.5 / §3.6 中一切「租约 / 心跳 / `attempts` / `recovering`」的描述，以及 §3.7 第 1 条的括注与第 4 条，
> 已在 2026-12-10 收口轮作废**：现行契约是四态 `pending/running/done/failed`、无租约、无心跳、
> 无 `attempts`；进程死亡留下的 `running` 行由**启动时一次** orphan 回收（带原因）打回 `pending`，
> `failed` 是终态、唯一出口是显式 `retry`。**现行契约以 §7.2 / §7.3 为准**。
> **例外（不随本节作废，仍在生效）**：§3.7 第 2 条（`enqueue` 不在事务内 kick）、第 5 条（门禁边界）、
> 第 1 条主句（串行消费是正确性前提）、第 3 条（`deleteTeam` catch 后内存态 —— 已迁入 §7.7 第 6 条）。
> 打「历史」戳之前先做一次差集：哪些是旧形状（可作废）、哪些仍是有效限制/债务（必须迁走，否则从台账上消失）。

### 3.1 一条不变量：请求路径只记账，重活在后台

- **请求路径（DELETE）**：鉴权 + 校验 + **一个事务**内完成
  「清团队/成员 DB 引用」+「写一条删除任务行」→ 立即 `202 { jobId, status:'pending' }`。
  请求路径**禁止任何 `rmSync`**。
- **后台 runner**：`fs.promises.rm({ recursive:true, force:true, maxRetries })`（走 libuv
  线程池，逐条目异步、每批操作之间让出事件循环），成员/目标**逐个**删，每次之间 `await setImmediate`。

### 3.2 唯一写者

删除任务行（`deletion_jobs`）只有一个写者：`DeletionJobService`。
- `enqueue()` 在调用方传入的事务里写 `pending` 行（与 DB 引用清理同一事务 ⇒ 原子）；
- runner 是唯一把行推进到 `running` / `done` / `failed` 的代码；
- runner 全进程单循环、串行消费 ⇒ 同一时刻只有一个删除在跑，不会两个 runner 抢同一个 job。

### 3.3 状态机（**failed 是终态，唯一出口是显式 retry**）

```
pending ──claimNext(原子条件更新)──> running ──全部目标删净──> done
                                       │
                                       ├─有目标抛错(EBUSY/EACCES)──> failed  ← 终态，等 retry
                                       │
                                       └─进程死亡 ⇒ 租约(90s)过期
                                            └─reclaimExpired(): attempts+1
                                                 ├─ attempts < 3 ──> pending（重新认领，从头再跑）
                                                 └─ attempts ≥ 3 ──> failed（不再重投，避免每次启动重跑必失败删除）

failed ──POST /api/deletion-jobs/:id/retry（requeue：attempts 归零）──> pending
```

三条纪律（此前文档承诺与代码不一致，现已对齐）：

1. **failed 不会在重启时自动重跑**。这是刻意的：一个反复失败的删除每次启动重跑一次，
   只会把启动拖慢并把日志刷满。恢复出口是**显式**的 `retry()`（`POST /api/deletion-jobs/:id/retry`），
   它走 repo 的条件更新 `requeue()`（`WHERE status='failed'`），因此**不会**复活或双跑活任务。
   有了这条，2/3 卡承诺的「失败重试」在后端才有路。
2. **崩溃 ≠ 失败**。进程死亡留下的是 `running` + 过期租约，由 `reclaimExpired()` 回收重跑
   （最多 3 次），所以「中途重启必续跑」与「不会无限重跑」同时成立。
3. **租约是僵尸的唯一判据**：认领写 `now + 90s`，runner 用 30s **心跳**续租（与目标边界无关 ——
   `rm -rf` 一棵大目录可以远超一个租约窗口）。只有活进程能续租，因此进程死 ⇒ 租约自然过期。
   `recover()` 与 `reconcileExpired()` 调同一个 `reconcileAndKick()`：「谁还欠着活」只有一份定义。

- **幂等**：`fs.rm({force:true})` 对已不存在的目录是 no-op；`removeAgentRuntime` 对不在内存的 agent 是 no-op；
  因此续跑 = 整条 job 从头再跑一遍，不需要「进度断点」这种第二份真相。

### 3.4 删除期间的一致性

- 团队在请求路径就**从内存表移除** ⇒ 该团队其它操作（GET/PATCH/members…）自然 404。
- 成员 agent 的 DB 行在同一事务里删除 ⇒ `GET /api/agents/:id` 404；运行时对象由 runner 收尾（stop + 资源回收）。
- 回读自校：job `done` 后，manifest 里每条路径都不存在，DB 行已删。

### 3.5 契约面（新增，不改既有字段）

- `DELETE /api/teams/:id?deleteMembers=&purgeFiles=` → **202** `{ deleted:true, jobId, status:'pending', purgedFiles }`
- `DELETE /api/agents/:id?purgeFiles=true` → **202** `{ deleted:true, jobId, status:'pending' }`
  （不带 `purgeFiles` 时仍 200：没有文件活，本来就不阻塞）
- `DELETE /api/skills/installed/:name` → **202** `{ deleted:true, jobId, status:'pending', removedFromAgents }`
- `GET /api/deletion-jobs/:jobId` → `{ job }`（job 含 `id/orgId/kind/status/teamId/labels/error/createdAt/updatedAt/startedAt/finishedAt`；
  **没有 `attempts` / `leaseUntil`** —— 收口轮已删，见 §7.2/§7.3）
- `GET /api/deletion-jobs?status=pending,running&limit=50` → `{ jobs: [...] }`，**按 org 过滤**
- `POST /api/deletion-jobs/:jobId/retry` → **202** `{ job, status:'pending' }`；非 `failed` → **409** `DELETION_JOB_NOT_FAILED`
- 路径校验失败（fail-closed）→ **400** `UNSAFE_DELETE_PATH`（一行不写、目录不动）

`labels` 是 **write-once** 快照：在删除前取名字（团队名 / agent 名 / 技能名），只 INSERT 时写、
永不 UPDATE —— 对象行已删时重读只会拿到空。没有 `resolveLabels` 回调、也没有任何改 labels 的 repo 方法。

### 3.6 表结构（纯新增）

`deletion_jobs`：`id` PK / `org_id` NOT NULL REFERENCES organizations(id) / `kind` CHECK(team|agent|skill) /
`status` CHECK(pending|running|done|failed) / `team_id` / `agent_ids`(JSON) / `human_user_ids`(JSON) /
`paths`(JSON, **已校验**的绝对路径) / `labels`(JSON, write-once) / `error` /
`created_at` / `updated_at` / `started_at` / `finished_at`（**收口轮已删 `attempts` / `lease_until` 两列**，见 §7.3），
索引 `idx_deletion_jobs_org_status(org_id, status, created_at)`。既有表 / 列 / 迁移数组一律不动。

- **org_id NOT NULL**：kind='skill' 时 team_id 为空但 org 不会空。去重查询 `findUnfinishedByTeam(orgId, teamId)`
  下推到 SQL 且带 org 维度 —— 否则一个组织删 skill 会被另一个组织的记录挡住，甚至读到别人的 `paths`。
- **CHECK 由 DB 强制**：TS 联合类型挡不住线上脏值。写错一个字符（如 `runing`）这行就永久掉出
  「还欠着活」的集合、静默变成孤儿目录 —— 这是评审打回的第二项。
- **repo 只暴露窄方法**：`create / findById / claimNext / renewLease / markDone / markFailed /
  reclaimExpired / requeue / findUnfinishedByTeam / list`。**没有** `updateStatus(id, status)`：
  状态机属于治理语义，通用 setter 就是第二写者的口子。
- **schema 语义归属**：数据与治理工程师；DDL 由本卡一次提交，经其 review 通过。

## 3.7 已知限制（明确记录，不静默）

1. **串行消费是正确性前提，不是性能选择。** 删 team A 与删其成员 agent X 两条 job 的 `paths` 会重叠；
   只有「单 job 串行 + force 幂等」才让它良性。**将来若要提速改成并发池，必须先补路径重叠锁**，
   否则同一棵树会被两个执行者同时删。
   （租约只用来判死，不用来并发：`claimNext` 只认 `pending`，绝不抢租约未过期的 `running`。）
2. **`enqueue` 不自己 kick 事务**：首次认领被延到下一 macrotask（`setImmediate`），
   而 `runInTransaction` 是同步的 ⇒ 认领必然发生在 commit/rollback **之后**。事务回滚时行本就不存在，
   runner 自然找不到它，不存在「202 带着一个不存在的 jobId」。
3. **`deleteTeam` 的 DB 事务 catch 之后仍在内存里改过状态**：这是既有形状（不在本卡范围），
   catch 处已显式注释「台账可能说谎」，由下一次 reconcile 收敛。属已知债务，不静默。
   **（2026-12-10 已迁入 §7.7 第 6 条 —— 唯一清单；此处保留原位只为不打断引用。）**
4. **单进程假设已由租约解除**：两进程共享同一 sqlite 时，`claimNext` 的「只认 pending」+ 租约过期回收
   足以避免双跑（不再依赖「markRunning 允许抢 running」那种会双跑的实现）。
5. **门禁的边界**：`deletion-no-sync-rm` 覆盖已知写法（`rmSync` / `rmdirSync` / `unlinkSync` /
   `execSync rm -rf` / `exec rm -rf`）+ 两条结构断言（storage 内禁止文件系统删除、runner 必须
   `import fs/promises`）。正则门禁只能挡已知形状；结构断言是更难绕过的那一半。
   `purgeOrphanedAgentDirs`（启动期孤儿清理）仍是 `rmSync`，属卡外范围，已登记。

## 4. 测试计划

| 断言 | 类型 | 证伪方式 |
|---|---|---|
| 团队目录 5 万文件 + 成员 worktree：DELETE 返回 `< 1s` 且 `202` | 集成 | 换回 `rmSync` ⇒ 超时红 |
| 删除进行中并发 20 个普通 GET：p95 `< 200ms` | 集成 | 换回 `rmSync` ⇒ p95 红 |
| job 跑到 `done` 后目录消失、DB 行不存在（回读） | 集成 | 不删文件 ⇒ 红 |
| 重启续跑：写一条 `pending` 行 + 构造新 service `recover()` ⇒ `done` | 单元 | 去掉 recover ⇒ 停在 pending |
| 幂等：对已删净的 job 再跑一次 ⇒ `done`，不抛 | 单元 | 抛错 ⇒ 红 |
| 单写者：并发 enqueue 两个 job，runner 串行，两个都 `done` | 单元 | 并发重叠 ⇒ 红 |
| 请求路径无 `rmSync` | 架构门禁 | 加回 `rmSync` ⇒ 门禁红 |

## 5. 落地清单（本次改动的文件）

| 文件 | 改动 |
|---|---|
| `packages/storage/src/sqlite-storage.ts` | 新增 `deletion_jobs` 表（纯新增）+ `SqliteDeletionJobRepo`（`markRunning` 条件更新 = 原子认领） |
| `packages/storage/src/index.ts` | 导出 `SqliteDeletionJobRepo` / `DeletionJobRow` |
| `packages/org-manager/src/storage-bridge.ts` | 暴露 `deletionJobRepo` |
| `packages/core/src/agent-manager.ts` | 拆出 `removeAgentRuntime`（只做运行时收尾）+ `purgeAgentDataDir`（`fs.promises.rm`）；`removeAgent` 不再 `rmSync` |
| `packages/org-manager/src/deletion-job-service.ts` | **新增**：唯一写者 / 单循环串行 runner / `recover()` 启动续跑 / 幂等 |
| `packages/org-manager/src/org-service.ts` | `deleteTeam` 改为「内存记账 + 单事务清引用+写任务行」并返回 `jobId`；新增 `requestAgentDeletion` / `requestPathDeletion`；`fireAgent` 支持 `deferFiles` |
| `packages/org-manager/src/api-server.ts` | DELETE 团队/成员 `202`；`GET /api/deletion-jobs/:id` 与列表；`setStorage` 装配 + `recover()` |
| `packages/org-manager/src/routes/skills.ts` | 技能卸载改走删除任务，不再 `rmSync` |
| `scripts/architecture-guard.mjs` | 新增不变量 `deletion-no-sync-rm`：删除路径不得出现 `rmSync`、团队 DELETE 必须记任务并回 202 |

## 6. 验证结果（2026-12-08，本机 macOS/APFS）

- `tsc -b packages/storage packages/core packages/a2a packages/org-manager`：通过。
- `node scripts/architecture-guard.mjs`：通过，契约不变量 30/30（含新增 `deletion-no-sync-rm`）。
- `eslint`（改动文件）：0 error。
- 新增测试：`deletion-jobs.test.ts`（DB）6 条、`deletion-job-service.test.ts` 8 条、
  `deletion-async-http.test.ts` 5 条，全绿。
- 关键读数：
  - 6000 文件异步删除期间事件循环 **p95 < 200ms**；
  - 同一删除换回 `rmSync`（对照组）事件循环被按住 **> 200ms**（探针有效，证明前一条不是空断言）；
  - 真实 `deleteTeam`：返回耗时 **< 1s**，返回时团队目录**仍在**（⇒ 请求路径没有同步删）；
    后台跑完后目录消失、`deletion_jobs` 行 `done`、`teamRepo` 行已删。

## 7. 收口轮（2026-12-10）：契约不再说谎 + 安全收口 + 复杂度收敛

本轮不是新功能，是把 #534/#535 里「能跑但不对劲」的六处一次收掉。**改动文件与第 5 节同源**，
所以做成同一张卡的 stacked PR，而不是另开卡（两张卡 = 两个写者）。

### 7.1 安全：job 读取/重试按 org 收口
`GET /api/deletion-jobs/:id` 原来只 `requireAuth`，不校验 `job.orgId`（`list` 收了、`get` 没收）⇒
跨组织能读到别人的 `labels`（团队/成员名）与 `paths`（绝对路径）。修法：`job.orgId !== authOrgId`
回 **404**（不是 403 —— 403 会确认「这条 job 存在」）。`POST /:id/retry` 同一处同改。

### 7.2 响应契约（逐条对照）

| 端点 | 旧 | 新 |
|---|---|---|
| `POST /api/builder/artifacts/:type/:name/uninstall` | 200 `{uninstalled,type,name,removedAgents,removedTeamId}`（`requestPathDeletion` 返回值被丢弃 ⇒ 永无 jobId） | **202** `{uninstalled,type,name,jobId:string\|null,removedAgents,removedTeamId?}` |
| `DELETE /api/skills/installed/:name` | 202 `{deleted,name,deletedFs,jobId,status:'pending'\|'done',removedFromAgents}` | **202** `{deleted,name,jobId,removedFromAgents}`（删 `deletedFs` + `status`） |
| `DELETE /api/teams/:id` | 202 `{deleted,purgedFiles,jobId,status:'pending'}`（jobId=null 时也说 pending） | 同左，但 **`status` 只在 `jobId` 非空时出现** |
| `DELETE /api/agents/:id?purgeFiles=true` | 同上 | 同上 |

- `deleted:true` / `uninstalled:true` 的真语义（写进响应旁注释）：**只表示已从 registry 与各 agent
  配置卸载，不表示盘上文件已消失**。可轮询的事实只有 `jobId`。
- 不新增同义字段（不叫 `enqueued`）。

### 7.3 复杂度收敛：删掉为「不存在的多 worker」付的钱
取证链（写进 PR 描述）：`new DeletionJobService` 全仓**唯一装配点**是 `APIServer.setStorage`
（CLI `start.ts` 与桌面端走同一个 APIServer 进程）；进程内 drain loop 有 `draining` 布尔守卫 ⇒
一个进程一个 drainer；`claimNext` 是条件 UPDATE ⇒ 即使假设出现第二个进程，行级也不会双认领；
`rm` recursive+force+maxRetries 幂等 ⇒ 树级并发只是重复 IO，不会损坏。

因此删除：`lease_until` 列、30s 心跳、`renewLease`、`attempts/maxAttempts`、`reclaimExpired`
的时间语义；**开机只做一件事**：`running → pending`（单进程里 `running` 只可能来自已经死掉的进程）。
僵尸判定没有丢：僵尸只可能出现在进程死后，而进程死后必然重启，重启必扫 `running`。
`markDone/markFailed` 的 `AND status='running'` 守卫保留并改为**返回是否落盘**（`boolean`）。

**删列（`attempts` / `lease_until`）的升级路径结论：不需要迁移。** 两种库分别看：

- **没有这张表的库**（main、以及本机生产库 `~/.markus/data.db`，实测 12G）：`deletion_jobs` 表与
  `idx_deletion%` 索引均不存在 —— 新 `SCHEMA_SQL` 直接建表，无迁移可言。
- **已按 #534 分支跑过的旧 schema 库**（表里仍有 `attempts` / `lease_until`）：`CREATE TABLE IF NOT EXISTS`
  是空操作，旧列**惰性残留**；新 repo 的所有 SQL 从不引用这两列（`create` 的 INSERT 列清单已不含它们，
  两列可空/有默认值），新索引 `idx_deletion_jobs_status_updated` 由 `CREATE INDEX IF NOT EXISTS` 自动建出。
  本机复现读数（旧 DDL 建库 → 真实 `initStorage` 跑新 SCHEMA_SQL → 走新 repo）：列集合不变、索引两条、
  `create / claimNext / markDone(守卫) / reclaimOrphaned / pruneDone / list` 全链路正常，残留列对行为零影响。
- 因此**不进迁移数组**：为「永远不读的列」写 DROP COLUMN 迁移，收益为零、风险非零（老库大表 DDL 重写）。
  将来若要清掉这两列，单独一条迁移即可，与本次无关。

### 7.4 done 行裁剪（原 1b）
`pruneDone(cutoff, limit=500)`：只裁 `status='done'`、**`failed` 永不裁**、有界 `LIMIT 500`、
索引 `idx_deletion_jobs_status_updated(status, updated_at)`（SCHEMA_SQL 索引块，不动迁移数组）、
挂现有 60s tick、失败只 `log.warn` 不打死 tick。保留期 7 天（`DONE_RETENTION_MS`）。

### 7.5 同根因扫尾
`purgeOrphans()` 两处 `rmSync` 与 Builder「删除产物」`DELETE /api/builder/artifacts/:type/:name`
的 `rmSync` 改 `await rm(...)`（后者保持 200 契约不变）。

### 7.6 本轮读数（2026-12-10，本机 macOS/APFS）

- `tsc -b packages/storage packages/core packages/org-manager`：通过（0 error）。
- `node scripts/architecture-guard.mjs`：通过，契约不变量 **33/33**。
- 删除相关测试：**5 个文件 52 条全绿**（DB 15 / 服务 25 / HTTP 10 / 失败可观测 1 / artifact p95 探针 1）。
- 行数读数（`git diff --numstat 6595390f...HEAD -- packages/storage/src packages/org-manager/src`）：
  `deletion-job-service.ts +97/-94`（净 +3）、`sqlite-storage.ts +87/-76`（净 +11）、
  `api-server.ts +35/-12`（净 +23）、`routes/skills.ts +33/-10`（净 +23）；四个 src 文件合计
  **+252/-192（净 +60）**。**卡面「净减少 ≥100 行」目标未达成**，如实判定：删租约/心跳/attempts 的
  纯删除被同 commit 内新增的安全与契约代码（`reclaimOrphaned`、返回 boolean 的守卫终态写、`pruneDone`
  + 索引、org 收口、诚实 202 契约）以及注释抵消，所以是「复杂度下降、行数未降」。
- 第 4 项并发探针：`DELETE artifacts(6000 files)` 期间并发 20 × `GET /api/teams`
  **p95 = 3.4ms**（判据 < 200ms）。
- 每条的证伪方式：去 org 校验 ⇒ 跨组织读变 200/409；把 `deletedFs`/`status` 加回 ⇒ 字段不存在断言红；
  去 `AND status='running'` 守卫 ⇒ 回收后老持有者能改写终态；去 `LIMIT 500` ⇒ 1200 条一次删光；
  artifact DELETE 改回 `rmSync` ⇒ p95 探针红。

### 7.7 已知债务（**唯一清单**；本卡不做，写清触发条件）

> 本节是唯一事实源：PR 描述、deliverable 摘要、提交评审的 known issues **一律引用本节**，不各自计数。

1. **第二个 drainer 会需要租约**：`setStorage` 装配的 `DeletionJobService` 是单实例、无 org 分区；
   多 org 部署下仍共用一个 drainer。出现「同一 DB 挂第二个 drainer」的需求时，`lease_until` + 心跳 +
   `attempts` 必须**一并**加回（§7.3 的反向条件），否则第二个进程会把别人的 `running` 行当僵尸抢走。
   触发条件：新增第二个 APIServer 进程指向同一 `data.db`（当前 `--port` 可绕开端口互斥）。
2. **`~/.markus/skills` 路径硬拼**：skills 路由里仍是 `homedir()+'.markus'`，不尊重 `MARKUS_HOME`；
   `MARKUS_HOME` 安装下技能卸载会被 fail-closed 判越界、永久删不掉。修它要动「路径拼法唯一」那条纪律。
   触发条件：`MARKUS_HOME` 安装下出现技能卸载需求。
3. **降级路径的删除失败不可查**：未装配 job 服务时走 `purgeDirsInline`，失败只 `log.warn`、不写 job 行
   ⇒ 无 durable 记录可查（runner 路径已由 `deletion-failure-observable` 锁住 `job.error`，降级路径没有）。
   触发条件：出现「必须事后审计每一次删除失败」的要求；届时降级路径也要落一条可查记录。
4. **`architecture-guard.mjs` 与删除无关**：仓库级门禁（禁 `console.*` / 禁空 catch），随 #534 一起来、
   **可独立回滚**；不拆出去是因为改写已通过 PR 的 history 代价大于收益。触发条件：需要单独回滚门禁时。
5. **重试次数不再留痕**：`attempts` 列随本轮删除（§7.3），`requeue` 把 `failed` 打回 `pending` 之后，
   「这个 job 被重试过几次」在库里已无事实源，只能靠日志推断。若产品要展示「已重试 N 次」，或运维要按
   重试次数设阈值/退避，**必须新开一个专列**（如 `retry_count`），且**不要**顺手把 `lease_until` 一起加回来
   ——后者只有「同一 DB 挂第二个 drainer」时才有理由（见第 1 条）。
   触发条件：UI 需要展示重试次数，或出现按重试次数告警/退避的需求。
6. **`deleteTeam` 的 DB 事务 catch 之后仍在内存里改过状态**（原 §3.7 第 3 条，2026-12-10 迁入）：
   事务回滚后内存表已被改过，catch 处只显式注释「台账可能说谎」，靠下一次 reconcile 收敛；
   在收敛之前，内存态与 DB 台账不一致，且没有任何报警。
   触发条件：出现「删除失败后必须由人工核对台账」的要求，或 reconcile 缺失时出现内存态与 DB 不一致的线上报告。
   注：这条是**既有形状**（不属删除异步化引入），但 §7.7 是唯一清单，故在此登记，§3.7 原位保留指针。

