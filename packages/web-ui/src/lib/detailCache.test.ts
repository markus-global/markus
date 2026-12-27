/**
 * detailCache 单测（SWR 语义）：fresh/stale 判定、前缀失效、清空。
 * 时间全部注入（now 参数），不依赖 fake timers。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  swrRead, swrWrite, swrInvalidate, swrClear, swrSize, swrKeys, DETAIL_CACHE_TTL_MS,
} from './detailCache.ts';

beforeEach(() => swrClear());

describe('detailCache (SWR)', () => {
  it('未命中返回 undefined', () => {
    expect(swrRead('/tasks/t1/rounds')).toBeUndefined();
  });

  it('写入后命中且 fresh', () => {
    const now = 1_000_000;
    swrWrite('/tasks/t1/rounds', { rounds: [1, 2] }, now);
    const hit = swrRead<{ rounds: number[] }>('/tasks/t1/rounds', now + 1_000);
    expect(hit?.data.rounds).toEqual([1, 2]);
    expect(hit?.fresh).toBe(true);
  });

  it('TTL 边界：恰好 DETAIL_CACHE_TTL_MS 之内 fresh，之外 stale（仍出数据）', () => {
    const now = 500_000;
    swrWrite('/tasks/t1/comments', { comments: [] }, now);
    expect(swrRead('/tasks/t1/comments', now + DETAIL_CACHE_TTL_MS - 1)?.fresh).toBe(true);
    const stale = swrRead('/tasks/t1/comments', now + DETAIL_CACHE_TTL_MS);
    expect(stale?.fresh).toBe(false);
    // SWR：stale 也出数据（先出旧数据再后台刷新）
    expect(stale?.data).toEqual({ comments: [] });
  });

  it('前缀失效只删匹配 key', () => {
    swrWrite('/tasks/t1/rounds', 'a');
    swrWrite('/tasks/t1/comments', 'b');
    swrWrite('/tasks/t2/rounds', 'c');
    swrWrite('/requirements/r1/comments', 'd');
    swrInvalidate('/tasks/t1');
    expect(swrKeys()).toEqual(['/tasks/t2/rounds', '/requirements/r1/comments']);
  });

  it('无参失效 = 清空全部', () => {
    swrWrite('/tasks/t1/rounds', 'a');
    swrWrite('/requirements/r1/comments', 'b');
    swrInvalidate();
    expect(swrSize()).toBe(0);
  });

  it('api.ts 的 invalidateApiCache 挂接了 swrInvalidate（同一失效入口）', async () => {
    // 源码形状守卫：两个缓存（dedup + swr）必须由同一个失效函数驱动，
    // 否则 WS/data-changed 失效只清一半。
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { dirname, resolve } = await import('node:path');
    const here = dirname(fileURLToPath(import.meta.url));
    const apiSrc = readFileSync(resolve(here, '../api.ts'), 'utf8');
    const fn = apiSrc.slice(apiSrc.indexOf('export function invalidateApiCache'));
    const body = fn.slice(0, fn.indexOf('\n}'));
    expect(body).toContain('swrInvalidate');
  });
});