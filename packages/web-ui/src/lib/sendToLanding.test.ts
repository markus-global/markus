import { describe, it, expect } from 'vitest';
import {
  nextActiveSessionOnAgentChange,
  planSendToLanding,
  shouldConsumeSendToNow,
} from './sendToLanding.ts';

/**
 * 「发送到对话」选 B 却发给 A 的根因是会话 id 与 agent id 不同源。
 * 这些断言锁住两条结构性保证，防止回退：
 *  1. 已停在该 agent 上时，意图必须立即消费（同值 setState 不重渲染）；
 *  2. 切 agent 时绝不继承旧 agent 的会话 id。
 */
describe('planSendToLanding', () => {
  it('lands when the session exists and belongs to the intended agent', () => {
    expect(
      planSendToLanding({
        intentAgentId: 'B', intentSessionId: 'S_B2',
        found: { id: 'S_B2', agentId: 'B' },
      }),
    ).toEqual({ action: 'land', sessionId: 'S_B2' });
  });

  it('lands when the session row carries no agentId (older rows)', () => {
    expect(
      planSendToLanding({
        intentAgentId: 'B', intentSessionId: 'S_B2',
        found: { id: 'S_B2' },
      }),
    ).toEqual({ action: 'land', sessionId: 'S_B2' });
  });

  it('aborts when the session is gone — never falls back to "whatever is open"', () => {
    // 回退到当前会话就是「发错地方」本身：用户会以为那就是目标。
    expect(
      planSendToLanding({ intentAgentId: 'B', intentSessionId: 'S_B2', found: null }),
    ).toEqual({ action: 'abort', reason: 'session-missing' });
  });

  it('aborts when the session belongs to another agent (intent is self-contradictory)', () => {
    expect(
      planSendToLanding({
        intentAgentId: 'B', intentSessionId: 'S_A1',
        found: { id: 'S_A1', agentId: 'A' },
      }),
    ).toEqual({ action: 'abort', reason: 'agent-mismatch' });
  });
});

describe('shouldConsumeSendToNow', () => {
  it('consumes immediately when the target agent is already selected', () => {
    expect(shouldConsumeSendToNow({ agentId: 'B' }, 'B')).toBe(true);
  });

  it('waits for the agent switch when a different agent is selected', () => {
    // 不同 agent 时不能立刻切会话 —— 那会在旧 agent 下加载别人的会话。
    expect(shouldConsumeSendToNow({ agentId: 'B' }, 'A')).toBe(false);
  });

  it('does nothing without an intent or a current agent', () => {
    expect(shouldConsumeSendToNow(null, 'B')).toBe(false);
    expect(shouldConsumeSendToNow({ agentId: 'B' }, null)).toBe(false);
  });
});

describe('nextActiveSessionOnAgentChange', () => {
  const base = { prevAgent: 'A', nextAgent: 'B', storedSession: 'S_B1' } as const;

  it('converges to the new agent stored session (no leak from the old agent)', () => {
    expect(nextActiveSessionOnAgentChange({ ...base })).toEqual({
      action: 'set',
      sessionId: 'S_B1',
    });
  });

  it('falls back to a fresh conversation when the new agent has no stored session', () => {
    expect(
      nextActiveSessionOnAgentChange({ ...base, storedSession: null }),
    ).toEqual({ action: 'set', sessionId: null });
  });

  it('keeps the session when the agent did not actually change', () => {
    expect(
      nextActiveSessionOnAgentChange({ ...base, nextAgent: 'A' }),
    ).toEqual({ action: 'keep' });
  });

  it('defers to the pending send-to intent for the same agent', () => {
    // pending 会自己切到用户选的那个会话；这里抢着重置会把它覆盖掉。
    expect(
      nextActiveSessionOnAgentChange({ ...base, pendingAgentId: 'B' }),
    ).toEqual({ action: 'keep' });
  });

  it('ignores a pending intent aimed at another agent', () => {
    expect(
      nextActiveSessionOnAgentChange({ ...base, pendingAgentId: 'C' }),
    ).toEqual({ action: 'set', sessionId: 'S_B1' });
  });

  it('keeps when there is no next agent (left direct chat)', () => {
    expect(
      nextActiveSessionOnAgentChange({ ...base, nextAgent: null }),
    ).toEqual({ action: 'keep' });
  });
});
