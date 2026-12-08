import { describe, it, expect } from 'vitest';
import { parseSendTarget, sendTargetNavParam } from './sendToTarget.ts';

/**
 * 守的是「群聊的 channelKey 自带冒号」这条规则。
 *
 * 用 `target.split(':')` 解构 [type, id] 会把 `channel:group:team_1` 切成
 * `['channel','group','team_1']` → id = 'group'，导航到一个不存在的频道，
 * 而界面看不出任何异常。这类 bug 只能靠断言「切完的 id 原样保留」抓住。
 */

describe('parseSendTarget', () => {
  it('智能体：agent:agt_x → id 原样', () => {
    expect(parseSendTarget('agent:agt_abc')).toEqual({ type: 'agent', id: 'agt_abc' });
  });

  it('成员：human:u_1 → id 原样', () => {
    expect(parseSendTarget('human:u_1')).toEqual({ type: 'human', id: 'u_1' });
  });

  it('团队群聊：channelKey 含冒号（group:team_1）不被切坏', () => {
    expect(parseSendTarget('channel:group:team_1')).toEqual({ type: 'channel', id: 'group:team_1' });
  });

  it('自建群：channelKey 含两个冒号（group:custom:gc_1）完整保留', () => {
    expect(parseSendTarget('channel:group:custom:gc_1'))
      .toEqual({ type: 'channel', id: 'group:custom:gc_1' });
  });

  it('裸 channelKey（#general / custom:general）也能完整保留', () => {
    expect(parseSendTarget('channel:#general')).toEqual({ type: 'channel', id: '#general' });
    expect(parseSendTarget('channel:custom:general')).toEqual({ type: 'channel', id: 'custom:general' });
  });

  it('没有冒号 → 空值，不抛异常', () => {
    expect(parseSendTarget('agent')).toEqual({ type: '', id: '' });
    expect(parseSendTarget('')).toEqual({ type: '', id: '' });
  });
});

describe('sendTargetNavParam —— 目标 → Team.tsx handleNav 的参数', () => {
  it('智能体走 agentId', () => {
    expect(sendTargetNavParam('agent:agt_abc')).toEqual({ agentId: 'agt_abc' });
  });

  it('成员走 dm', () => {
    expect(sendTargetNavParam('human:u_1')).toEqual({ dm: 'u_1' });
  });

  it('群聊走 channel，且值是完整 channelKey', () => {
    expect(sendTargetNavParam('channel:group:team_1')).toEqual({ channel: 'group:team_1' });
    expect(sendTargetNavParam('channel:group:custom:gc_1')).toEqual({ channel: 'group:custom:gc_1' });
  });

  it('未知/空目标 → 不产生导航参数（宁可不导航，也不发到错误的地方）', () => {
    expect(sendTargetNavParam('')).toEqual({});
    expect(sendTargetNavParam('weird')).toEqual({});
    expect(sendTargetNavParam('agent:')).toEqual({});
  });
});
