/**
 * boardDelta 单测：契约 §5 决策表逐行 + §4 行语义。
 * 断言的是**对象引用**复用（memo 生效的前提）与桶归属，不是深比较。
 */
import { describe, it, expect } from 'vitest';
import { applyTaskBoardDelta, decideDeltaAction, DEFAULT_BOARD_ORG_ID } from './boardDelta.ts';

const local = { epoch: 'e1', seq: 42 };

describe('decideDeltaAction（契约 §5 决策表）', () => {
  it('没有本地板面（rev=null）→ ignore', () => {
    expect(decideDeltaAction(null, DEFAULT_BOARD_ORG_ID, { epoch: 'e1', seq: 43, orgId: 'default' })).toBe('ignore');
  });

  it('orgId 不匹配 → ignore（不推本地 seq）', () => {
    expect(decideDeltaAction(local, 'default', { epoch: 'e1', seq: 43, orgId: 'other' })).toBe('ignore');
  });

  it('epoch 变化（服务端重启）→ resync', () => {
    expect(decideDeltaAction(local, 'default', { epoch: 'e2', seq: 43, orgId: 'default' })).toBe('resync');
  });

  it('seq <= 本地 seq → ignore（本地快照已包含）', () => {
    expect(decideDeltaAction(local, 'default', { epoch: 'e1', seq: 42, orgId: 'default' })).toBe('ignore');
    expect(decideDeltaAction(local, 'default', { epoch: 'e1', seq: 41, orgId: 'default' })).toBe('ignore');
  });

  it('seq = 本地+1 且 resync=true → resync', () => {
    expect(decideDeltaAction(local, 'default', { epoch: 'e1', seq: 43, orgId: 'default', resync: true })).toBe('resync');
  });

  it('seq = 本地+1 普通 delta → apply', () => {
    expect(decideDeltaAction(local, 'default', { epoch: 'e1', seq: 43, orgId: 'default' })).toBe('apply');
  });

  it('seq > 本地+1（缺口）→ resync', () => {
    expect(decideDeltaAction(local, 'default', { epoch: 'e1', seq: 45, orgId: 'default' })).toBe('resync');
  });
});

describe('applyTaskBoardDelta（契约 §4 行语义）', () => {
  const row = (id: string, status: string, updatedAt: string) => ({ id, status, updatedAt });

  it('removals 先于 upserts：被移除行消失，新行入对应桶', () => {
    const board = { pending: [row('t1', 'pending', 'u1')], completed: [row('t2', 'completed', 'u2')] };
    const next = applyTaskBoardDelta(board, [row('t3', 'pending', 'u3')], ['t2']);
    expect(next.pending.map(r => r.id)).toEqual(['t1', 't3']);
    expect(next.completed).toEqual([]);
  });

  it('状态迁移 = 从所有桶摘掉旧行、插进新桶（不是删除）', () => {
    const old = row('t1', 'pending', 'u1');
    const board = { pending: [old], review: [row('t9', 'review', 'u9')] };
    const moved = row('t1', 'review', 'u2');
    const next = applyTaskBoardDelta(board, [moved], []);
    expect(next.pending.map(r => r.id)).toEqual([]);
    expect(next.review.map(r => r.id)).toEqual(['t9', 't1']);
  });

  it('未触及的行复用对象引用（memo 卡片跳过重渲）', () => {
    const kept = row('t1', 'pending', 'u1');
    const board = { pending: [kept], review: [row('t9', 'review', 'u9')] };
    const next = applyTaskBoardDelta(board, [row('t2', 'pending', 'u2')], []);
    expect(next.pending[0]).toBe(kept); // 引用同一
    expect(next.review[0]).toBe(board.review[0]);
  });

  it('upsert 同 id 跨桶移动：旧桶里的行被摘掉', () => {
    const stale = row('t1', 'pending', 'u1');
    const board = { pending: [stale] };
    const next = applyTaskBoardDelta(board, [row('t1', 'blocked', 'u2')], []);
    expect(next.pending).toEqual([]);
    expect(next.blocked.map(r => r.id)).toEqual(['t1']);
  });

  it('新桶自动创建；输入 board 不被原地修改', () => {
    const board: Record<string, Array<{ id: string; status: string; updatedAt: string }>> = { pending: [row('t1', 'pending', 'u1')] };
    const next = applyTaskBoardDelta(board, [row('t2', 'dag', 'u2')], []);
    expect(next.dag.map(r => r.id)).toEqual(['t2']);
    expect(board.dag).toBeUndefined();
    expect(board.pending).toHaveLength(1);
  });

  it('空 upserts + 空 removals（resync 形态）→ 板面不变', () => {
    const board = { pending: [row('t1', 'pending', 'u1')] };
    const next = applyTaskBoardDelta(board, [], []);
    expect(next.pending[0]).toBe(board.pending[0]);
  });
});