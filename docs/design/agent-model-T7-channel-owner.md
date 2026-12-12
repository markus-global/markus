# T7 · 频道 owner：`group_chat_members.role` + `resolveChannelOwner`

> **锚点（代码域）**：`commit:094c1c8e4db4c12f2b7472af431db98742604435` · root `tree:9766aad6e2d83b3570745195a522c94082d7af0a`
> 分支 `task/tsk_5131bef421e637ea739f3fce`（易变，仅附注）；base = `refactor/agent-model-v1@9b014fe7`
> 执行者：Markus 数据与治理工程师 · 2026-12-10

## 0 结论先行

**「谁该回这个频道」现在有数据上的答案，且全仓只有一处判定。**

- 自建群 `group:custom:<id>` → `group_chat_members.role='owner'` 的**那一个**成员；
- 团队群 `group:<teamId>` → `team.manager_id`（派生，**不落**群成员表）；
- 没有 owner → `null`。**绝不兜底成全员**（那正是 D4 要删掉的病）。

本卡只做「有答案」，**不改投递逻辑**（投递在 T8）。

## 1 影响面（先给面，再给方案）

| 面 | 事实 |
|---|---|
| 读这张表的代码 | 只新增读列（`getMembers` 多返回 `role`），旧读方不受影响 |
| 写 `role` 的路径 | **1 条**：`SqliteGroupChatRepo.setOwner` / `clearOwner`（+ 建群时 `create({ownerId})` 内部同一条 UPDATE） |
| 真实数据 | `group_chats` **157**（团队 154 / 自建 3）· `group_chat_members` **319**（agent 318 / human 1） |
| 破坏性变更 | **无**。只加列、只加可空语义；老行一律 `member` |
| 对外契约 | `org-manager/src/index.ts` 新增 6 个导出（`resolveChannelOwner` 等），纯增量 |

## 2 设计：两个来源，一个判定点

```
channelKey ──► classifyChannelKey
                 ├─ group:custom:<id> ─► group_chat_members.role='owner'   （写者：群设置 setOwner）
                 ├─ group:<teamId>    ─► teams.manager_id                 （写者：团队设置）
                 └─ 其他(dm:/notes:)  ─► 不产生 owner 义务

                 → ownerId : string | null
```

为什么团队群的 owner **不**落 `group_chat_members`：一个事实一个写者。若两处都能写，迟早出现
「团队设置说 A、群成员表说 B」，而没有任何一方是权威。所以 `PATCH /api/group-chats/:id` 对
`group:<teamId>` 的 `ownerId` 请求**显式 400**，并告知去改团队 manager。

manager 是**人**时返回 `null`：人来回，agent 侧没有人欠这一回合（`source='team_manager_is_human'`，
测试锁住）。

## 3 迁移三件事（ROLE 硬要求）

**① 向前怎么走** —— 幂等补列，走既有迁移数组（`PRAGMA table_info` 守卫，列已存在则整段跳过）：

```ts
{ table: 'group_chat_members', column: 'role',
  sql: "ALTER TABLE group_chat_members ADD COLUMN role TEXT NOT NULL DEFAULT 'member'" }
```

`CREATE TABLE`（新库）与 `ALTER TABLE`（老库）的列定义**逐字一致**，因此 fresh 与 upgraded 的
逻辑 schema 没有分叉 —— 故意不加 `CHECK(role IN (...))`，因为 SQLite 的 `ADD COLUMN` 加不了
CHECK，加了反而制造分叉；取值约束靠 repo 的唯一写方法保证。

**② 已有数据怎么换算** —— **不回填**。引入 owner 概念之前平台没有「谁兜底」这个概念，
存量行写 `member`（= 看得见、不欠回合）是当时的真实语义，回填成 owner 等于编造历史。

**③ 失败怎么退** —— 回退 = `ALTER TABLE ... DROP COLUMN role`（SQLite ≥3.35 支持）。
`role` 是**新增的末列**、无索引依赖、无读方在回退后仍需要它 ⇒ 一条语句可回退。
回退前必须先 `setOwner`/`clearOwner` 停止写入（另一条路径：把代码回退到 `b0b07e45`，
`main`/`refactor` 上没有任何地方读这一列）。

## 4 真实数据副本演练（夹具不算，这是真数据）

方法：线上库 `sqlite3 -readonly` + `file:...?mode=ro` 导出**两张受影响表**到 `/tmp` 副本
（用旧 schema DDL + 真实 `INSERT`），再用真正的入口 `openSqlite` 打开副本跑迁移。

| 读数 | 值 |
|---|---|
| 只读闸：写探针 | **refused**（`?mode=ro` 拒绝写） |
| 线上迁移前已有 `role` 列 | **false** |
| 副本迁移前列 | `group_chat_id, member_id, member_type, member_name, added_at` |
| 副本迁移后列 | 上述 + **`role`** |
| 副本行数（前 → 后） | **319 → 319**（无损） |
| 迁移后角色分布 | `{ member: 319 }`，`owner_rows=0`，`null_or_empty=0` |
| 有 owner 的群 | **0**（不回填，符合设计） |
| 3 个自建群 `getOwnerByChannelKey` | 全部 `null` |
| 升级后仍可写 | `setOwner` → `ok:true`，`readBack='agt_b56…'`，`owner_rows 0→1` |
| 升级后仍可清 | `clearOwner` → `owner_rows 1→0` |
| 二次打开（幂等） | 成员三元组 **逐位相同** `reopen_idempotent: true` |
| 线上库演练后未变 | `online_after_unchanged: true` |
| 副本目录 | 演练后删除 |

## 5 唯一写者 / 单一判定点（可 grep 复核）

```bash
# role 列只有一个写入口
grep -rn "SET role = " packages/*/src   # → 全部在 SqliteGroupChatRepo（setOwner/clearOwner/create）
# 「谁负责该频道」只有一个判定
grep -rn "resolveChannelOwner\|manager_id.*owner\|role = 'owner'" packages/*/src
# → 判定只在 packages/org-manager/src/channel-owner.ts；api-server 只做装配（createChannelOwnerLookup）
```

接口侧、投递侧（T8）、界面侧（T11）都必须走 `resolveChannelOwner` / `createChannelOwnerLookup`。

## 6 接口变更（给下游的契约）

| 接口 | 变更 |
|---|---|
| `PATCH /api/group-chats/:id` | 新增 `{ ownerId: string \| null }`：`string`=设为 owner（必须是该群 agent 成员，否则 400）；`null`/`""`=清空。响应回 `{ ok, channelKey, ownerId }`。团队频道 → **400** + 指引改 team manager |
| `GET /api/group-chats/:id` | 成员项加 `role`；响应加 `ownerId` |
| `GET /api/group-chats` | 每个 chat 加 `ownerId`（团队群 = manager 派生，自建群 = role 列） |
| `POST /api/group-chats` | 接受可选 `ownerId`（必须是成员里的 agent） |
| `org-manager` 导出 | `resolveChannelOwner` / `explainChannelOwner` / `classifyChannelKey` / `createChannelOwnerLookup` + 3 个类型 |

## 7 测试读数

```
npx tsc -b packages/storage packages/org-manager   → exit 0
npx vitest run --project node \
  packages/org-manager/src/channel-owner.test.ts \
  packages/storage/test/group-chat-owner.test.ts   → 2 files / 37 tests / 37 passed
```

**三场景（卡面验收）全部表驱动覆盖**：
团队群（manager=agent / manager=human / 无 manager / 空 managerId / 团队不存在）·
自建群有 owner · 自建群无 owner（含群不存在、只有前缀没 id）· 非群频道（dm/notes/空串）。

**测试当场抓到的两个真 bug（已修）**：
1. `setOwner` 曾「先降级旧 owner、后校验目标」⇒ 非成员请求返回 false 但群已经失去负责人。
   改成**校验先于写入**，并把这个场景写成断言。
2. 缺 `clearOwner`（「清空 owner」没有出口）⇒ 补上，并测「清空后再设置仍有效」。

## 8 已知限制 / 交给后续卡

1. **本卡不改投递**。`resolveChannelOwner` 目前被 api-server 的列表/详情/群设置调用；
   T8 才把它接进 `AgentDelivery.deliver` 的 group 分支（无 `@` 只投 owner 那一个）。
   在 T8 完成前，无 `@` 群消息的扇出行为**没有变化** —— 这是刻意的卡边界。
2. **团队群的 owner 不能在本表改**（设计如此）。若产品以后要「覆盖团队 manager」，那是一个
   新的产品决定，需要显式的 override 列 + 单独立项，不能在群成员表里偷存。
3. **人类 owner 不可表示**。`role='owner'` 只允许 agent（只有 agent 才欠回合）；human 成员
   永远是 `member`。这个约束在 repo 层强制，API 层返回 400。
4. 界面（T11）尚未消费 `ownerId`；字段已经在列表/详情里，接上去即可。

## 9 自检清单

- [x] 这个字段现在有几个写者？→ **1**（`SqliteGroupChatRepo.setOwner/clearOwner/create`）
- [x] 迁移三件事（前进 / 回退 / 数据换算）都写清了
- [x] 迁移在**真实数据副本**（319 行真数据 + 旧 schema）上跑过了，回退是一条 `DROP COLUMN`
- [x] 破坏性变更？→ 无（只加列、只加可空语义）
- [x] 共享契约变更单开了依赖卡（T8/T11 `blocked_by` 本卡），导出为纯增量
- [x] 待补 / 待收 / 契约已立未实现？→ 投递侧接线属 T8（卡边界，非欠账）
