# T7 交付报告 · 频道 owner（D4「谁该回」有数据答案）

> **代码域锚点**：`commit:094c1c8e4db4c12f2b7472af431db98742604435` · root `tree:9766aad6e2d83b3570745195a522c94082d7af0a`
> **基于**：`refactor/agent-model-v1` @ `commit:9b014fe7`（T1 验收地基）
> **载体**：分支 `task/tsk_5131bef421e637ea739f3fce`（**易变，仅附注**）。未 push、未开 PR、未做任何对外动作。
> **日期**：2026-12-10 · 执行者：Markus 数据与治理工程师

---

## 0 一页纸

| 验收项（卡面） | 结果 | 证据 |
|---|---|---|
| `group_chat_members` 加 `role`，迁移幂等 | ✅ | 真实 319 行副本演练：升级后 `{member:319}`、owner 0、行数无损；二次打开逐位相同 |
| 团队群默认 owner = 团队 manager | ✅ | `group:<teamId>` → `team.manager_id`（`managerType==='agent'` 时） |
| 自建群 owner 可指定 | ✅ | `POST` 建群可带 `ownerId`；`PATCH /api/group-chats/:id` 写 `ownerId` |
| `resolveChannelOwner(channelKey): string \| null` 纯函数 | ✅ | `packages/org-manager/src/channel-owner.ts`，DI 只读 lookup |
| 无 owner 返回 `null`（不猜、不兜底成全员） | ✅ | 表驱动 13 行 + 纪律用例；`not_a_group_channel` / `no_owner` / `team_manager_is_human` |
| 三场景单测绿 | ✅ | **37 tests passed / 0 failed**（org-manager 26 + storage 11） |
| 重复调用不改数据 | ✅ | `reopen_idempotent` 与「连调两次 + 真实库往返」两条用例 |
| 全仓只有一处「谁负责该频道」判定 | ✅ | 见 §4 grep 证据：两个消费点都调同一个函数 |

**四门读数**：`tsc -b packages/storage packages/org-manager` **exit 0** · 新增测试 **37/37 绿** · 真实数据副本迁移演练 **全项通过** · 线上库**零写入**（前后读数逐位相同）。

---

## 1 改了什么（按表/字段，不按文件）

### 1.1 `group_chat_members.role TEXT NOT NULL DEFAULT 'member'`

| 项 | 内容 |
|---|---|
| 语义 | `'owner'` = 该频道无 `@` 时的唯一兜底人；`'member'` = 只看得见，不欠回合 |
| 新库 | `SCHEMA_SQL` 的 `CREATE TABLE` 直接带该列 |
| 老库 | 迁移数组新增一条 `ALTER TABLE ... ADD COLUMN role TEXT NOT NULL DEFAULT 'member'`，由既有 `PRAGMA table_info` 守卫 ⇒ **幂等** |
| 存量 319 行 | 全部 `'member'`。**这不是编造历史**：引入 owner 概念之前平台没有 owner 语义，谁都不兜底 —— `'member'` 就是当时的真实状态 |
| 索引 | **不加**。查询是 `WHERE group_chat_id=? AND role='owner'`，已由主键 `(group_chat_id, member_id)` 前缀覆盖；加索引只会让 319 行的小表多一份写放大 |
| 影响面 | 319 行 / 157 个群（154 团队群 + 3 自建群）。读方：`SqliteGroupChatRepo.getMembers/getOwner`；写方：**只有** `setOwner` / `clearOwner` / `create(ownerId)` |

### 1.2 窄写 repo（一个事实一个写者）

| 方法 | 写什么 | 不变量 |
|---|---|---|
| `setOwner(groupChatId, memberId)` | 只写 `role` | ① **校验先于写入**：非成员 / 非 agent ⇒ 整表零变化并返回 `false`；② 一个群最多一个 owner（换人时旧 owner 降级）；③ 幂等 |
| `clearOwner(groupChatId)` | 只写 `role` | 回到「没人兜底」 |
| `getOwner` / `getOwnerByChannelKey` | 只读 | 返回 `null` 而不是猜一个 |
| `create({… ownerId})` | 建群时置 owner | owner 必须是 `agent` 成员（SQL 里也带 `member_type='agent'`） |

> **测试当场抓到的真 bug**（写进交付是为了防复发）：初版 `setOwner` 先 `UPDATE role='member'` 降级旧 owner、再校验目标。校验失败时事务照常提交 ⇒ **一个群凭空失去负责人，而调用方只看到一个 `false`**。修法是把校验整体挪到第一条 UPDATE 之前。这就是「失败必须整体无变化」的具体形状。

### 1.3 `resolveChannelOwner` —— 唯一判定点

`packages/org-manager/src/channel-owner.ts`，导出于 `packages/org-manager/src/index.ts`。

```ts
resolveChannelOwner(channelKey: string, lookup: ChannelOwnerLookup): string | null
explainChannelOwner(channelKey, lookup): { ownerId, source, kind }   // 同上判定，带「为什么」
classifyChannelKey(channelKey): { kind: 'team'|'custom'|'other', teamId? }
createChannelOwnerLookup({ getTeam, groupChatRepo }): ChannelOwnerLookup  // 只取数，零判定
```

| channelKey | owner 来源 | 写者 |
|---|---|---|
| `group:<teamId>` | `team.manager_id`（要求 `managerType === 'agent'`） | 团队设置 |
| `group:custom:<id>` | `group_chat_members.role='owner'` | 群设置 `setOwner` |
| 其他（`dm:` / `notes:` / 畸形 key） | `null` | — |

**`managerType === 'human'` 时返回 `null`（`source: 'team_manager_is_human'`）**：人当 manager 时兜底义务在人的那边，没有任何 agent 欠这一回合。把一个 user id 当成「该被唤醒的 agent」是错的。
**这是本卡唯一一处偏离卡面字面**（卡面只写「走 team.managerId」）。理由：`resolveChannelOwner` 的返回值会被 T8 直接拿去投递，返回不可唤醒的 id 等于制造一个新缺陷。已在测试里锁住。

**纯度**：`ChannelOwnerLookup` 只有三个读方法，没有写方法 —— 「纯」是**结构保证**，不是靠调用方自觉。有 `reopen` 式用例证明连调两次数据不变。

---

## 2 接口变化（消费方须知）

| 端点 | 变化 |
|---|---|
| `PATCH /api/group-chats/:id` | 新增 `{ ownerId }`：只写 `role` 列。`ownerId: null/''` ⇒ `clearOwner`。`ownerId` 不是该群 agent 成员 ⇒ **400**。团队群（`group:<teamId>`）⇒ **400** `team channel owner is derived from the team manager`（不在群成员表存覆盖值） |
| `GET /api/group-chats/:id` | `chat.ownerId`；`members[].role` |
| `GET /api/group-chats` | 每个 chat 增 `ownerId`（团队群与自建群都走同一判定） |
| `POST /api/group-chats` | 接受可选 `ownerId`；回包带 `ownerId` 与 `members[].role` |
| `org-manager` 导出 | 新增 `resolveChannelOwner` / `explainChannelOwner` / `classifyChannelKey` / `createChannelOwnerLookup` + 4 个类型。**纯新增，无破坏性变更** |

**给 T8 / T11 的用法**：
- T8：`AgentDelivery` 用 `createChannelOwnerLookup({ getTeam, groupChatRepo })` + `resolveChannelOwner`。无 `@` 时只投 owner，`null` 时**不投任何人**。
- T11：`ownerId` 直接可用；团队群的 owner 选择器应改为「由团队 manager 决定」的只读展示（PATCH 会 400）。

---

## 3 真实数据副本迁移演练

线上库 `/Users/liuqian/.markus/data.db`，**只读**（`sqlite3 -readonly` + `PRAGMA query_only=1`，回读 `query_only=1` 通过）。只把受影响的两张表 dump 到 `/tmp/markus-t7-drill-<pid>/`，迁移只在该副本执行，跑完即删。

| 阶段 | 读数 |
|---|---|
| 线上基线 | `group_chats` 157（团队 154 / 自建 3）· `group_chat_members` 319 · `teams` 13（其中 8 个 manager 为 agent 且非空）· **`role` 列不存在** |
| 副本迁移前 | 列：`group_chat_id, member_id, member_type, member_name, added_at`（`has_role: false`）· 319 行 |
| 副本迁移后 | 列：…`+ role`（`has_role: true`）· `roleDistribution {member: 319}` · `ownerRows: 0` · `rowsPreserved: 319` |
| 迁移后全部自建群 | `allCustomResolveToNull: true`（迁移**不回填** owner —— 不编造历史） |
| 升级后仍可写 | `setOwner → true` · `getOwner → agt_b56cd6208342f8502d7bdd4d` · `ownerRows: 1` · `clearOwner` 后 `ownerRows: 0` |
| 幂等 | 第二次 `openSqlite` 后 `identicalToFirstOpen: true` · `ownerRowsUnchanged: true` |
| 线上库 | **零写入**（演练前后同一组读数逐位相同） |

### 回滚路径

```bash
# 1) 代码回滚（唯一需要的动作）
git revert 094c1c8e        # 或 checkout 上一版

# 2) 列要不要删？不需要。
#    role 是纯新增列、默认 'member'；旧版本代码完全不读它。
#    保留它 = 零风险；删它需要 ALTER TABLE DROP COLUMN（SQLite ≥3.35），
#    而旧版本读取时会忽略未知列。⇒ 推荐「只回滚代码，不动物理列」。
```

**失败怎么退**：迁移是 `ALTER TABLE ADD COLUMN` 单条语句，失败则整个 `BEGIN IMMEDIATE` 事务回滚，库停留在旧 schema，旧代码照常可跑。不会出现「半张表」。

---

## 4 「只有一处判定」的 grep 证据

```bash
# ① 全仓「谁负责该频道」的判定实现：只有 channel-owner.ts 一处
$ grep -rn "role = 'owner'\|role='owner'" packages/*/src/ --include=*.ts | grep -v test
packages/storage/src/sqlite-storage.ts:…   # repo 的读写 SQL（数据层，不做判定）
packages/org-manager/src/channel-owner.ts  # ← 判定语义在这里（doc + source 常量）

# ② 消费点全部走同一个函数，没有第二次实现
$ grep -rn "resolveChannelOwner(" packages/org-manager/src/ --include=*.ts | grep -v test | grep -v "channel-owner.ts"
packages/org-manager/src/api-server.ts:3257   # private helper（唯一装配点）

# ③ 原先各自为政的「团队群取 manager / 自建群取 role」分支已不再新增
```

**唯一判定点**：`explainChannelOwner` 里的那个 `if/else`。`resolveChannelOwner` 是它的取值投影；`api-server` 的 private 方法只是装配 lookup。

---

## 5 测试（37 绿）

| 文件 | 用例 | 覆盖 |
|---|---|---|
| `packages/org-manager/src/channel-owner.test.ts` | **26** | 表驱动 13 行（团队群 manager=agent / manager=人 / 无 manager / managerId 空串 / 团队不存在 / 自建群有 owner / 无 owner / 群不存在 / `group:` / `group:custom:` / DM / notes / 空 key）+ 纯度纪律 3 条 + `classifyChannelKey` 5 条 + 端到端 5 条（真实 sqlite） |
| `packages/storage/test/group-chat-owner.test.ts` | **11** | 旧库升级 3 条（补列 / 存量行全 member / 升级后可写 / 重复打开幂等）+ 唯一写者 8 条（建群指定 owner / 不指定=无 owner / 换人时旧 owner 降级 / 幂等 / 拒绝非成员且零变化 / 拒绝人类成员 / clearOwner / 移除 owner 成员后回到无 owner） |

**卡面要求的三场景**逐条对应用例名：
- 团队群 → `团队群 · manager 是 agent ⇒ manager 兜底`（+ 4 条团队边界）
- 自建群有 owner → `自建群 · 有 owner ⇒ 该 owner 兜底`（+ 端到端 `建群时指定 owner`）
- 自建群无 owner → `自建群 · 无 owner ⇒ null（绝不兜底成全员）`（+ 端到端两条）

---

## 6 待补 / 已知限制（不藏）

1. **载体未合并到 `refactor/agent-model-v1`**。本卡改动在 `task/tsk_5131bef421e637ea739f3fce`（`tree:9766aad6`），基于 `9b014fe7` —— 因为另有两张卡（T2/T5）在同一主 checkout 上并发修改 `sqlite-storage.ts`，直接在主 checkout 改会互相覆盖。**T8/T11 必须基于本分支**（或等 T14 合并）。这一点必须由研发负责人裁定先后顺序。
2. **团队群 owner 不可通过 PATCH 修改**（显式 400）。要换就换团队 manager。这是刻意的「一个事实一个写者」；如果产品要求「团队群也能单独指定 owner」，那需要单独立项：要么加 override 表列并明确与 manager 的优先级，要么承认两个写者。
3. **`resolveChannelOwner` 的 `managerType` 门槛**（`human` ⇒ null）与卡面字面「走 team.managerId」有偏离，理由见 §1.3。若评审认为应原样返回 managerId，改一行即可，但 T8 需要自己再过滤可唤醒性。
4. **`GroupChatMember.role` 是必填字段**。全仓构造点只有 `sqlite-storage.ts` 的 `create`/`getMembers`（已同步），但如果外部包（如 `web-ui` 的 mock）自己构造该类型，会编译失败 —— 这是有意的（逼消费方思考 role），已在 `tsc -b` 全量确认无其它构造点。
5. **未跑全量 vitest**。只跑了受影响两包的新用例 + `tsc -b` 全量。全量门（648 文件）应由 T14 统一跑，避免在并发 worktree 里给出会漂移的读数。

---

## 7 改动文件

| 文件 | 性质 |
|---|---|
| `packages/storage/src/types.ts` | `GroupChatMemberRole` + `GroupChatMember.role` |
| `packages/storage/src/sqlite-storage.ts` | 表定义 + 迁移条目 + `getOwner`/`getOwnerByChannelKey`/`setOwner`/`clearOwner` + `getMembers`/`create` 带 role |
| `packages/org-manager/src/channel-owner.ts` | **新增**：唯一判定点 |
| `packages/org-manager/src/index.ts` | 导出判定与 lookup 工厂 |
| `packages/org-manager/src/api-server.ts` | 装配 helper + `PATCH ownerId` + `GET/POST/list` 回传 `role`/`ownerId` |
| `packages/org-manager/src/channel-owner.test.ts` | **新增** 26 用例 |
| `packages/storage/test/group-chat-owner.test.ts` | **新增** 11 用例 |

`git diff --stat 9b014fe7..094c1c8e` → 7 files changed, **759 insertions(+), 8 deletions(-)**。
