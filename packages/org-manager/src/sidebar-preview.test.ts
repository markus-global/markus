import { describe, expect, it } from 'vitest';
import { orderSessionsByActivity, previewCandidates } from './sidebar-preview.js';

const s = (id: string, lastMessageAt: string, isMain = false) => ({ id, lastMessageAt, isMain });

describe('sidebar-preview · 最活跃会话选择（Owner 2026-12-19）', () => {
  it('主会话更旧时，最活跃的非主会话排第一（旧实现 sessions[0] 恒是主会话）', () => {
    const list = [s('main', '2026-12-10T00:00:00Z', true), s('recent', '2026-12-19T10:00:00Z')];
    expect(orderSessionsByActivity(list).map(x => x.id)).toEqual(['recent', 'main']);
    expect(previewCandidates(list)[0]!.id).toBe('recent');
  });

  it('Date 与 ISO 字符串混排也能比（lastMessageAt 来自 storage 时是 Date）', () => {
    const list = [
      { id: 'old', lastMessageAt: new Date('2026-12-01T00:00:00Z'), isMain: true },
      { id: 'new', lastMessageAt: new Date('2026-12-19T10:00:00Z'), isMain: false },
    ];
    expect(orderSessionsByActivity(list).map(x => x.id)).toEqual(['new', 'old']);
  });

  it('同一时刻：主会话优先，结果稳定可复现', () => {
    const list = [s('b', '2026-12-19T10:00:00Z'), s('a', '2026-12-19T10:00:00Z'), s('m', '2026-12-19T10:00:00Z', true)];
    expect(orderSessionsByActivity(list).map(x => x.id)).toEqual(['m', 'a', 'b']);
  });

  it('候选最多 3 条（空会话兜底有界，不拉满整张列表）', () => {
    const list = Array.from({ length: 10 }, (_, i) =>
      s(`s${i}`, `2026-12-${String(10 + i).padStart(2, '0')}T00:00:00Z`));
    const got = previewCandidates(list);
    expect(got).toHaveLength(3);
    expect(got.map(x => x.id)).toEqual(['s9', 's8', 's7']);
  });

  it('不修改入参数组（排序是副本）', () => {
    const list = [s('old', '2026-12-01T00:00:00Z'), s('new', '2026-12-19T00:00:00Z')];
    orderSessionsByActivity(list);
    expect(list.map(x => x.id)).toEqual(['old', 'new']);
  });
});
