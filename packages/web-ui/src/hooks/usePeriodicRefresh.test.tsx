/**
 * 守卫 `usePeriodicRefresh` 的三条边界：只在 active 期间跑、隐藏时跳过、
 * 回到前台立刻补一次。这三条直接决定「提问横幅多久出现」会不会退化成「永远
 * 不出现」或「后台一直轮询」。
 *
 * 注意：**不要 stub 整个 `document`** —— testing-library 的 `render` 需要真实的
 * `document.body`。这里只覆写 `hidden`，用真实 document 派发 visibilitychange。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { usePeriodicRefresh } from './usePeriodicRefresh.ts';

function Probe({ active, refresh, intervalMs }: { active: boolean; refresh: () => void; intervalMs: number }) {
  usePeriodicRefresh(active, refresh, intervalMs);
  return null;
}

function setHidden(value: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
}

function fireVisibilityChange() {
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  vi.useFakeTimers();
  setHidden(false);
});

afterEach(() => {
  vi.useRealTimers();
  setHidden(false);
});

describe('usePeriodicRefresh', () => {
  it('active 期间按间隔回读', () => {
    const refresh = vi.fn();
    render(<Probe active refresh={refresh} intervalMs={2500} />);
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2500);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5000);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it('active=false 时一次都不回读（不常驻轮询）', () => {
    const refresh = vi.fn();
    render(<Probe active={false} refresh={refresh} intervalMs={2500} />);
    vi.advanceTimersByTime(20000);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('页面隐藏时跳过，回到前台立刻补一次', () => {
    const refresh = vi.fn();
    render(<Probe active refresh={refresh} intervalMs={2500} />);

    setHidden(true);
    vi.advanceTimersByTime(10000);          // 隐藏期间几个 tick 全部跳过
    expect(refresh).not.toHaveBeenCalled();

    setHidden(false);
    fireVisibilityChange();                  // 回前台 → 立刻补
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('卸载后不再回读', () => {
    const refresh = vi.fn();
    const { unmount } = render(<Probe active refresh={refresh} intervalMs={2500} />);
    unmount();
    vi.advanceTimersByTime(10000);
    expect(refresh).not.toHaveBeenCalled();
  });
});
