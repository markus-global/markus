# 2026-12-28 · 群聊无 @ 路由：负责人必选 + 无负责人最早 agent 兜底

## 需求

1. 群聊无 @ 消息不再投递给全员：只投群负责人（owner）；没有负责人时，投给创建时间
   更早的 agent（`agents.created_at` 最早的那一个）。
2. 创建群时必须设置负责人：前端要求选 owner；agent 工具 `agent_create_group_chat`
   也要求 `owner_id`；服务端 REST 建群同样强制。

## 改动

- `group-delivery.ts`：
  - `GroupDeliveryReason` 增加 `earliest_agent`，plan 增加 `fallbackTargetIds` 与
    `earliestAgentId` 输入；
  - 顺序 `mentions` → `channel_owner` → `earliest_agent` → `no_recipient`；
  - 新增纯函数 `pickEarliestCreatedAgent`：按持久化 `agents.created_at` 升序，
    并列用 `group_chat_members.added_at`、再按 id。
  - **只有 `ownerAgentId === null` 才走 fallback**；owner 存在但不可用（比如 owner
    本人就是发送者）不能偷偷换给另一个 agent。
- `api-server.ts`：
  - `pickEarliestCreatedGroupAgent(channel, roster)` 从 roster 过滤 guest/已删除
    agent，读 `storage.agentRepo.findById(...).createdAt`（不使用运行时
    `agent.config.createdAt`，它重启会重置）；
  - 人类群消息 plan 传 `earliestAgentId`；agent 无 @ 群消息（`sendGroupMessage` handler）
    改走同一个 `planGroupDelivery`，不再 `targetAgentIds: peerAgentIds` 全员投递；
  - `POST /api/group-chats` 缺 `ownerId` / owner 不是本群 agent 成员 ⇒ 400；
  - `createGroupChat` handler 也要求 ownerId 且必须是成员。
- `agent-delivery.ts`：新增可选 `fallbackTargetIds`，收件人正文加
  `[CHANNEL FALLBACK]`（与 `[CHANNEL OWNER]` 分开；extra 里 `channelFallback: true`）。
- `tools/a2a.ts` / `agent-manager.ts`：`agent_create_group_chat` schema 要求
  `owner_id`，缺参在前置校验返回 error（不触 DB）；透传第四参数。
- Web UI：
  - `ChatTeamSidebar.tsx` 建群 modal 增加必选「负责人」select（仅已选 agent）；
    未选 owner 时创建按钮禁用；把 ownerId 一起 POST；移除该 agent 会清空 owner；
  - `api.ts` 的 `groupChats.create` 类型要求 `ownerId: string`；
  - 7 个语言包补 `ownerLabel` / `ownerPlaceholder` / `ownerHint`，更新 `noOwner`
    文案（无负责人 → 最早创建的 agent 成员）。

## 测试

- `org-manager/test/group-delivery.test.ts`：earliest fallback 的优先级/不重入，
  createdAt 升序、tie-break、missing-last。
- `org-manager/test/group-delivery-to-mailbox.test.ts`：fallback 实际入 mailbox 一项，
  `[CHANNEL FALLBACK]` 且 `extra.channelFallback`。
- `org-manager/test/api-server.test.ts`：POST 建群缺 owner 400，非 agent owner 400，
  有 owner 201。
- `core/test/a2a-recall-tools.test.ts`：`agent_create_group_chat` 缺 owner_id 前置报错。
- `web-ui/src/components/ChatTeamSidebar.createGroupOwner.test.tsx`：未选 owner 建群按钮禁用；
  选中 agent owner 后提交带 ownerId。
- `pnpm run typecheck` 通过；org-manager 全量 147 files / 2168 passed；core 4237 passed；web-ui 全量 245 files / 2570 passed (1 file/3 tests skipped)。
