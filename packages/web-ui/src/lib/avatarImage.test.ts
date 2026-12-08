/**
 * Lock the avatar upload policy — the numbers users actually feel.
 *
 * 回归要点（Owner 2026-12-08：「为什么设置 agent 头像大小不能超过 2MB」）：
 * 旧代码在 `Avatar.tsx` 里写死 2MB 直接拒，而服务端能收 10MB decoded / 10MB
 * body。这张表把「不会再有 2MB 这道墙」锁成断言：一张 3MB 的正常照片必须
 * 走降采样而不是被拒。
 */
import { describe, expect, it } from 'vitest';
import {
  AVATAR_DOWNSCALE_OVER_BYTES,
  AVATAR_MAX_EDGE,
  AVATAR_MAX_SOURCE_BYTES,
  fitWithin,
  planAvatarUpload,
} from './avatarImage.ts';

describe('fitWithin', () => {
  it('keeps images already inside the edge, without upscaling', () => {
    expect(fitWithin(128, 64)).toEqual({ width: 128, height: 64 });
    expect(fitWithin(AVATAR_MAX_EDGE, AVATAR_MAX_EDGE)).toEqual({ width: 1024, height: 1024 });
  });

  it('scales the long edge down and preserves aspect ratio', () => {
    expect(fitWithin(4000, 3000)).toEqual({ width: 1024, height: 768 });
    expect(fitWithin(3000, 4000)).toEqual({ width: 768, height: 1024 });
  });

  it('never returns a zero dimension for extreme aspect ratios', () => {
    const r = fitWithin(10000, 3);
    expect(r.width).toBe(1024);
    expect(r.height).toBeGreaterThanOrEqual(1);
  });

  it('treats broken dimensions as a square of the max edge', () => {
    expect(fitWithin(0, 0)).toEqual({ width: 1024, height: 1024 });
    expect(fitWithin(Number.NaN, 10)).toEqual({ width: 1024, height: 1024 });
  });
});

describe('planAvatarUpload', () => {
  it('rejects non-images', () => {
    expect(planAvatarUpload({ size: 1024, type: 'application/pdf' })).toEqual({
      action: 'reject',
      reason: 'not-image',
    });
  });

  it('uploads small images untouched', () => {
    expect(planAvatarUpload({ size: 1024, type: 'image/png' })).toEqual({ action: 'passthrough' });
    expect(planAvatarUpload({ size: AVATAR_DOWNSCALE_OVER_BYTES, type: 'image/jpeg' })).toEqual({
      action: 'passthrough',
    });
  });

  // 这一条是本次修复的核心：3MB 照片曾经被 2MB 那道墙挡死。
  it('downscales a normal 3MB photo instead of rejecting it', () => {
    expect(planAvatarUpload({ size: 3 * 1024 * 1024, type: 'image/jpeg' })).toEqual({
      action: 'resize',
      width: 0,
      height: 0,
    });
  });

  it('only rejects files past the source guard', () => {
    expect(planAvatarUpload({ size: AVATAR_MAX_SOURCE_BYTES, type: 'image/jpeg' })).toEqual({
      action: 'resize',
      width: 0,
      height: 0,
    });
    expect(planAvatarUpload({ size: AVATAR_MAX_SOURCE_BYTES + 1, type: 'image/jpeg' })).toEqual({
      action: 'reject',
      reason: 'too-large',
    });
  });

  it('leaves no dead zone between passthrough and resize', () => {
    const justOver = AVATAR_DOWNSCALE_OVER_BYTES + 1;
    expect(planAvatarUpload({ size: justOver, type: 'image/webp' }).action).toBe('resize');
    expect(planAvatarUpload({ size: justOver - 1, type: 'image/webp' }).action).toBe('passthrough');
  });
});
