/**
 * D4 · 「谁该回这个频道」的唯一判定点（T7）。
 *
 * 设计稿把 agent 的义务收敛成四种来源：人类点名 / **频道 owner** / 卡 / 自己登记的等待。
 * 本文件只回答第二种：**这个频道有没有一个必须兜底的负责人**。其余三种不在这里。
 *
 * 三条纪律（为什么它是纯函数）：
 *
 * 1. **不猜、不兜底成全员。** 找不到 owner 就返回 `null`。返回全员 = 把「谁该回」
 *    退化成广播，正是 D4 要删掉的那个病（无 `@` 群消息唤醒所有成员）。
 * 2. **无副作用。** 只读注入进来的 `ChannelOwnerLookup`；不写库、不缓存、不发事件。
 *    调用两次必须得到同一答案，且第二次不会改变任何数据（有测试锁住）。
 * 3. **只有一处判定。** 团队群与自建群的差别只在这里；投递侧（T8）、接口侧、
 *    界面侧都调这一个函数，不允许各自再写一遍 `startsWith('group:')` 的分支。
 *
 * 两个来源，互不重叠：
 *
 * | channelKey               | owner 的来源                                   | 写者 |
 * |--------------------------|------------------------------------------------|------|
 * | `group:<teamId>`         | `team.manager_id`（manager 是 agent 时）        | 团队设置 |
 * | `group:custom:<groupId>` | `group_chat_members.role='owner'` 的那一个成员  | 群设置 `setOwner` |
 *
 * 团队群的 owner **不**落 `group_chat_members` —— 一个事实一个写者。若两处都能写，
 * 迟早出现「团队设置说是 A、群成员表说是 B」，而没有任何一方是权威。
 */

/** 频道 key 的三种形状。 */
export type ChannelKind = 'team' | 'custom' | 'other';

/** `ChannelKind` 的对外别名（卡面用的是这个名字）。 */
export type ChannelOwnerKind = ChannelKind;

/** owner 这个答案是从哪来的（审计用；不是兜底逻辑）。 */
export type ChannelOwnerSource =
  /** 团队群的 manager（agent）。 */
  | 'team_manager'
  /** 自建群里 role='owner' 的成员。 */
  | 'group_role'
  /** 团队群的 manager 是人 —— 人来回，没有 agent 欠这一回合。 */
  | 'team_manager_is_human'
  /** 频道存在但没有任何人被指定为 owner（不兜底）。 */
  | 'no_owner'
  /** 不是群频道（DM / notes / 未知命名空间）。 */
  | 'not_a_group_channel';

/**
 * 「谁负责该频道」所需的只读上下文。**实现方不得在其中写库**——
 * 这个接口的窄，就是「纯函数」这件事的结构保证。
 */
export interface ChannelOwnerLookup {
  /** 团队；不存在返回 `undefined`。 */
  getTeam(teamId: string): { managerId?: string | null; managerType?: 'human' | 'agent' } | undefined;
  /** 自建群（按 channelKey 查）；不存在返回 `undefined`。 */
  getGroupChatByChannelKey(channelKey: string): { id: string } | undefined;
  /** 自建群里 role='owner' 的成员；没有 owner 返回 `null`。 */
  getGroupOwner(groupChatId: string): string | null;
}

export interface ChannelOwnerResolution {
  channelKey: string;
  kind: ChannelKind;
  /** 唯一该兜底的 agent id；没有就是 `null`（不猜、不兜底成全员）。 */
  ownerId: string | null;
  source: ChannelOwnerSource;
}

const TEAM_PREFIX = 'group:';
const CUSTOM_PREFIX = 'group:custom:';

/** 对外导出的两种 group 前缀（投递侧/界面侧别再自己拼字面量）。 */
export const TEAM_CHANNEL_PREFIX = TEAM_PREFIX;
export const CUSTOM_CHANNEL_PREFIX = CUSTOM_PREFIX;

/** `group:<teamId>` / `group:custom:<id>` / 其他。纯字符串分类，不碰数据。 */
export function classifyChannelKey(channelKey: string): { kind: ChannelKind; teamId?: string } {
  if (!channelKey.startsWith(TEAM_PREFIX)) return { kind: 'other' };
  if (channelKey.startsWith(CUSTOM_PREFIX)) {
    // `group:custom:` 后面必须还有群 id，否则不是一个可解析的自建群。
    return channelKey.length > CUSTOM_PREFIX.length ? { kind: 'custom' } : { kind: 'other' };
  }
  const teamId = channelKey.slice(TEAM_PREFIX.length);
  // `group:` 后面空无一物不是团队频道，别硬凑一个 teamId=''。
  return teamId ? { kind: 'team', teamId } : { kind: 'other' };
}

/**
 * 带解释的版本：接口层要能告诉人「为什么这个人该回 / 为什么没人该回」。
 * owner 的判定逻辑只在这里写一次，`resolveChannelOwner` 是它的窄化包装。
 */
export function explainChannelOwner(channelKey: string, lookup: ChannelOwnerLookup): ChannelOwnerResolution {
  const { kind, teamId } = classifyChannelKey(channelKey);

  if (kind === 'custom') {
    const gc = lookup.getGroupChatByChannelKey(channelKey);
    const ownerId = gc ? lookup.getGroupOwner(gc.id) : null;
    return {
      channelKey,
      kind,
      ownerId: ownerId ?? null,
      source: ownerId ? 'group_role' : 'no_owner',
    };
  }

  if (kind === 'team' && teamId) {
    const team = lookup.getTeam(teamId);
    const managerId = team?.managerId ? team.managerId : null;
    if (!managerId) return { channelKey, kind, ownerId: null, source: 'no_owner' };
    // manager 是人 → 人来回。把人的 id 当成「该被唤醒的 agent」是错的，
    // 所以这里返回 null 而不是那个 id。
    if (team?.managerType === 'human') {
      return { channelKey, kind, ownerId: null, source: 'team_manager_is_human' };
    }
    return { channelKey, kind, ownerId: managerId, source: 'team_manager' };
  }

  return { channelKey, kind: 'other', ownerId: null, source: 'not_a_group_channel' };
}

/**
 * **唯一入口**：这个频道该由谁来兜底回。
 *
 * @returns 该类的 agent id；`null` = 没有 owner（不猜、不兜底成全员）。
 */
export function resolveChannelOwner(channelKey: string, lookup: ChannelOwnerLookup): string | null {
  return explainChannelOwner(channelKey, lookup).ownerId;
}

/**
 * 把真实的 storage / orgService 适配成只读 lookup。
 *
 * 这里**只做取数，没有任何判定** —— 判定全部在上面。装配方（api-server、以及 T8 的
 * AgentDelivery）必须用这个工厂，而不是自己再写一遍「团队群取 manager、
 * 自建群取 role」的分支：那会让「谁该回」重新长出第二个答案。
 */
export function createChannelOwnerLookup(deps: {
  getTeam(teamId: string): { managerId?: string | null; managerType?: 'human' | 'agent' } | undefined;
  groupChatRepo?:
    | {
        getByChannelKey(channelKey: string): { id: string } | undefined;
        getOwner(groupChatId: string): string | null;
      }
    | undefined;
}): ChannelOwnerLookup {
  return {
    getTeam: teamId => deps.getTeam(teamId),
    getGroupChatByChannelKey: channelKey => {
      const gc = deps.groupChatRepo?.getByChannelKey(channelKey);
      return gc ? { id: gc.id } : undefined;
    },
    getGroupOwner: groupChatId => deps.groupChatRepo?.getOwner(groupChatId) ?? null,
  };
}
