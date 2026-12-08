import { describe, it, expect } from 'vitest';
import {
  EMPTY_TARGET,
  switchAgent,
  setSession,
  type ConversationTarget,
} from './teamConversation.ts';

/**
 * 这组测试守的是一个**不变式**，不是几条路径：
 *
 *   「新 agent + 旧会话」这个状态必须**构造不出来**。
 *
 * 过去的补丁都在缩小它出现的时间窗；这里换成用穷举证明：无论怎么调用
 * switchAgent / setSession，只要 agentId 变了，sessionId 一定来自新 agent 自己
 * （显式意图或它自己的记忆会话），绝不可能是上一个 agent 的。
 */

const A = 'agt_A';
const B = 'agt_B';
const sessA1 = 'cs_a1';
const sessB1 = 'cs_b1';

describe('switchAgent —— 唯一的 agent 变更入口', () => {
  it('换 agent 时不传显式会话 → 用新 agent 自己的记忆会话（不继承旧的）', () => {
    const prev: ConversationTarget = { agentId: A, sessionId: sessA1 };
    const next = switchAgent({ prev, agentId: B, storedSession: sessB1 });
    expect(next).toEqual({ agentId: B, sessionId: sessB1 });
    // 核心断言：旧 agent 的会话绝不能跟过来
    expect(next.sessionId).not.toBe(sessA1);
  });

  it('换 agent 且新 agent 没有记忆会话 → null（尚未决定），不是留着旧会话', () => {
    const prev: ConversationTarget = { agentId: A, sessionId: sessA1 };
    const next = switchAgent({ prev, agentId: B, storedSession: null });
    expect(next).toEqual({ agentId: B, sessionId: null });
  });

  it('换 agent 且显式给出会话（发送到对话的意图）→ 用显式值，忽略记忆会话', () => {
    const prev: ConversationTarget = { agentId: A, sessionId: sessA1 };
    const next = switchAgent({
      prev, agentId: B, explicitSessionId: 'cs_explicit', storedSession: sessB1,
    });
    expect(next).toEqual({ agentId: B, sessionId: 'cs_explicit' });
  });

  it('显式会话可以是 null（意图就是「开新会话」），不能被记忆会话顶掉', () => {
    const prev: ConversationTarget = { agentId: A, sessionId: sessA1 };
    const next = switchAgent({
      prev, agentId: B, explicitSessionId: null, storedSession: sessB1,
    });
    expect(next).toEqual({ agentId: B, sessionId: null });
  });

  it('点同一个 agent（无显式会话）是 no-op —— 不重置用户正在看的会话', () => {
    const prev: ConversationTarget = { agentId: A, sessionId: sessA1 };
    expect(switchAgent({ prev, agentId: A, storedSession: sessB1 })).toBe(prev);
  });

  it('点同一个 agent 但显式指定会话 → 允许（等同切会话）', () => {
    const prev: ConversationTarget = { agentId: A, sessionId: sessA1 };
    expect(switchAgent({ prev, agentId: A, explicitSessionId: 'cs_a2', storedSession: null }))
      .toEqual({ agentId: A, sessionId: 'cs_a2' });
  });

  it('显式会话与当前相同 → 返回同一引用（不制造无谓重渲染）', () => {
    const prev: ConversationTarget = { agentId: A, sessionId: sessA1 };
    expect(switchAgent({ prev, agentId: A, explicitSessionId: sessA1, storedSession: null })).toBe(prev);
  });

  it('从空态（channel/dm 的 agentId="" ）进入某 agent → 用它的记忆会话', () => {
    expect(switchAgent({ prev: EMPTY_TARGET, agentId: A, storedSession: sessA1 }))
      .toEqual({ agentId: A, sessionId: sessA1 });
  });
});

describe('setSession —— 只改会话，动不了 agent', () => {
  it('改会话时 agentId 保持不变', () => {
    const prev: ConversationTarget = { agentId: A, sessionId: sessA1 };
    expect(setSession(prev, 'cs_a2')).toEqual({ agentId: A, sessionId: 'cs_a2' });
  });

  it('可以设成 null（新会话占位）', () => {
    const prev: ConversationTarget = { agentId: A, sessionId: sessA1 };
    expect(setSession(prev, null)).toEqual({ agentId: A, sessionId: null });
  });

  it('同值 → 返回同一引用', () => {
    const prev: ConversationTarget = { agentId: A, sessionId: sessA1 };
    expect(setSession(prev, sessA1)).toBe(prev);
  });
});

/**
 * 穷举：把「用户可能做的一串操作」跑一遍，每一步都断言不变式。
 *
 * 这不是在测某条路径对不对，而是在证明**状态空间里没有坏状态**：
 * 无论操作序列多刁钻（切 agent → 切会话 → 再切回来 → 新会话 → …），
 * 只要某步的 agentId 变成了 B，那一步的 sessionId 必然属于 B。
 */
describe('不变式：agent 与 session 永远不会错配', () => {
  const storedByAgent: Record<string, string | null> = { [A]: sessA1, [B]: sessB1 };
  const sessionsOf: Record<string, string[]> = { [A]: [sessA1, 'cs_a2'], [B]: [sessB1, 'cs_b2'] };

  /** 该会话属于哪个 agent（-1 = 未知会话，测试里不出现）。 */
  const ownerOf = (sid: string | null): string | null => {
    if (sid === null) return null;
    for (const [agent, ids] of Object.entries(sessionsOf)) {
      if (ids.includes(sid)) return agent;
    }
    return '__unknown__';
  };

  const ops: Array<{ name: string; run: (t: ConversationTarget) => ConversationTarget }> = [
    { name: `switchAgent(${A})`, run: t => switchAgent({ prev: t, agentId: A, storedSession: storedByAgent[A]! }) },
    { name: `switchAgent(${B})`, run: t => switchAgent({ prev: t, agentId: B, storedSession: storedByAgent[B]! }) },
    { name: `switchAgent(${A}, explicit cs_a2)`, run: t => switchAgent({ prev: t, agentId: A, explicitSessionId: 'cs_a2', storedSession: storedByAgent[A]! }) },
    { name: `switchAgent(${B}, explicit cs_b2)`, run: t => switchAgent({ prev: t, agentId: B, explicitSessionId: 'cs_b2', storedSession: storedByAgent[B]! }) },
    { name: 'setSession(null)', run: t => setSession(t, null) },
    { name: 'setSession(own stored)', run: t => setSession(t, storedByAgent[t.agentId] ?? null) },
  ];

  it('任意 3 步操作序列后，会话都属于当前 agent', () => {
    let checked = 0;
    // 枚举所有长度 1..3 的序列（6 + 36 + 216 = 258 条）
    const walk = (state: ConversationTarget, depth: number, path: string[]) => {
      const owner = ownerOf(state.sessionId);
      if (owner !== null) {
        expect(
          owner,
          `路径 [${path.join(' → ')}] 产生了错配：agent=${state.agentId} session=${state.sessionId}`,
        ).toBe(state.agentId);
      }
      checked++;
      if (depth === 0) return;
      for (const op of ops) walk(op.run(state), depth - 1, [...path, op.name]);
    };
    walk(EMPTY_TARGET, 3, []);
    expect(checked).toBe(1 + 6 + 36 + 216);
  });
});
