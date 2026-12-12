/**
 * D3 / T-E · Channel 的 member / guest 边界（「身份 → 频道权限」的**唯一**判定点）。
 *
 * 设计稿（`docs/design/agent-model-review-2026-12-10.md` §D3）把外部人命名为 **guest**：
 * 外部人永远 guest，只单点直聊、不可被 @、不可进团队频道；变 member 只能走显式邀请。
 *
 * 本文件只做一件事：把「能不能被 @ / 能不能进团队频道 / 能不能扇出 / 能不能发言」从
 * **身份字段分支**（agent 类型判别 / isHuman / owner 特例）改成**读 Channel 成员结构**
 * （`group_chat_members.role` 列）。同一不变量要只有一个执行点 —— 就是这里。
 *
 * ── 为什么集中在这里（R2 病根）────────────────────────────────────────────────
 * 改动前，投递与 @ 解析各按身份字段判一次：新增一种角色就得改两处代码，两处一旦不同步，
 * 「某人能被 @ 但不该被扇出」这类矛盾就靠 luck。结构承载后，新增角色只改这一张表 + 一个函数。
 *
 * ── 纯函数 ────────────────────────────────────────────────────────────────────
 * 不读库、不缓存、不发事件；`role` 由调用方从成员结构取来注入。同一输入两次调用必得同一答案。
 */

import type { GroupChatMemberRole } from '@markus/storage';
import { createLogger } from '@markus/shared';

const log = createLogger('channel-membership');

/** 全 deny：未知角色的能力集（fail-closed）。 */
const NO_CAPABILITIES: ChannelCapabilities = {
  canBeMentioned: false,
  canFanOut: false,
  canJoinTeamChannel: false,
  canSpeak: false,
};

/** 频道成员角色 —— 复用 storage 的 `group_chat_members.role`（与 memberType 正交）。 */
export type ChannelMemberRole = GroupChatMemberRole;

/** 一个角色在频道里的能力集（三个问题的答案一起给出，避免三处各判一半）。 */
export interface ChannelCapabilities {
  /** 可被团队成员 `@`（进入投递范围）。 */
  canBeMentioned: boolean;
  /** 参与扇出 / 无 `@` 时的 owner 兜底（进入 mailbox 投递候选）。 */
  canFanOut: boolean;
  /** 可被放进团队频道（`group:<teamId>`）。 */
  canJoinTeamChannel: boolean;
  /** 可在频道里发言。 */
  canSpeak: boolean;
}

/**
 * 角色 → 能力。**「能不能被 @ / 能不能进团队频道」的唯一判定点。**
 *
 * - `owner`  —— 正式成员 + 兜底责任人：全部为真。
 * - `member` —— 正式成员：全部为真（除 owner 兜底外与 owner 同权）。
 * - `guest`  —— 外部人：只可发言（单点直聊），**不可被 @、不参与扇出、不可进团队频道**。
 */
export function capabilitiesForRole(role: ChannelMemberRole): ChannelCapabilities {
  switch (role) {
    case 'owner':
    case 'member':
      return { canBeMentioned: true, canFanOut: true, canJoinTeamChannel: true, canSpeak: true };
    case 'guest':
      return { canBeMentioned: false, canFanOut: false, canJoinTeamChannel: false, canSpeak: true };
    default:
      // 运行时未知值（类型系统外的脏数据/新角色未接线）：**deny + log**，
      // 不 `default: member'（静默放行），也不 throw（不能把人类一条群消息打成 500）。
      // `assertNeverRole(role)` 让「union 加了品类但 switch 没补分支」在编译期就红。
      return assertNeverRole(role);
  }
}

function assertNeverRole(role: never): ChannelCapabilities {
  log.warn(`未知频道角色 ${JSON.stringify(role)} ⇒ 全部能力 deny（fail-closed）`);
  return NO_CAPABILITIES;
}

/** 频道花名册的一行（@ 解析的输入；`role` 来自 `group_chat_members.role`）。 */
export interface ChannelRosterMember {
  id: string;
  name: string;
  role: ChannelMemberRole;
  type: 'human' | 'agent';
}

/** `@` 被拒绝的**理由码**（闭集）。后端只发码，不发行文案 —— 文案在 web-ui 的 locales 里。 */
export type MentionRejectReason = 'guest';

/** 一条 `@` 名字的解析结果。 */
export interface MentionResolution {
  /** 可投递的 agent id（去重后）。 */
  deliverableAgentIds: string[];
  /**
   * 被拒绝的 `@`（guest 等），带**机器可读理由码** —— 不静默丢弃，也不由后端拼句子。
   * `id` 为成员 id（若花名册能给出）；UI 用 `name` 显示、用 `reason` 取 locale 文案。
   */
  rejected: Array<{ name: string; id?: string; reason: MentionRejectReason }>;
}

/**
 * `@` 解析的**唯一执行点**：名字 → 成员，并按结构角色的 `canBeMentioned` 决定投递/拒绝。
 *
 * 契约（与 `group-delivery.ts` 的「解析不出来的 @ 不算点名」一致）：
 * - 名字不在花名册 → 跳过（既不是拒绝，也不算点名）。
 * - 命中 guest → `rejected`（带理由），**不投递**。
 * - 命中 owner/member 且是 agent → 进 `deliverableAgentIds`。
 * - 命中 owner/member 但是 human → 不算投递目标（人类靠频道历史/未读看见），也不拒绝。
 */
export function resolveMentions(
  names: readonly string[],
  roster: readonly ChannelRosterMember[]
): MentionResolution {
  const byName = new Map<string, ChannelRosterMember>();
  for (const m of roster) {
    const key = m.name.trim();
    if (key) byName.set(key, m);
  }

  const deliverable = new Set<string>();
  const rejected: Array<{ name: string; id?: string; reason: MentionRejectReason }> = [];
  const seenRejected = new Set<string>();

  for (const raw of names) {
    const name = raw.trim();
    const member = byName.get(name);
    if (!member) continue; // 解析不出来 → 不算点名（保留原契约）
    const caps = capabilitiesForRole(member.role);
    if (!caps.canBeMentioned) {
      if (!seenRejected.has(name)) {
        seenRejected.add(name);
        rejected.push({
          name,
          ...(member.id ? { id: member.id } : {}),
          // 只发理由码：'guest' 是唯一的拒绝原因（非成员/名字解析不出来的不算拒绝）
          reason: 'guest',
        });
      }
      continue;
    }
    if (member.type === 'agent') deliverable.add(member.id);
  }

  return { deliverableAgentIds: [...deliverable], rejected };
}

/**
 * guest 进团队频道的**唯一**判定：`null` = 允许，否则返回**理由码**（由调用方取 locale 文案）。
 * 团队频道 = `group:<teamId>`（非 `group:custom:<id>`）；guest 语义上不属于任何团队。
 */
export function rejectJoinTeamChannel(role: ChannelMemberRole): MentionRejectReason | null {
  return capabilitiesForRole(role).canJoinTeamChannel ? null : 'guest';
}
