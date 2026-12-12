import { describe, it, expect } from 'vitest';
import { judgeCrossChannelPost } from '../src/cross-channel-post.js';

/**
 * 跨频道发言：不是「禁止」，而是「说明 + 留痕」。
 * 证据（2026-12-11 实测）：`sendGroupMessage` 过去对发送者是否频道成员零校验，
 * 任何 agent 都能往任何 `group:*` 写，只靠提示词约束。
 */
describe('judgeCrossChannelPost', () => {
  const at = () => '2026-12-11T04:00:00.000Z';

  it('成员发言：放行，不写任何额外记号', () => {
    const v = judgeCrossChannelPost({
      channelKey: 'group:team_a', senderId: 'agt_a', memberAgentIds: ['agt_a', 'agt_b'],
    });
    expect(v).toEqual({ kind: 'ok' });
  });

  it('非成员 + 没有理由：拒绝，并给出可执行的补救办法（不是死胡同）', () => {
    const v = judgeCrossChannelPost({
      channelKey: 'group:team_b', senderId: 'agt_a', memberAgentIds: ['agt_b'],
    });
    expect(v.kind).toBe('blocked');
    if (v.kind !== 'blocked') throw new Error('expected blocked');
    expect(v.error).toContain('cross_channel_reason');
    // 也要指出「需要留痕的请求走 requirement + task」这条正路
    expect(v.error).toContain('task_create');
  });

  it('非成员 + 有理由：放行，并把理由写进 metadata（留痕）', () => {
    const v = judgeCrossChannelPost({
      channelKey: 'group:team_b', senderId: 'agt_a', memberAgentIds: ['agt_b'],
      reason: '  notifying team B about the migration window they own  ', now: at,
    });
    expect(v).toEqual({
      kind: 'ok-cross-channel',
      metadata: {
        crossChannel: {
          from: 'agt_a',
          reason: 'notifying team B about the migration window they own',
          at: '2026-12-11T04:00:00.000Z',
        },
      },
    });
  });

  it('空白理由等于没有理由（`??` 不吃空串）', () => {
    const v = judgeCrossChannelPost({
      channelKey: 'group:team_b', senderId: 'agt_a', memberAgentIds: ['agt_b'], reason: '   ',
    });
    expect(v.kind).toBe('blocked');
  });

  it('dm:/notes: 不属于本判定范围（另一套参与者语义，不在这里管）', () => {
    expect(judgeCrossChannelPost({
      channelKey: 'dm:agt_a:agt_b', senderId: 'agt_a', memberAgentIds: [],
    })).toEqual({ kind: 'ok' });
    expect(judgeCrossChannelPost({
      channelKey: 'notes:agt_a', senderId: 'agt_a', memberAgentIds: [],
    })).toEqual({ kind: 'ok' });
  });
});
