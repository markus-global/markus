/**
 * boardMerge 单测：身份保持合并 + 列表签名保持。
 * 断言的是**对象引用**复用（memo 生效的前提），不是深比较。
 */
import { describe, it, expect } from 'vitest';
import { mergeBoardPreservingIdentity, preserveListIdentity, rowSignature } from './boardMerge.ts';

describe('mergeBoardPreservingIdentity', () => {
  it('id+updatedAt 未变的行复用旧对象引用', () => {
    const oldRow = { id: 't1', updatedAt: '2026-12-26T00:00:00Z', title: 'old' };
    const prev = { kanban: [oldRow] };
    // 服务器重拉：同 id 同 updatedAt，但 title 字段对象是新的（JSON.parse 产物）
    const next = { kanban: [{ id: 't1', updatedAt: '2026-12-26T00:00:00Z', title: 'old' }] };
    const merged = mergeBoardPreservingIdentity(prev, next);
    expect(merged.kanban[0]).toBe(oldRow); // 引用同一
  });

  it('updatedAt 变了的行取新对象', () => {
    const oldRow = { id: 't1', updatedAt: '2026-12-26T00:00:00Z' };
    const newRow = { id: 't1', updatedAt: '2026-12-26T01:00:00Z' };
    const merged = mergeBoardPreservingIdentity({ kanban: [oldRow] }, { kanban: [newRow] });
    expect(merged.kanban[0]).toBe(newRow);
    expect(merged.kanban[0]).not.toBe(oldRow);
  });

  it('新增行取服务器对象；消失行被移除（桶形状跟随服务器）', () => {
    const kept = { id: 't1', updatedAt: 'u1' };
    const added = { id: 't2', updatedAt: 'u2' };
    const merged = mergeBoardPreservingIdentity({ kanban: [kept] }, { kanban: [kept, added] });
    expect(merged.kanban).toHaveLength(2);
    expect(merged.kanban[0]).toBe(kept);
    expect(merged.kanban[1]).toBe(added);
    const gone = mergeBoardPreservingIdentity({ kanban: [kept, added] }, { kanban: [kept] });
    expect(gone.kanban).toHaveLength(1);
  });

  it('桶新增/消失跟随 next', () => {
    const merged = mergeBoardPreservingIdentity(
      { kanban: [{ id: 't1', updatedAt: 'u1' }] },
      { kanban: [], dag: [{ id: 't2', updatedAt: 'u2' }] },
    );
    expect(merged.kanban).toEqual([]);
    expect(merged.dag).toHaveLength(1);
  });

  it('跨桶移动的行（status 变更）在旧桶找不到 ⇒ 取新对象', () => {
    const row = { id: 't1', updatedAt: 'u2', status: 'review' };
    const merged = mergeBoardPreservingIdentity(
      { in_progress: [{ id: 't1', updatedAt: 'u1', status: 'in_progress' }] },
      { review: [row] },
    );
    expect(merged.review[0]).toBe(row);
  });
});

describe('preserveListIdentity', () => {
  it('签名全同 ⇒ 保留旧数组引用', () => {
    const prev = [{ id: 'a', status: 'idle' }, { id: 'b', status: 'idle' }];
    const next = [{ id: 'a', status: 'idle' }, { id: 'b', status: 'idle' }];
    const sig = (r: { id: string; status: string }) => `${r.id}|${r.status}`;
    expect(preserveListIdentity(prev, next, sig)).toBe(prev);
  });

  it('任一签名不同 ⇒ 取新数组', () => {
    const prev = [{ id: 'a', status: 'idle' }];
    const next = [{ id: 'a', status: 'working' }];
    const sig = (r: { id: string; status: string }) => `${r.id}|${r.status}`;
    expect(preserveListIdentity(prev, next, sig)).toBe(next);
  });

  it('长度不同 ⇒ 取新数组', () => {
    const prev = [{ id: 'a' }];
    const next = [{ id: 'a' }, { id: 'b' }];
    expect(preserveListIdentity(prev, next, r => r.id)).toBe(next);
  });
});

describe('rowSignature', () => {
  it('id + updatedAt 拼接；缺 updatedAt 用空串', () => {
    expect(rowSignature({ id: 't1', updatedAt: 'u1' })).toBe('t1|u1');
    expect(rowSignature({ id: 't1' })).toBe('t1|');
  });
});