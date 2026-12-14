import { describe, it, expect, vi } from 'vitest';
import { createA2ATools, type A2AContext } from '../src/tools/a2a.js';

function makeCtx(overrides: Partial<A2AContext> = {}): A2AContext {
  return {
    selfId: 'agt_self',
    selfName: 'Self',
    sendGroupMessage: vi.fn(async () => 'sent'),
    ...overrides,
  } as unknown as A2AContext;
}

const tool = (c: A2AContext) => {
  const t = createA2ATools(c).find((x) => x.name === 'agent_send_group_message');
  if (!t) throw new Error('agent_send_group_message tool missing');
  return t;
};

describe('agent_send_group_message 参数校验（2026-12-11 裸 TypeError 事故回归）', () => {
  it('传 content 而非 message：错误必须点名 message 并给出 hint，不得出现裸 TypeError', async () => {
    const out = JSON.parse(
      await tool(makeCtx()).execute({ channel_key: 'group:t1', content: 'hi' }),
    );
    expect(out.status).toBe('error');
    expect(out.missing).toContain('message');
    expect(out.provided).toContain('content');
    expect(String(out.hint)).toContain('message');
    expect(String(out.error)).not.toContain('Cannot read properties of undefined');
  });

  it('缺 channel_key：点名 channel_key，且不调用发送', async () => {
    const send = vi.fn(async () => 'sent');
    const out = JSON.parse(
      await tool(makeCtx({ sendGroupMessage: send })).execute({ message: 'hi' }),
    );
    expect(out.status).toBe('error');
    expect(out.missing).toContain('channel_key');
    expect(send).not.toHaveBeenCalled();
  });

  it('空字符串 channel_key 视为缺参（不让空串流到下游）', async () => {
    const out = JSON.parse(
      await tool(makeCtx()).execute({ channel_key: '   ', message: 'hi' }),
    );
    expect(out.status).toBe('error');
    expect(out.missing).toContain('channel_key');
  });

  it('正常参数照常发送且透传 reply_to_message_id', async () => {
    const send = vi.fn(async () => 'sent');
    const out = JSON.parse(
      await tool(makeCtx({ sendGroupMessage: send })).execute({
        channel_key: 'group:t1',
        message: 'hi',
        reply_to_message_id: 'msg_9',
      }),
    );
    expect(out.status).toBe('sent');
    expect(send).toHaveBeenCalledWith('group:t1', 'hi', 'agt_self', 'Self', 'msg_9', undefined, undefined);
  });
});
