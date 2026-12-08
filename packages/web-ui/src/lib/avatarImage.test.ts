/**
 * 锁住头像上传的体积策略 —— 用户真正能感觉到的那几个数字。
 *
 * 回归要点（Owner 2026-12-08「为什么头像不能超过 2MB」）：旧代码写死 2MB 直接拒，
 * 而服务端能收 10MB decoded / 10MB body。核心断言就是下面那条 3MB：必须走降采样，
 * 不能被拒。
 */
import { describe, expect, it } from 'vitest';
import {
  AVATAR_DOWNSCALE_OVER_BYTES,
  AVATAR_MAX_EDGE,
  AVATAR_MAX_SOURCE_BYTES,
  fitWithin,
  planAvatarUpload,
} from './avatarImage.ts';

const MB = 1024 * 1024;
const plan = (size: number, type = 'image/jpeg') => planAvatarUpload({ size, type }).action;

describe('fitWithin', () => {
  it('保留已在边长内的图，不放大', () => {
    expect(fitWithin(128, 64)).toEqual({ width: 128, height: 64 });
    expect(fitWithin(AVATAR_MAX_EDGE, AVATAR_MAX_EDGE)).toEqual({ width: 1024, height: 1024 });
  });

  it('长边缩到上限并保持比例', () => {
    expect(fitWithin(4000, 3000)).toEqual({ width: 1024, height: 768 });
    expect(fitWithin(3000, 4000)).toEqual({ width: 768, height: 1024 });
  });

  it('极端长宽比不会缩出 0', () => {
    expect(fitWithin(10000, 3)).toEqual({ width: 1024, height: 1 });
  });

  it('尺寸非法时退化成正方形', () => {
    expect(fitWithin(0, 0)).toEqual({ width: 1024, height: 1024 });
    expect(fitWithin(Number.NaN, 10)).toEqual({ width: 1024, height: 1024 });
  });
});

describe('planAvatarUpload', () => {
  it('非图片拒绝', () => {
    expect(planAvatarUpload({ size: 1024, type: 'application/pdf' })).toEqual({
      action: 'reject',
      reason: 'not-image',
    });
  });

  it('小图原样传（2MB 是边界，含等号）', () => {
    expect(plan(1024)).toBe('passthrough');
    expect(plan(AVATAR_DOWNSCALE_OVER_BYTES)).toBe('passthrough');
  });

  // 本次修复的核心：3MB 照片曾被 2MB 那道墙挡死。
  it('3MB 正常照片走降采样，而不是被拒', () => {
    expect(plan(3 * MB)).toBe('resize');
  });

  it('只有超过源文件硬上限才拒', () => {
    expect(plan(AVATAR_MAX_SOURCE_BYTES)).toBe('resize');
    expect(planAvatarUpload({ size: AVATAR_MAX_SOURCE_BYTES + 1, type: 'image/jpeg' })).toEqual({
      action: 'reject',
      reason: 'too-large',
    });
  });

  it('passthrough 与 resize 之间没有死区', () => {
    expect(plan(AVATAR_DOWNSCALE_OVER_BYTES + 1)).toBe('resize');
    expect(plan(AVATAR_DOWNSCALE_OVER_BYTES - 1)).toBe('passthrough');
  });
});
