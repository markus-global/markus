# 删除异步化：把团队 / 成员 / 技能的文件清理移出事件循环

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

### 3.3 状态机

```
pending ──(runner 认领)──> running ──(全部目标删净)──> done
                                   └─(有目标失败)────> failed(partial, error 记录)
failed / running / pending ──(进程重启，启动时 recover)──> 重新 running ──> done|failed
```

- **幂等**：`fs.rm({force:true})` 对已不存在的目录是 no-op；`removeAgent` 对不在内存的 agent 是 no-op；
  因此续跑 = 整条 job 从头再跑一遍，不需要「进度断点」这种第二份真相。
- **重启续跑**：`pending` / `running` 都视为未完成，启动时全部重新入队 —— 中途崩溃不会留孤儿目录。

### 3.4 删除期间的一致性

- 团队在请求路径就**从内存表移除** ⇒ 该团队其它操作（GET/PATCH/members…）自然 404。
- 成员 agent 的 DB 行在同一事务里删除 ⇒ `GET /api/agents/:id` 404；运行时对象由 runner 收尾（stop + 资源回收）。
- 回读自校：job `done` 后，manifest 里每条路径都不存在，DB 行已删。

### 3.5 契约面（新增，不改既有字段）

- `DELETE /api/teams/:id?deleteMembers=&purgeFiles=` → **202** `{ deleted:true, jobId, status:'pending', purgedFiles }`
- `DELETE /api/agents/:id?purgeFiles=true` → **202** `{ deleted:true, jobId, status:'pending' }`
  （不带 `purgeFiles` 时仍 200：没有文件活，本来就不阻塞）
- `GET /api/deletion-jobs/:jobId` → `{ job: { id, kind, status, teamId, error, attempts, createdAt, startedAt, finishedAt } }`
- `GET /api/deletion-jobs?status=pending,running&limit=50` → `{ jobs: [...] }`（UI 恢复未完成列表用）

### 3.6 表结构（纯新增）

`deletion_jobs`：`id` / `kind` / `status` / `team_id` / `agent_ids`(JSON) / `human_user_ids`(JSON) /
`paths`(JSON, 绝对路径) / `error` / `attempts` / `created_at` / `started_at` / `finished_at`，
索引 `idx_deletion_jobs_status(status, created_at)`。既有表 / 列 / 迁移数组一律不动。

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

