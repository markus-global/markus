import { describe, expect, it } from 'vitest';
import type { ChatMsg } from '../pages/ChatHelpers.ts';
import { insertMsgOrdered, insertionIndex, msgClock } from './messageOrder.ts';

/**
 * 消息插入顺序（W42-4）：**本机时钟铸的时间戳绝不与服务端时间戳做全序比较**。
 *
 * 乐观气泡的 `rawCreatedAt` 来自 `new Date()`（本机时钟），DB/WS 行来自服务端。
 * 只要本机时钟与服务器有偏差（几秒就够），按时间全序插入就会把乐观行塞到
 * 服务端行之间 / 之上（用户消息出现在自己上一条回复之前）。
 *
 * 规则（本文件的唯一事实源）：
 *   · 服务端行（server 段）之间按 `rawCreatedAt` 排序；
 *   · 乐观行（`optimistic: true`，本机时钟）**永不**按时间插入 —— 一律排在
 *     服务端段之后的本地尾段，本地行之间保持到达顺序；
 *   · 服务端行不得跨过本地尾段（插在服务端段内，本地尾段仍然在后）。
 */

function m(id: string, sender: 'user' | 'agent', rawCreatedAt?: string, extra: Partial<ChatMsg> = {}): ChatMsg {
  return {
    id,
    sender,
    text: id,
    time: '12:00',
    ...(rawCreatedAt ? { rawCreatedAt } : {}),
    ...extra,
  } as ChatMsg;
}

const optimistic = (id: string, sender: 'user' | 'agent', rawCreatedAt?: string): ChatMsg =>
  m(id, sender, rawCreatedAt, { optimistic: true } as Partial<ChatMsg>);

describe('messageOrder — 时钟域分类', () => {
  it('显式 optimistic 标记 = 本地时钟域；其余 = 服务端时钟域', () => {
    expect(msgClock(optimistic('u1', 'user', 'x'))).toBe('local');
    expect(msgClock(m('u2', 'user', 'x'))).toBe('server');
    expect(msgClock(m('a1', 'agent'))).toBe('server');
  });
});

describe('messageOrder — 服务端段内部排序不变', () => {
  it('服务端行按 rawCreatedAt 插入正确位置', () => {
    const out = [m('u1', 'user', '2026-12-07T10:00:00.000Z'), m('a1', 'agent', '2026-12-07T10:02:00.000Z')];
    const next = insertMsgOrdered(out, m('n1', 'agent', '2026-12-07T10:01:00.000Z'));
    expect(next.map(x => x.id)).toEqual(['u1', 'n1', 'a1']);
  });

  it('幂等：相同 id 不重复插入', () => {
    const out = [m('u1', 'user', '2026-12-07T10:00:00.000Z')];
    expect(insertMsgOrdered(out, m('u1', 'user', '2026-12-07T10:00:00.000Z'))).toBe(out);
  });

  it('无 rawCreatedAt 的服务端行追加到末尾', () => {
    const out = [m('u1', 'user', '2026-12-07T10:00:00.000Z')];
    expect(insertMsgOrdered(out, m('n1', 'agent')).map(x => x.id)).toEqual(['u1', 'n1']);
  });
});

describe('messageOrder — 乐观行不参与服务端时间全序（时钟偏移 / 同刻 / 乱序）', () => {
  it('本机时钟落后 1 小时：乐观行绝不被插到服务端行之间', () => {
    const out = [m('u1', 'user', '2026-12-07T10:00:00.000Z'), m('a1', 'agent', '2026-12-07T10:01:00.000Z')];
    // 本机时钟慢 1 小时 → 乐观行时间戳看起来「更早」
    const next = insertMsgOrdered(out, optimistic('u2', 'user', '2026-12-07T09:00:00.000Z'));
    expect(next.map(x => x.id)).toEqual(['u1', 'a1', 'u2']);
  });

  it('本机时钟领先 1 小时：乐观行同样留在本地尾段（不会挤到最前）', () => {
    const out = [m('u1', 'user', '2026-12-07T10:00:00.000Z')];
    const next = insertMsgOrdered(out, optimistic('u2', 'user', '2026-12-07T11:00:00.000Z'));
    expect(next.map(x => x.id)).toEqual(['u1', 'u2']);
  });

  it('同刻：乐观行与服务端行时间戳相同也按尾段落位', () => {
    const out = [m('u1', 'user', '2026-12-07T10:00:00.000Z')];
    const next = insertMsgOrdered(out, optimistic('u2', 'user', '2026-12-07T10:00:00.000Z'));
    expect(next.map(x => x.id)).toEqual(['u1', 'u2']);
  });

  it('乱序到达：本地行之间只认到达顺序，不按本机时间重排', () => {
    let out: ChatMsg[] = [];
    out = insertMsgOrdered(out, optimistic('u_late', 'user', '2026-12-07T10:05:00.000Z'));
    out = insertMsgOrdered(out, optimistic('u_early', 'user', '2026-12-07T10:01:00.000Z'));
    expect(out.map(x => x.id)).toEqual(['u_late', 'u_early']);
  });

  it('服务端行不得跨越本地尾段：新到的服务端行插在服务端段内', () => {
    const out = [
      m('u1', 'user', '2026-12-07T10:00:00.000Z'),
      optimistic('u2', 'user', '2026-12-07T10:05:00.000Z'),
    ];
    const next = insertMsgOrdered(out, m('n1', 'agent', '2026-12-07T10:02:00.000Z'));
    expect(next.map(x => x.id)).toEqual(['u1', 'n1', 'u2']);
  });

  it('insertionIndex 与服务端段边界一致（不越本地尾段）', () => {
    const out = [
      m('u1', 'user', '2026-12-07T10:00:00.000Z'),
      m('a1', 'agent', '2026-12-07T10:03:00.000Z'),
      optimistic('u2', 'user', '2026-12-07T10:01:00.000Z'),
    ];
    // 比 a1 更早的服务端行 → 落在服务端段内（u1 与 a1 之间），绝不落到本地行之后
    expect(insertionIndex(out, m('n1', 'agent', '2026-12-07T10:02:00.000Z'))).toBe(1);
    // 比所有服务端行都晚的服务端行 → 服务端段末尾（本地尾段之首）
    expect(insertionIndex(out, m('n2', 'agent', '2026-12-07T10:09:00.000Z'))).toBe(2);
    // 乐观行永远末尾
    expect(insertionIndex(out, optimistic('u3', 'user', '2026-12-07T09:00:00.000Z'))).toBe(3);
  });
});
