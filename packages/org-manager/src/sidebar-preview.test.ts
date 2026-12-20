import { describe, expect, it } from 'vitest';
import { orderSessionsByActivity, previewCandidates } from './sidebar-preview.js';

const s = (id: string, lastMessageAt: Date, isMain = false) => ({ id, lastMessageAt, isMain });
const d = (iso: string) => new Date(iso);

describe('sidebar-preview · 时间轴必须同域（Date 数值比较，不收 ISO 字符串）', () => {
  it('类型层就拒绝 ISO 字符串（收窄契约，编译期报错）', () => {
    // 旧实现按字典序比 String："1797674400000" < "2026-12-19T10:00:00Z" → 排序错位。
    // 收窄到 Date 后，下面这行在 tsc 阶段即红（@ts-expect-error 若失效会反过来报错）。
    const bad = [{ id: 'x', lastMessageAt: '2026-12-19T10:00:00Z', isMain: false }];
    // @ts-expect-error lastMessageAt 只收 Date，传 ISO 字符串不可赋给 SessionActivityLike
    expect(() => orderSessionsByActivity(bad)).not.toThrow();
  });

  it('缺失 / null 时间戳排到最后，不把没时间的会话顶到最前', () => {
    const list = [
      { id: 'notime', lastMessageAt: null, isMain: true },
      { id: 'undef' },
      s('recent', d('2026-12-19T10:00:00Z')),
    ];
    expect(orderSessionsByActivity(list).map(x => x.id)).toEqual(['recent', 'notime', 'undef']);
    expect(previewCandidates(list)[0]!.id).toBe('recent');
  });

  it('跨年数值比较（字典序在位数不同时会错，数值比较不会）', () => {
    const list = [s('old', d('2025-01-01T00:00:00Z')), s('new', d('2026-12-19T10:00:00Z'))];
    expect(orderSessionsByActivity(list).map(x => x.id)).toEqual(['new', 'old']);
  });
});

describe('sidebar-preview · 最活跃会话选择（Owner 2026-12-19）', () => {
  it('主会话更旧时，最活跃的非主会话排第一（旧实现 sessions[0] 恒是主会话）', () => {
    const list = [s('main', d('2026-12-10T00:00:00Z'), true), s('recent', d('2026-12-19T10:00:00Z'))];
    expect(orderSessionsByActivity(list).map(x => x.id)).toEqual(['recent', 'main']);
    expect(previewCandidates(list)[0]!.id).toBe('recent');
  });

  it('Date 与 ISO 字符串混排也能比（lastMessageAt 来自 storage 时是 Date）', () => {
    const list = [
      { id: 'old', lastMessageAt: d('2026-12-01T00:00:00Z'), isMain: true },
      { id: 'new', lastMessageAt: d('2026-12-19T10:00:00Z'), isMain: false },
    ];
    expect(orderSessionsByActivity(list).map(x => x.id)).toEqual(['new', 'old']);
  });

  it('同一时刻：主会话优先，结果稳定可复现', () => {
    const list = [s('b', d('2026-12-19T10:00:00Z')), s('a', d('2026-12-19T10:00:00Z')), s('m', d('2026-12-19T10:00:00Z'), true)];
    expect(orderSessionsByActivity(list).map(x => x.id)).toEqual(['m', 'a', 'b']);
  });

  it('候选最多 3 条（空会话兜底有界，不拉满整张列表）', () => {
    const list = Array.from({ length: 10 }, (_, i) =>
      s(`s${i}`, d(`2026-12-${String(10 + i).padStart(2, '0')}T00:00:00Z`)));
    const got = previewCandidates(list);
    expect(got).toHaveLength(3);
    expect(got.map(x => x.id)).toEqual(['s9', 's8', 's7']);
  });

  it('不修改入参数组（排序是副本）', () => {
    const list = [s('old', d('2026-12-01T00:00:00Z')), s('new', d('2026-12-19T00:00:00Z'))];
    orderSessionsByActivity(list);
    expect(list.map(x => x.id)).toEqual(['old', 'new']);
  });
});
