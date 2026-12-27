import { describe, it, expect } from 'vitest';
import { roundIconKind } from './roundIcon.ts';

describe('roundIconKind — 工作轮次状态图标', () => {
  it('completed / execution_finished → check-circle', () => {
    expect(roundIconKind('completed', null, [])).toBe('check-circle');
    expect(roundIconKind('execution_finished', null, [])).toBe('check-circle');
  });

  it('failed → x-circle', () => {
    expect(roundIconKind('failed', '2026-01-01T10:00:00Z', [])).toBe('x-circle');
  });

  it('cancelled 且无评审紧随 → ban（真取消）', () => {
    expect(roundIconKind('cancelled', '2026-01-01T10:00:00Z', [])).toBe('ban');
    // 一小时后才排队的评审不属于本轮移交。
    expect(roundIconKind('cancelled', '2026-01-01T10:00:00Z', ['2026-01-01T11:00:00Z'])).toBe('ban');
  });

  // 关键回归（Owner 12-27）：轮次末条日志后 1 分钟内排队评审 ⇒ 移交评审，不是取消。
  it('cancelled 且评审在本轮结束后 1 分钟内排队 → arrow-right（移交评审）', () => {
    expect(roundIconKind('cancelled', '2026-01-01T10:00:00Z', ['2026-01-01T10:00:30Z'])).toBe('arrow-right');
    // 边界：恰好 60s 容忍内
    expect(roundIconKind('cancelled', '2026-01-01T10:00:00Z', ['2026-01-01T10:01:00Z'])).toBe('arrow-right');
  });

  it('cancelled 但评审排队早于本轮结束（上一轮的评审）→ ban', () => {
    expect(roundIconKind('cancelled', '2026-01-01T10:05:00Z', ['2026-01-01T09:00:00Z'])).toBe('ban');
  });

  it('cancelled 且评审排队晚于本轮结束 1 分钟以上 → ban（不属于本轮移交）', () => {
    expect(roundIconKind('cancelled', '2026-01-01T10:00:00Z', ['2026-01-01T10:01:01Z'])).toBe('ban');
  });

  it('cancelled 且 lastAt 缺失/非法 → ban（不误判移交）', () => {
    expect(roundIconKind('cancelled', null, ['2026-01-01T10:00:30Z'])).toBe('ban');
    expect(roundIconKind('cancelled', 'not-a-date', ['2026-01-01T10:00:30Z'])).toBe('ban');
  });

  it('cancelled 且评审排队时刻非法 → 忽略该条', () => {
    expect(roundIconKind('cancelled', '2026-01-01T10:00:00Z', ['bad', '2026-01-01T10:00:30Z'])).toBe('arrow-right');
    expect(roundIconKind('cancelled', '2026-01-01T10:00:00Z', ['bad'])).toBe('ban');
  });

  it('其它状态（在跑）→ refresh', () => {
    expect(roundIconKind('in_progress', null, [])).toBe('refresh');
  });
});