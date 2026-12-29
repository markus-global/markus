import { describe, it, expect } from 'vitest';
import { noticeBadgeText } from './attentionCount.ts';

describe('noticeBadgeText — 侧栏「概览」角标显示具体数字（Owner 2026-12-29：不要 9+）', () => {
  it('never abbreviates: 9 / 10 / 99 / 100 / 1234 all render the exact number', () => {
    expect(noticeBadgeText(0)).toBe('0');
    expect(noticeBadgeText(9)).toBe('9');
    expect(noticeBadgeText(10)).toBe('10');
    expect(noticeBadgeText(99)).toBe('99');
    expect(noticeBadgeText(100)).toBe('100');
    expect(noticeBadgeText(1234)).toBe('1234');
    for (const n of [1, 9, 10, 99, 100, 1234]) {
      expect(noticeBadgeText(n)).not.toContain('+');
    }
  });

  it('normalizes weird input', () => {
    expect(noticeBadgeText(-3)).toBe('0');
    expect(noticeBadgeText(12.7)).toBe('12');
  });
});
