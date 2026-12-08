import { describe, it, expect } from 'vitest';
import { teamIdForAgent } from './teamMembership.ts';

/**
 * L1 里团队是可折叠的组。从 Cmd+P 搜索跳到一个 agent 时，若它的团队是收起的，
 * 用户只能看到一个团队行，看不出「这个 agent 属于哪个团队」——上下文关系丢了。
 * 所以选中 agent 要能反查到它的团队并展开。
 *
 * 这些断言锁的是反查本身：无归属、不在名单、空输入都必须安静地返回 null，
 * 不能猜一个团队出来（猜错就是展开错组，比不展开更糟）。
 */
const byTeam = new Map<string, Array<{ id: string }>>([
  ['team-a', [{ id: 'agt-1' }, { id: 'agt-2' }]],
  ['team-b', [{ id: 'agt-3' }]],
]);

describe('teamIdForAgent', () => {
  it('finds the team that owns the agent', () => {
    expect(teamIdForAgent(byTeam, 'agt-3')).toBe('team-b');
  });

  it('finds the right team when the agent is in the first one', () => {
    expect(teamIdForAgent(byTeam, 'agt-2')).toBe('team-a');
  });

  it('returns null for an ungrouped agent (not present in any team)', () => {
    // 未分组 agent 在 L1 里不属于任何可折叠组 —— 不能随便展开一个团队充当上下文。
    expect(teamIdForAgent(byTeam, 'agt-ungrouped')).toBeNull();
  });

  it('returns null for a missing / blank agent id', () => {
    expect(teamIdForAgent(byTeam, null)).toBeNull();
    expect(teamIdForAgent(byTeam, undefined)).toBeNull();
    expect(teamIdForAgent(byTeam, '')).toBeNull();
  });

  it('returns null when there are no teams at all', () => {
    expect(teamIdForAgent(new Map(), 'agt-1')).toBeNull();
  });

  it('returns null for a team with no members', () => {
    const withEmpty = new Map<string, Array<{ id: string }>>([['team-empty', []]]);
    expect(teamIdForAgent(withEmpty, 'agt-1')).toBeNull();
  });
});
