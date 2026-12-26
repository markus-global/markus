import { describe, it, expect } from 'vitest';
import { resolveHistoryRewriteBlock } from '../src/rewrite-block.js';

describe('resolveHistoryRewriteBlock', () => {
  it('keeps the calibrated 100-message block for the 262k default window', () => {
    expect(resolveHistoryRewriteBlock(262_144, 32_768)).toBe(100);
  });

  it('scales up with a larger token budget instead of staying at 100 messages', () => {
    expect(resolveHistoryRewriteBlock(1_000_000, 32_768)).toBe(488);
    expect(resolveHistoryRewriteBlock(1_000_000, 32_768)).toBeGreaterThan(
      resolveHistoryRewriteBlock(262_144, 32_768),
    );
  });

  it('never goes below the old 100-message floor on small windows', () => {
    expect(resolveHistoryRewriteBlock(128_000, 32_768)).toBe(100);
    expect(resolveHistoryRewriteBlock(32_000, 8_000)).toBe(100);
  });

  it('caps very large windows', () => {
    expect(resolveHistoryRewriteBlock(10_000_000, 32_768)).toBe(1_000);
  });
});
