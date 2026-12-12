# T11 · 界面：群 owner 选择器 + 频道话题折叠 + 审批中心现状

> **锚点（代码域）**：`commit:d8608bed`（本卡）。base = T7 载体 `task/tsk_5131b…@072ca391`（T7 代码 `commit:094c1c8e`）—— 本卡叠在 T7 之上，故 `ownerId`/`role` 契约真实存在。
> 执行者：Markus 界面与客户端工程师 · 2026-12-10
> 只动 `packages/web-ui`；未 push、未开 PR、未做任何对外动作。

## 0 结论先行

**卡面三项：两项做完了并有读数，第三项被上游卡阻塞（不是没做，是做不了）。**

| 项 | 状态 | 一句话 |
|---|---|---|
| 1 群 owner 选择器 | ✅ 完成 | 选择器写 `role`（经后端 PATCH），无 owner 显式「本群无负责人」，不兜底成全员 |
| 2 话题折叠 | ✅ 完成 | 纯函数按 `replyToId` 分组根+N回复，默认折叠/可展开/不丢消息；无回复时零行为变化 |
| 3 审批中心接线 | ⛔ 阻塞（deferred） | `approval:requested` 后端 producer 在 `packages/` 下**不存在**，其归属卡仍 PENDING；R1 禁止凭空编 payload |

## 1 契约补齐（前提）

`GroupChatInfo` 原来没有 `ownerId`、成员没有 `role`、`groupChats.update` 只接受 `{ name }`。本卡补齐为 T7 后端真实形状：

- `GroupChatInfo.ownerId?: string | null`（T7 `resolveChannelOwner` 的答案；缺失/`null` 同义=无人欠回合）
- 成员 `role?: 'owner' | 'member'`
- `groupChats.update(id, { name?, ownerId? })`：`string`=设/`null`=清（走 T7 的窄写 role 列）

**契约测试** `groupChatContract.test.ts` 钉死载荷形状：设置 → `{ ownerId: 'agt_x' }`；清空 → `{ ownerId: null }`（显式 null，不是省略字段——省略=后端不改，用户以为改了其实没改）。

## 2 群 owner 选择器

`GroupMemberPanel` 新增负责人区：
- 下拉候选**只有 agent**（human 不欠 agent 回合，与 T7 `role='owner'` 只允许 agent 一致）。
- 无 owner → `data-testid="group-owner-empty"` 显式提示「本群无负责人…不会默认派给任何单个智能体」，**不静默兜底成全员**。
- 已设 owner → 对应成员带「负责人」徽标。
- 写通道唯一：`onSetOwner → api.groupChats.update(gc.id,{ownerId}) → 成功后按后端新值刷新本地投影`。刷新（重新拉 list）由后端 `ownerId` 决定，前端不本地推断分组。

**组件测试** `teamPanels.owner.test.tsx`（5 条）：无 owner 提示、human 不进候选、选 agent→`onSetOwner(agentId)`、选「无负责人」→`onSetOwner(null)`、已设时徽标唯一。

## 3 话题折叠

`channel_messages` 没有独立「话题」表——回复关系存在 `reply_to_id`。`lib/channelThreads.ts` 纯函数：

- `indexChannelThreads`：沿 `replyToId` 上溯到「根在本页」的消息；回复的回复归到顶层根；**根不在本页的孤儿回复不进索引（保持可见）**；环安全。
- `foldChannelThreads`：折叠（默认）→ 根保留、其回复移出，根上带 `{ replyCount, collapsed }`；展开 → 回复按原始顺序回到列表。**不丢消息**：被隐藏的只可能是「根在本页且未展开」的回复，且根上有计数，展开即恢复。

接进 Team 频道渲染的 choke point：`visibleMessages` 改为 `channelFold.rows`，`channelThreadMeta` 供根气泡渲染「展开/收起回复 · N 条回复」开关（`data-testid="thread-toggle-<id>"`）。只作用于 `chatMode==='channel'`；**无回复时 fold 与输入逐条相等 ⇒ 典型数据零行为变化**（不影响 direct chat、不影响流式/虚拟化）。

**纯函数测试** `channelThreads.test.ts`（11 条）：索引空态、顺序、孤儿、回复的回复、自回复、环、折叠/展开、「隐藏数===计数和」不丢消息断言、无回复恒等。

## 4 审批中心（item 3）——为何 deferred

卡面写「按 tsk_e35b2397 产出的真实 payload 接线（那张卡负责 `approval:requested` 事件）」。现场核实：

```
$ grep -rn "approval:requested" packages --include=*.ts --include=*.tsx | grep -v dist
packages/web-ui/src/hooks/usePeriodicRefresh.ts:8:  …服务端**从未发出过**…
packages/web-ui/src/pages/Team.tsx:4817:  const unsubA = wsClient.on('approval:requested', scheduleRefresh);
packages/web-ui/src/pages/Team.tsx:4818:  // ↑ 服务端**从未发出过** `approval:requested`…
packages/web-ui/src/pages/Team.tsx:4847:  // 上面订阅的 `approval:requested` 服务端**从未发出**（只有终态 `approval:resolved`）
packages/desktop/src/notifications.ts:96:  // NOTE: `case 'approval:requested'` was removed … no WS
```

即：`packages/` 下**只有 consumer，没有 producer**。其归属链 `tsk_e35b2397`（前端接线）→ `tsk_417600d6`（后端广播）**两者均 PENDING**。

**结论**：现在接线=按猜测的 payload 写，违反 R1；现在把 2.5s 回读降级=在生产端缺席时让横幅永不出现=回归。因此本卡**不改审批代码**，把 item 3 原样留给 `tsk_e35b2397`（它才是这件事的正式归属卡，且被后端 `tsk_417600d6` 阻塞）。本卡不重复实现该事件。

## 5 门禁读数（全部当场跑）

```
tsc --noEmit -p packages/web-ui                         → EXIT 0
vitest run --project web-ui（全量）                     → 200 files passed | 1 skipped；2197 tests passed | 3 skipped
新增三文件：channelThreads(11) + teamPanels.owner(5) + groupChatContract(2) → 18/18 passed
eslint（7 改动/新增文件）                                → 0 error（56 warning 均为 Team.tsx 既有，新文件 0 条）
i18n keys.test + noHardcodedCopy.test                   → 各通过（三语键齐全，无硬编码文案）
```

## 6 改动清单（10 文件 / +438 −8）

- `src/api.ts`：`GroupChatInfo.ownerId` + 成员 `role`；`groupChats.update` 支持 `ownerId`
- `src/pages/teamPanels.tsx`：`GroupMemberPanel` 负责人选择器 + 空态提示 + 负责人徽标
- `src/pages/Team.tsx`：owner 写接线；`visibleMessages` 折叠改造 + 根气泡折叠开关
- `src/lib/channelThreads.ts`（新）+ `channelThreads.test.ts`（新）
- `src/pages/teamPanels.owner.test.tsx`（新）、`src/groupChatContract.test.ts`（新）
- `src/locales/{en,zh-CN,es}/team.json`：ownerLabel/ownerNone/noOwner/ownerBadge/threadReplies/threadShow/threadHide

## 7 已知边界 / 交给后续卡

1. **审批中心**：整条接线仍归 `tsk_e35b2397`（被 `tsk_417600d6` 阻塞）。完成后再按真实 JSON 冻结 `ApprovalRequestedEvent` 并把 2.5s 回读降级为断线兜底——届时本卡约 3/4 页的消息渲染已为横幅留好 choke point。
2. **live 8057 端到端**：本卡证据为单测 + 契约测试 + 全量回归 + tsc。改 owner 后「刷新仍生效」的持久化由 T7 后端 `SqliteGroupChatRepo` 集成测试保证，本卡闭包了 PATCH 载荷与回读；建议 T14 在合并结果上做一次 live 8057 冒烟（owner 改后刷新、话题折叠展开）。
3. **三客户端**：仅动 `packages/web-ui`。桌面壳复用同一份 web-ui 构建（`setWebUiDir(packages/web-ui/dist)`）→ 需 `npm run build` 出 dist 才在桌面可见，源码改动本身不改变桌面行为语义；CLI 不消费群 owner / 频道消息渲染，判据 = CLI 无 `group-chats`/`channelThreads` 引用（本卡未新增 CLI 触点）。

## 8 自检

- [x] 前端造了后端第二事实源？→ 否。owner 只读后端 `ownerId`，唯一写=后端 PATCH；折叠是纯显示层分组，不落任何持久状态。
- [x] 新文案进 locales？→ 是，三语 + keys/noHardcodedCopy 通过。
- [x] `tsc --noEmit -p packages/web-ui` 跑过？→ 是，EXIT 0。
- [x] 桌面/CLI 会坏吗？→ 否（见 §7.3）。
- [x] 执行/请求发版类脚本？→ 否。
- [x] 待补/契约已立未实现？→ item 3 记 deferred 并指明归属卡（见 §4/§7.1），非静默欠账。
