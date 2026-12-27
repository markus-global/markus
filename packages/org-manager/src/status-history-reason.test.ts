import { describe, expect, it } from 'vitest';
import { backfillLegacyBlockedReason, type StatusHistoryRowLike } from './status-history-reason.js';

const row = (over: Partial<StatusHistoryRowLike> = {}): StatusHistoryRowLike => ({
  toStatus: 'in_progress',
  reason: null,
  blockedReason: null,
  ...over,
});

describe('backfillLegacyBlockedReason', () => {
  it('deps：退出原因是依赖引擎文案 → 等待依赖', () => {
    const rows = [
      row({ toStatus: 'blocked', reason: 'Approved' }),
      row({ toStatus: 'in_progress', reason: 'Dependency satisfied: all blockers resolved (tsk_x=completed); evaluated at 2026-12-26T20:03:54.444Z' }),
    ];
    backfillLegacyBlockedReason(rows, 'completed', null);
    expect(rows[0]!.blockedReason).toBe('deps');
  });

  it('deps：Dependency recovered 开头同样算依赖', () => {
    const rows = [
      row({ toStatus: 'blocked' }),
      row({ toStatus: 'in_progress', reason: 'Dependency recovered: all blockers resolved (tsk_x) after this task was blocked' }),
    ];
    backfillLegacyBlockedReason(rows, 'in_progress', null);
    expect(rows[0]!.blockedReason).toBe('deps');
  });

  it('workflow：退出原因以 Workflow 开头 → 流程暂停', () => {
    const rows = [
      row({ toStatus: 'blocked' }),
      row({ toStatus: 'in_progress', reason: 'Workflow auto-retry 1/2' }),
    ];
    backfillLegacyBlockedReason(rows, 'in_progress', null);
    expect(rows[0]!.blockedReason).toBe('workflow');
  });

  it('hold：其余退出原因（或无下一行）→ 已挂起（写入口的默认值）', () => {
    const rows = [
      row({ toStatus: 'blocked' }),
      row({ toStatus: 'in_progress', reason: 'Resumed by owner' }),
    ];
    backfillLegacyBlockedReason(rows, 'in_progress', null);
    expect(rows[0]!.blockedReason).toBe('hold');

    const trailing = [row({ toStatus: 'blocked' })];
    backfillLegacyBlockedReason(trailing, 'blocked', null);
    expect(trailing[0]!.blockedReason).toBe('hold');
  });

  it('末行 = 当前状态：实体仍 blocked 时实体列是事实，覆盖推断', () => {
    const rows = [
      row({ toStatus: 'blocked', reason: 'Resumed later' }),
      row({ toStatus: 'in_progress' }),
      row({ toStatus: 'blocked' }),
    ];
    backfillLegacyBlockedReason(rows, 'blocked', 'deps');
    expect(rows[2]!.blockedReason).toBe('deps');
    expect(rows[0]!.blockedReason).toBe('hold');
  });

  it('已有缘由的行不被推断覆盖', () => {
    const rows = [
      row({ toStatus: 'blocked', blockedReason: 'workflow' }),
      row({ toStatus: 'in_progress', reason: 'Dependency satisfied: x' }),
    ];
    backfillLegacyBlockedReason(rows, 'in_progress', null);
    expect(rows[0]!.blockedReason).toBe('workflow');
  });

  it('非 blocked 行不碰', () => {
    const rows = [row({ toStatus: 'completed' })];
    backfillLegacyBlockedReason(rows, 'completed', null);
    expect(rows[0]!.blockedReason).toBeNull();
  });
});