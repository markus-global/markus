import { describe, expect, it } from 'vitest';
import { buildChatTurns, oneLinePrefix, turnIndexForMessage, TURN_ANSWER_MAX, TURN_QUESTION_MAX } from './chatTurns.ts';

const m = (id: string, sender: 'user' | 'agent', text = '') => ({ id, sender, text });

describe('buildChatTurns —— 轮次切分（一轮 = 一条用户消息 + 其后的 agent 回复）', () => {
  it('按 sender=user 切轮次：question=用户消息、answer=该轮 agent 回复', () => {
    const turns = buildChatTurns([
      m('u1', 'user', '第一个问题'),
      m('a1', 'agent', '回答一'),
      m('a2', 'agent', '回答一补充'),
      m('u2', 'user', '第二个问题'),
      m('a3', 'agent', '回答二'),
    ]);
    expect(turns.map(t => [t.index, t.anchorMessageId, t.question, t.answer])).toEqual([
      [0, 'u1', '第一个问题', '回答一 回答一补充'],
      [1, 'u2', '第二个问题', '回答二'],
    ]);
    expect(turns.map(t => [t.startIndex, t.endIndex])).toEqual([[0, 2], [3, 4]]);
  });

  it('开头没有用户消息的 agent 主动消息自成一轮，question 为空', () => {
    const turns = buildChatTurns([
      m('a0', 'agent', '欢迎回来'),
      m('u1', 'user', '你好'),
      m('a1', 'agent', '你好！'),
    ]);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ anchorMessageId: 'a0', question: '', answer: '欢迎回来' });
    expect(turns[1]).toMatchObject({ anchorMessageId: 'u1', question: '你好', answer: '你好！' });
  });

  it('空输入 / 只有空消息 → 空轮次表', () => {
    expect(buildChatTurns([])).toEqual([]);
    expect(buildChatTurns([m('u1', 'user', '   ')])).toHaveLength(1);
  });

  it('用户问题压成单行并截断（保留省略号）', () => {
    const long = 'a'.repeat(TURN_QUESTION_MAX + 30);
    const [t] = buildChatTurns([m('u1', 'user', `  第一行\n\n第二行  ${long}`)]);
    expect(t!.question.startsWith('第一行 第二行 ')).toBe(true);
    expect(t!.question).not.toContain('\n');
    expect(t!.question.endsWith('…')).toBe(true);
    expect(t!.question.length).toBeLessThanOrEqual(TURN_QUESTION_MAX + 1);
  });

  it('回答前缀有上限（界面再 line-clamp-3）', () => {
    const [t] = buildChatTurns([m('u1', 'user', 'q'), m('a1', 'agent', '答'.repeat(TURN_ANSWER_MAX + 50))]);
    expect(t!.answer.endsWith('…')).toBe(true);
    expect(t!.answer.length).toBeLessThanOrEqual(TURN_ANSWER_MAX + 1);
  });

  it('oneLinePrefix：空白压成一个空格', () => {
    expect(oneLinePrefix('a \n\t b', 20)).toBe('a b');
  });
});

describe('turnIndexForMessage —— 消息下标 → 轮次下标', () => {
  const turns = buildChatTurns([
    m('u1', 'user', 'q1'), m('a1', 'agent', 'r1'),
    m('u2', 'user', 'q2'), m('a2', 'agent', 'r2'), m('a3', 'agent', 'r2b'),
  ]);

  it('落入覆盖它的那一轮（含边界）', () => {
    expect(turnIndexForMessage(turns, 0)).toBe(0);
    expect(turnIndexForMessage(turns, 1)).toBe(0);
    expect(turnIndexForMessage(turns, 2)).toBe(1);
    expect(turnIndexForMessage(turns, 4)).toBe(1);
  });

  it('越界取首/尾；空表 → -1', () => {
    expect(turnIndexForMessage(turns, -5)).toBe(0);
    expect(turnIndexForMessage(turns, 99)).toBe(1);
    expect(turnIndexForMessage([], 0)).toBe(-1);
  });
});
