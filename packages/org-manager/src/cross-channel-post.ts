/**
 * 跨频道发言的判定（唯一判定点）。
 *
 * 背景：`agent_send_group_message` 过去对「发送者是不是这个频道的成员」不做任何
 * 校验 —— 任何 agent 都能往任何 `group:*` 写。直接加「非成员一律拒绝」会把真实
 * 工作流堵死（"让 A 去通知另一个团队的 B" 是合法需求，而 A 并不在那个频道里），
 * 于是这里采用「说明 + 留痕」而不是「禁用」：
 *
 *   · 成员发言 —— 放行，不写任何额外记号；
 *   · 非成员 + 有理由 —— 放行，并把「谁、为什么、什么时候」写进消息 metadata，
 *     让这条跨频道消息在历史里自己带着交代；
 *   · 非成员 + 没理由 —— 拒绝，并告诉 agent 怎么补（一次即可完成，不是死胡同）。
 *
 * 判定只在这里做一次：调用方（api-server）只负责把成员名单取来，不重复判断。
 */

export interface CrossChannelPostInput {
  channelKey: string;
  senderId: string;
  /** 该频道的 agent 成员（团队频道取 team.memberAgentIds，自建群取群成员）。 */
  memberAgentIds: string[];
  /** 发送者给出的跨频道理由（可缺省）。 */
  reason?: string;
  now?: () => string;
}

export type CrossChannelPostVerdict =
  /** 成员发言（或该频道不属于本判定的范围：dm:/notes: 等）。 */
  | { kind: 'ok' }
  /** 非成员但说明了理由：放行，metadata 必须原样写进消息。 */
  | { kind: 'ok-cross-channel'; metadata: Record<string, unknown> }
  /** 非成员且没有理由：拒绝，error 直接回给 agent。 */
  | { kind: 'blocked'; error: string };

export function judgeCrossChannelPost(input: CrossChannelPostInput): CrossChannelPostVerdict {
  const { channelKey, senderId, memberAgentIds } = input;

  // 只有群频道有这个「成员」概念；dm:/notes: 是另一套参与者语义，不在这里管。
  if (!channelKey.startsWith('group:')) return { kind: 'ok' };
  if (memberAgentIds.includes(senderId)) return { kind: 'ok' };

  const reason = (input.reason ?? '').trim();
  if (!reason) {
    return {
      kind: 'blocked',
      error:
        `You are not a member of ${channelKey}, so this message would reach agents you do not share a channel with. `
        + 'If it is genuinely necessary (e.g. notifying another team about work they own), send it again with '
        + '`cross_channel_reason` explaining why THIS channel is the right place — the reason is stored with the message. '
        + 'If a durable, reviewable request is what you need, use requirement_propose + task_create instead.',
    };
  }

  return {
    kind: 'ok-cross-channel',
    metadata: {
      crossChannel: {
        from: senderId,
        reason,
        at: (input.now ?? (() => new Date().toISOString()))(),
      },
    },
  };
}
