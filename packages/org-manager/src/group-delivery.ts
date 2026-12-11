/**
 * D4 / T8 · 一条**人类**群消息到底该进谁的 mailbox（点名制投递的唯一判定点）。
 *
 * 设计稿（`docs/design/agent-model-review-2026-12-10.md` §D4）把 agent 的义务收敛成
 * 四种来源：人类点名 / 频道 owner / 卡 / 自己登记的等待。本文件只回答**人类群消息**
 * 这一种入口该把义务交给谁 —— 其余三种不在这里。
 *
 * 三条纪律（与 `channel-owner.ts` 同构）：
 *
 * 1. **一条消息最多一个 owner 义务，不按团队数乘。** 无 `@` 时只投
 *    `resolveChannelOwner` 返回的**那一个**人；多个团队由 manager 转派，不做并发投递。
 * 2. **点名优先，且点名是缩小范围的唯一手段。** 有（解析成功的）`@` 就只投被点名的人，
 *    owner 不再额外收一份 —— 否则「点名」和「知道了」没有区别，人类无法把消息指给某人。
 * 3. **不兜底成全员。** 既没点名、频道也没 owner ⇒ 返回空数组（`no_recipient`）。
 *    返回全员正是要删掉的那个病：一条人类群消息唤醒所有成员，各回一条。
 *
 * ── 「解析不出来的 @」不算点名 ───────────────────────────────────────────────
 * 本函数的输入是**已经解析成 agent id 的** `@` 结果（调用方用频道成员花名册解析）。
 * 人类手打 `@张三` 而张三不在这个群（或不是 agent）时，`mentionAgentIds` 里没有它，
 * 于是回落到频道 owner —— 这是刻意的：把「打错名字」变成静默丢弃，比多一个人看一眼更糟。
 *
 * ── 纯函数 ──────────────────────────────────────────────────────────────────
 * 不写库、不缓存、不发事件；`isAgent` 与 `roleOf` 是注入的只读谓词（回答「这个 id 现在真能收
 * mailbox item 吗」与「它在本频道的结构角色是什么」）。同一个输入调两次必须得到同一个答案。
 *
 * ── D3：投递也读结构角色 ─────────────────────────────────────────────────────
 * 是否可投递由 `roleOf(id)` 的 `canFanOut` 决定（`guest` ⇒ 不可扇出），不再是身份字段分支。
 * `isAgent` 仍保留为「存在性护栏」：成员行可能指向已删除的 agent，结构说能投 ≠ 真能投。
 */

import { capabilitiesForRole, type ChannelMemberRole } from './channel-membership.js';

/** 这条消息的义务落到谁头上（审计用，不是兜底逻辑）。 */
export type GroupDeliveryReason =
  /** 人类点名了至少一个本群 agent —— 只投他们。 */
  | 'mentions'
  /** 没点名，但频道有 owner —— 只投 owner（一个）。 */
  | 'channel_owner'
  /** 没点名、也没 owner —— 谁也不投（消息只落频道历史 + 未读）。 */
  | 'no_recipient';

/**
 * 一条人类群消息的投递计划。
 *
 * 三个字段一起交给 `AgentDelivery.deliver()`：
 * · `targetAgentIds`    —— 进谁的 mailbox（**唯一的投递范围**）
 * · `addressedTargetIds` —— 其中哪些是「人类点名」的（决定 `[MENTIONED]` 标记）
 * · `ownerTargetIds`     —— 其中哪些是「频道 owner 兜底」的（决定 `[CHANNEL OWNER]` 标记）
 */
export interface GroupDeliveryPlan {
  targetAgentIds: string[];
  addressedTargetIds: string[];
  ownerTargetIds: string[];
  reason: GroupDeliveryReason;
}

export interface GroupDeliveryInput {
  /** 人类 `@` 到的 agent id（已由名字解析完成；重复项会被去掉）。 */
  mentionAgentIds: readonly string[];
  /** `resolveChannelOwner(channelKey, lookup)` 的答案；`null` = 该频道没有 owner。 */
  ownerAgentId: string | null;
  /** 发送者（人类）。防御性排除：绝不把一个人类 id 当 agent 投。 */
  senderId?: string | null;
  /**
   * 结构判定：该 id 在本频道的成员角色（读 `group_chat_members.role`）。
   * `null` = 不在该频道的成员结构里（⇒ 不可投递）。`guest` ⇒ `canFanOut=false`，不投。
   * 团队群的 owner 由 team.manager_id 派生，调用方需在 roster 里把它标成 `owner`。
   */
  roleOf: (id: string) => ChannelMemberRole | null;
  /** 存在性判定：「这个 id 现在真的能被投递吗」（仍是现存 agent）。 */
  isAgent: (id: string) => boolean;
}

/**
 * 唯一入口：这条人类群消息该投给谁。
 *
 * 顺序是契约的一部分：**先看点名，再看 owner，最后才是空**。
 */
export function planGroupDelivery(input: GroupDeliveryInput): GroupDeliveryPlan {
  const usable = (id: string | null | undefined): id is string => {
    if (!id) return false;
    if (input.senderId && id === input.senderId) return false;
    // 结构角色：guest / 非本频道成员 ⇒ 不可扇出。结构未知（null）也按不可投递处理。
    const role = input.roleOf(id);
    if (role === null || !capabilitiesForRole(role).canFanOut) return false;
    return input.isAgent(id);
  };

  // 点名：去重后仍至少一个可投递的 agent ⇒ 只投他们（owner 不再额外收一份）。
  const mentionTargets = [...new Set(input.mentionAgentIds)].filter(usable);
  if (mentionTargets.length > 0) {
    return {
      targetAgentIds: mentionTargets,
      addressedTargetIds: mentionTargets,
      ownerTargetIds: [],
      reason: 'mentions',
    };
  }

  // 无点名：频道 owner 兜底，且只有**一个**（不按团队数乘）。
  const owner = usable(input.ownerAgentId) ? input.ownerAgentId! : null;
  if (owner) {
    return {
      targetAgentIds: [owner],
      addressedTargetIds: [],
      ownerTargetIds: [owner],
      reason: 'channel_owner',
    };
  }

  // 谁也不欠这一回合：只落 channel_messages + 未读。绝不在这里补一个「全员」。
  return {
    targetAgentIds: [],
    addressedTargetIds: [],
    ownerTargetIds: [],
    reason: 'no_recipient',
  };
}
