import { describe, expect, it } from 'vitest';
import { indexChannelThreads, foldChannelThreads } from './channelThreads.ts';

type M = { id: string; replyToId?: string };
const m = (id: string, replyToId?: string): M => (replyToId ? { id, replyToId } : { id });

describe('indexChannelThreads', () => {
  it('没有回复时索引为空（不是把每条都当根登记）', () => {
    const { rootOfReply, repliesOfRoot } = indexChannelThreads([m('a'), m('b')]);
    expect(rootOfReply.size).toBe(0);
    expect(repliesOfRoot.size).toBe(0);
  });

  it('根在本页的回复被登记到该根，保持输入顺序', () => {
    const { repliesOfRoot } = indexChannelThreads([m('root'), m('r1', 'root'), m('r2', 'root')]);
    expect(repliesOfRoot.get('root')).toEqual(['r1', 'r2']);
  });

  it('根不在本页 → 孤儿回复不进索引（保持可见，绝不丢）', () => {
    const { rootOfReply } = indexChannelThreads([m('r1', 'ghost-root')]);
    expect(rootOfReply.has('r1')).toBe(false);
  });

  it('回复的回复上溯到顶层根', () => {
    // root ← r1 ← r2（r2 回复 r1）
    const idx = indexChannelThreads([m('root'), m('r1', 'root'), m('r2', 'r1')]);
    expect(idx.rootOfReply.get('r1')).toBe('root');
    expect(idx.rootOfReply.get('r2')).toBe('root');
    expect(idx.repliesOfRoot.get('root')).toEqual(['r1', 'r2']);
  });

  it('自我回复（replyToId === id）被忽略', () => {
    const { rootOfReply } = indexChannelThreads([m('x', 'x')]);
    expect(rootOfReply.has('x')).toBe(false);
  });

  it('环 a→b→a 不无限循环', () => {
    // a 回复 b，b 回复 a：两者互为父，resolveRoot 必须终止
    const idx = indexChannelThreads([m('a', 'b'), m('b', 'a')]);
    // 两条互为根的两端之一：至少不抛、有限
    expect(idx.rootOfReply.size).toBeLessThanOrEqual(2);
  });
});

describe('foldChannelThreads — 折叠不丢消息', () => {
  const list: M[] = [m('root'), m('other'), m('r1', 'root'), m('r2', 'root')];

  it('默认折叠：根与无关消息保留，回复移出，根上带计数', () => {
    const { rows, threadMeta } = foldChannelThreads(list, new Set());
    expect(rows.map(r => r.id)).toEqual(['root', 'other']);
    expect(threadMeta.get('root')).toEqual({ replyCount: 2, collapsed: true });
  });

  it('展开后：回复按原始顺序回到列表，根上 collapsed=false', () => {
    const { rows, threadMeta } = foldChannelThreads(list, new Set(['root']));
    expect(rows.map(r => r.id)).toEqual(['root', 'other', 'r1', 'r2']);
    expect(threadMeta.get('root')).toEqual({ replyCount: 2, collapsed: false });
  });

  it('不丢消息：折叠后被隐藏的回复 === 各折叠根的 replyCount 之和', () => {
    const { rows, threadMeta } = foldChannelThreads(list, new Set());
    const shown = new Set(rows.map(r => r.id));
    const hidden = list.filter(x => !shown.has(x.id));
    let counted = 0;
    for (const meta of threadMeta.values()) if (meta.collapsed) counted += meta.replyCount;
    expect(hidden.length).toBe(counted);
    // 且每条被隐藏的消息都确实是某折叠根的回复
    for (const h of hidden) expect(h.replyToId === 'root').toBe(true);
  });

  it('孤儿回复（根不在本页）永远可见，即使没有任何根被展开', () => {
    const orphan: M[] = [m('x'), m('orphan', 'not-here')];
    const { rows, threadMeta } = foldChannelThreads(orphan, new Set());
    expect(rows.map(r => r.id)).toEqual(['x', 'orphan']);
    expect(threadMeta.size).toBe(0);
  });

  it('没有任何回复时，输出与输入逐条相等（典型数据零行为变化）', () => {
    const plain = [m('a'), m('b'), m('c')];
    const { rows, threadMeta } = foldChannelThreads(plain, new Set());
    expect(rows).toEqual(plain);
    expect(threadMeta.size).toBe(0);
  });
});
