# T8 人类意图入口：点名制投递 + 删群扇出自动回写

> 锚点：`commit:bEEA2AE9`（下方读数以此为准）· 代码域 `packages@b76a8986`（`packages/org-manager` 子树）。
> 载体分支 `task/tsk_3a7d172ccd6a5fd710588e96`（base `072ca391`，含 T7 的 `resolveChannelOwner`）——**易变，仅附注**。
> 未 push、未开 PR、未做任何对外动作。

## 一、结论

一条**人类群消息**现在最多唤醒**一个** agent：

| 人类做了什么 | 进谁的 mailbox | 其余成员 |
|---|---|---|
| 没有 `@`，频道有 owner | **只有 owner（1 个）** | 只落 `channel_messages` + 未读 |
| 有（解析成功的）`@` | **只有被点名的人**（owner 不额外收一份） | 同上 |
| 没有 `@`、也没有 owner | **谁也不投**（`undelivered`） | 同上 |

并且**平台不再替 agent 写回复**：群分支不再传 `collectReply`、不再有逐目标 `postReply` 回写。
「回不回、回什么」变成 agent 自己调用 `postReply` 的决定。

## 二、改了什么（6 文件，+634 −49）

| 文件 | 改动 |
|---|---|
| `packages/org-manager/src/group-delivery.ts`（新，103 行） | `planGroupDelivery()`：**唯一**决定「这条人类群消息投给谁」的纯函数 |
| `packages/org-manager/src/api-server.ts` | 群分支改接 `planGroupDelivery`；删 `collectReply: true` 与逐目标 `postReply` 回写（原 5198–5220） |
| `packages/org-manager/src/agent-delivery.ts` | 新增 `ownerTargetIds`：owner 收件人拿到 `[CHANNEL OWNER]` 标记 + `extra.channelOwner`，与 `[MENTIONED]` 分开 |
| `packages/org-manager/test/group-delivery.test.ts`（新，131 行 / 14 条） | 纯函数行为：1 个 / = @ 集合 / 空（不兜底）/ 纯函数纪律 |
| `packages/org-manager/test/group-delivery-to-mailbox.test.ts`（新，159 行 / 8 条） | plan → deliver 端到端：入队项数、两个标记位互斥、无 `replies` |
| `scripts/e2e-agent-model.mjs` | L2：s1/s2 断言收紧、新增 s1b（无 owner）与 s6（人类单聊）、`createGroup` 支持 `ownerId`、**改打频道入口** |

### 三个关键设计判断

1. **「谁该回」只有一处判定，且不在投递实现里。**
   `planGroupDelivery` 的输入刻意**不含成员表** —— 于是「兜底成全员」在类型上无法表达。
   成员表只用于把 `@名字` 解析成 id，绝不再被当成投递名单。
2. **`[MENTIONED]` 与 `[CHANNEL OWNER]` 必须是两个标记位。**
   复用会让 owner 读到「X @mentioned you」——而**没人点名**才是事实。模型行为由这句话决定，
   让它按错误前提行动属于「平台替 Agent 决定内容」。
3. **解析不出来的 `@` 不算点名。**
   人类手打 `@张三` 而张三不在本群 ⇒ 回落到 owner，而不是静默丢弃。多一个人看一眼，
   优于没人看见。

## 三、L1 读数（全部当场跑，代码域 `packages@b76a8986`）

| 命令 | 读数 |
|---|---|
| `npx tsc -b packages/org-manager` | **exit 0** |
| `npx tsc -b`（全仓 references） | **exit 0** |
| `vitest run` 三文件 | **3 files / 44 tests / 44 passed**（14 + 8 + 22） |
| `node scripts/architecture-guard.mjs` | 34 处命中全在白名单；**契约不变量 27/27** |
| `node scripts/security-guard.mjs` | ok |
| `npx eslint`（5 个改动文件） | **0 error**（130 warning 全部来自 `api-server.ts` 既有行） |

卡面 L1 三条判据对应：无 `@` ⇒ `targetAgentIds` 长度 1（`group-delivery.test.ts`「无 @ 且有 owner ⇒ 长度 1」+ 端到端「mailbox 只有 1 项」）；有 `@` ⇒ = mention 集（去重、owner 不叠加）；group 分支不再出现 `collectReply`（端到端断言 `outcome.replies === undefined` 且无 `responsePromise`）。

## 四、L2 读数（scratch 实例 + stub provider，读 scratch DB；未碰线上 8056）

harness：`MARKUS_HOME=/tmp/markus-e2e-<sha>-<pid>/.markus HOME=… node scripts/e2e-agent-model.mjs --scenarios s1,s2,s1b,s6`

| 场景 | 断言 | 读数 |
|---|---|---|
| **s1 无 `@`** | 6/6 绿 | `recipients=1`（=owner 秘书）、`mailboxRecipients=[agt_0ea4…]`、`agentChannelWrites=0` |
| **s2 有 `@`** | 6/6 绿 | `recipients=1`（=`@` 的 E2E Worker，**不是** owner）、`agentChannelWrites=0` |
| **s1b 无 `@` 无 owner** | 3/3 绿 | `mailboxDelta=0`、`channelMessages=1`（消息留在频道里，不唤醒任何人） |
| **s6 人类单聊** | 6/6 行为绿 | Web 主聊天：`mailbox +1`、会话里 `assistant` 行 1；`dm:` 频道：`mailboxItems=0`、人类行 1（**dm: 不路由给 agent**，与改动前一致） |

**一处红，非本卡引入**：隔离断言 `live-home-no-unexpected-writes` 红（差集里是 4 个 agent 的
`metrics.json` / `concurrent-handoffs.jsonl` / `knowledge.md`）——那些是**其他分身正在跑的真实会话**
在写自己的家目录，不是本卡写的。同一次运行里 `live-home-zero-new-paths` **绿**（零新增路径）。

### L2 过程中被读数推翻了两次的错误假设（写下来防复发）

1. **`POST /api/message` 不是群入口。** 它走 `orgService.routeMessage` → 单 agent。
   第一次跑出「s1 只有 1 个收件人」是**假绿**：那是单 agent 路由的结果，不是点名制投递。
   真正的群/单聊入口是 `POST /api/channels/:channelKey/messages`。harness 已改打这个口。
2. **建群时新建的第二个 agent 必须 `start`。** 它不在 live `AgentManager` 里时，`buildAgentNameMap`
   解析不出名字 ⇒ s2 的 `@` 静默回落到 owner（第一次 s2 红的真因）。harness 现在建完即 start。

## 五、未做 / 债务（不在本卡范围）

1. **agent 自发消息的群扇出未动**：`api-server.ts` 里 agent 侧群消息（原 `collectReply` 的另外两处，
   约 1609 / 1632）仍会扇出。那是 A2A 路径，T12（删 A2A）整段删除；本卡只收人类入口。
2. **`group:<teamId>` 且 manager 为 human** ⇒ owner 返回 `null`（T7 的裁定）⇒ 该团队群无 `@` 时
   不会唤醒任何 agent。这是对的语义（人来回），但**产品上表现为「没人回」**，需要 UI 提示；
   属 T11 界面侧，不是投递缺陷。
3. **harness 是我改的**（T1 产物）：新增 s1b/s6、s2 补 `mentions`、`createGroup` 支持 `ownerId`、
   改打频道入口。若 T1 的 owner 认为该脚本不应由本卡改动，可整段 revert 而不影响 src 的正确性。

## 六、回滚

单 commit 可整体 revert；`packages/org-manager` 子树 `b76a8986` 回到 `bbd08d9e` 即为 T7 之后、
T8 之前的状态。行为回滚点：群分支改回「投 `memberAgentIds` 全员 + `collectReply: true`」。
