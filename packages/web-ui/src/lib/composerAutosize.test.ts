/**
 * 锁住 composer 自增高的两条判据（Owner 2026-12-10 报障）。
 *
 * 核心回归在 `applyComposerAutosize` 第二条用例：同样的内容高度再算一次，
 * DOM 里必须仍然是**显式 px**。旧实现在这种情况下把 `height:'auto'` 留在元素上，
 * textarea 于是缩回 rows 初始高度 —— 用户看到「闪一下正确高度又缩回去」。
 */
import { describe, expect, it } from 'vitest';
import {
  COMPOSER_MIN_HEIGHT,
  applyComposerAutosize,
  composerMinHeight,
  planComposerHeight,
} from './composerAutosize.ts';

const fakeEl = (scrollHeight: number) => ({
  scrollHeight,
  style: { height: '', overflowY: '' },
});

describe('planComposerHeight', () => {
  it('内容不足时抬到该形态的最小高度', () => {
    expect(planComposerHeight({ scrollHeight: 20, compact: true, maxHeight: 200 })).toEqual({
      height: COMPOSER_MIN_HEIGHT.compact,
      overflowY: 'hidden',
    });
    expect(planComposerHeight({ scrollHeight: 20, compact: false, maxHeight: 200 })).toEqual({
      height: COMPOSER_MIN_HEIGHT.roomy,
      overflowY: 'hidden',
    });
  });

  it('内容在区间内时取实测高度', () => {
    expect(planComposerHeight({ scrollHeight: 96, compact: true, maxHeight: 200 })).toEqual({
      height: 96,
      overflowY: 'hidden',
    });
  });

  it('撑到上限时封顶并改为可滚动', () => {
    expect(planComposerHeight({ scrollHeight: 999, compact: true, maxHeight: 200 })).toEqual({
      height: 200,
      overflowY: 'auto',
    });
  });

  it('恰好等于上限即进入滚动（>= 而不是 >）', () => {
    expect(planComposerHeight({ scrollHeight: 200, compact: true, maxHeight: 200 }).overflowY).toBe('auto');
  });
});

describe('applyComposerAutosize', () => {
  it('把实测高度写成显式 px', () => {
    const el = fakeEl(96);
    expect(applyComposerAutosize(el, { compact: true, maxHeight: 200 })).toBe(96);
    expect(el.style.height).toBe('96px');
  });

  it('重复测量同一高度后，DOM 上必须仍是 px —— 绝不能留在 auto', () => {
    const el = fakeEl(96);
    applyComposerAutosize(el, { compact: true, maxHeight: 200 });
    applyComposerAutosize(el, { compact: true, maxHeight: 200 });
    // 旧实现这里会是 'auto' ⇒ textarea 缩回初始高度（本次修复的原始症状）
    expect(el.style.height).toBe('96px');
  });

  it('内容变短后高度跟着回落，但仍由显式 px 决定', () => {
    const el = fakeEl(96);
    applyComposerAutosize(el, { compact: true, maxHeight: 200 });
    el.scrollHeight = 40;
    applyComposerAutosize(el, { compact: true, maxHeight: 200 });
    expect(el.style.height).toBe('40px');
  });

  it('溢出策略随高度上限切换', () => {
    const el = fakeEl(96);
    applyComposerAutosize(el, { compact: true, maxHeight: 200 });
    expect(el.style.overflowY).toBe('hidden');
    el.scrollHeight = 400;
    applyComposerAutosize(el, { compact: true, maxHeight: 200 });
    expect(el.style.overflowY).toBe('auto');
    expect(el.style.height).toBe('200px');
  });
});

describe('composerMinHeight', () => {
  it('两种形态各自的最小高度', () => {
    expect(composerMinHeight(true)).toBe(36);
    expect(composerMinHeight(false)).toBe(52);
  });
});
