import { describe, expect, it } from 'vitest';
import {
  AT_BOTTOM_EPSILON,
  GESTURE_WINDOW_MS,
  SETTLE_MAX_FRAMES,
  SMOOTH_JUMP_MS,
  canFollow,
  decideScrollFollow,
  distanceFromBottom,
  gestureTakesOver,
  isAtBottom,
  isScrollable,
  keyDirection,
  maxScrollTop,
  shouldShowScrollAffordance,
  activeGestureDirection,
  touchDirection,
  wheelDirection,
  type ScrollFollowInput,
} from './chatScrollFollow.ts';

/** A scrollable container sitting exactly at the bottom. */
function atBottom(overrides: Partial<ScrollFollowInput> = {}): ScrollFollowInput {
  return {
    takeover: false,
    gestureActive: false,
    gestureDirection: 'none',
    scrollable: true,
    distance: 0,
    deltaScrollTop: 0,
    programmatic: false,
    ...overrides,
  };
}

describe('intentPending —— 在途滚动意图拥有视口，滚动事件不得把它交还', () => {
  it('takeover 且贴底：只有没有在途意图时才 resume', () => {
    expect(decideScrollFollow(atBottom({ takeover: true, distance: 0 }))).toBe('resume');
    expect(decideScrollFollow(atBottom({ takeover: true, distance: 0, intentPending: true }))).toBe('hold');
  });

  it('在途意图不干扰「跟随中」的分支（未被接管的视口照常 follow）', () => {
    expect(decideScrollFollow(atBottom({ intentPending: true }))).toBe('follow');
  });

  it('内容不可滚动时仍可交还（短会话不该因为这个输入卡住）', () => {
    expect(decideScrollFollow(atBottom({ takeover: true, scrollable: false, intentPending: true }))).toBe('resume');
  });
});

describe('geometry helpers', () => {
  const el = { scrollTop: 400, scrollHeight: 1000, clientHeight: 500 };

  it('computes the scrollable range', () => {
    expect(maxScrollTop(el)).toBe(500);
    expect(distanceFromBottom(el)).toBe(100);
    expect(isScrollable(el)).toBe(true);
  });

  it('never reports a negative range (content shorter than the viewport)', () => {
    const short = { scrollTop: 0, scrollHeight: 300, clientHeight: 500 };
    expect(maxScrollTop(short)).toBe(0);
    // A partly-scrolled short container must not look "100px from the bottom".
    expect(distanceFromBottom(short)).toBe(0);
    expect(isScrollable(short)).toBe(false);
  });

  it('treats a 1px slack gap as still at the bottom', () => {
    expect(isAtBottom({ scrollTop: 499, scrollHeight: 1000, clientHeight: 500 })).toBe(true);
    expect(isAtBottom({ scrollTop: 500 - AT_BOTTOM_EPSILON - 1, scrollHeight: 1000, clientHeight: 500 })).toBe(false);
  });
});

describe('gesture classification', () => {
  it('reads a wheel up as a takeover gesture and a wheel down as a re-arm', () => {
    expect(wheelDirection(0, -40)).toBe('up');
    expect(wheelDirection(0, 40)).toBe('down');
    expect(wheelDirection(0, 0)).toBe('none');
  });

  it('ignores horizontal-dominant wheel deltas (sideways swipe over a code block)', () => {
    expect(wheelDirection(-60, -5)).toBe('none');
    expect(wheelDirection(60, 40)).toBe('none');
  });

  it('maps the scrolling keys', () => {
    expect(keyDirection('ArrowUp')).toBe('up');
    expect(keyDirection('PageUp')).toBe('up');
    expect(keyDirection('Home')).toBe('up');
    expect(keyDirection('ArrowDown')).toBe('down');
    expect(keyDirection('End')).toBe('down');
    expect(keyDirection('a')).toBe('none');
  });

  it('maps a finger moving down the screen to scrolling content up', () => {
    expect(touchDirection(100, 140)).toBe('up');
    expect(touchDirection(140, 100)).toBe('down');
    expect(touchDirection(100, 100)).toBe('none');
    expect(touchDirection(null, 140)).toBe('none');
  });

  it('only hands over on an upward gesture while the content can scroll', () => {
    expect(gestureTakesOver('up', true)).toBe(true);
    expect(gestureTakesOver('up', false)).toBe(false);
    expect(gestureTakesOver('down', true)).toBe(false);
    expect(gestureTakesOver('none', true)).toBe(false);
  });
});

describe('canFollow', () => {
  it('follows only when the user neither took over nor is mid-gesture', () => {
    expect(canFollow({ takeover: false, gestureActive: false })).toBe(true);
    expect(canFollow({ takeover: true, gestureActive: false })).toBe(false);
    expect(canFollow({ takeover: false, gestureActive: true })).toBe(false);
    expect(canFollow({ takeover: true, gestureActive: true })).toBe(false);
  });
});

describe('decideScrollFollow — the anti-jitter contract', () => {
  it('keeps following while the user has not gestured', () => {
    expect(decideScrollFollow(atBottom())).toBe('follow');
    // Content growth pushing the viewport "below the fold" is NOT a user action.
    expect(decideScrollFollow(atBottom({ distance: 300 }))).toBe('follow');
    // Our own snap-to-bottom must not be mistaken for anything either.
    expect(decideScrollFollow(atBottom({ programmatic: true, deltaScrollTop: 120 }))).toBe('follow');
  });

  it('hands over on the first upward wheel, long before the position looks "far"', () => {
    // The regression this guards: while a reply streams, the content grows every
    // frame, so a 5px scroll-up keeps `distance` tiny for many frames. A
    // position-based rule kept re-claiming the viewport.
    expect(decideScrollFollow(atBottom({ gestureActive: true, gestureDirection: 'up', distance: 5 })))
      .toBe('handover');
  });

  it('hands over on an upward scrollTop delta when the gesture direction is unknown (scrollbar drag)', () => {
    expect(decideScrollFollow(atBottom({ gestureActive: true, deltaScrollTop: -9, programmatic: false })))
      .toBe('handover');
  });

  it('does not hand over on small or programmatic deltas', () => {
    expect(decideScrollFollow(atBottom({ gestureActive: true, deltaScrollTop: -2 }))).toBe('follow');
    expect(decideScrollFollow(atBottom({ deltaScrollTop: -200, programmatic: true }))).toBe('follow');
    expect(decideScrollFollow(atBottom({ deltaScrollTop: 40 }))).toBe('follow');
  });

  it('stays pinned while the user is away from the bottom', () => {
    expect(decideScrollFollow(atBottom({ takeover: true, distance: 400 }))).toBe('hold');
    // A *live* upward gesture (window open) still owns the viewport…
    expect(decideScrollFollow(atBottom({ takeover: true, gestureDirection: 'up', gestureActive: true }))).toBe('hold');
    // …but once the gesture window closes the direction expires (:activeGestureDirection),
    // so a genuinely-arrived-at-bottom position resumes instead of being pinned forever.
    expect(decideScrollFollow(atBottom({ takeover: true, gestureDirection: 'up', gestureActive: false }))).toBe('resume');
  });

  it('resumes once the user genuinely returns to the bottom', () => {
    expect(decideScrollFollow(atBottom({ takeover: true, gestureDirection: 'down' }))).toBe('resume');
    expect(decideScrollFollow(atBottom({ takeover: true, gestureDirection: 'none' }))).toBe('resume');
    // …but not while still a visible gap away.
    expect(decideScrollFollow(atBottom({ takeover: true, gestureDirection: 'down', distance: 40 }))).toBe('hold');
  });

  it('never pins, and re-arms, when the content is too short to scroll', () => {
    // A wheel gesture over content that cannot scroll must not silently disable
    // follow — otherwise the first long message arrives with follow dead.
    expect(decideScrollFollow(atBottom({ scrollable: false, gestureActive: true, gestureDirection: 'up' })))
      .toBe('follow');
    expect(decideScrollFollow(atBottom({ scrollable: false, takeover: true, distance: 900 }))).toBe('resume');
  });
});

describe('policy constants', () => {
  it('keeps the settle loop and the timing windows bounded', () => {
    // These are hand-tuned UX windows; the tests pin the *bounds* that keep them
    // sane, not an ordering between them (the smooth-jump guard is deliberately
    // shorter than the gesture window — a jump should hand back to instant
    // follow sooner than a gesture releases its freeze).
    expect(SETTLE_MAX_FRAMES).toBeGreaterThan(1);
    expect(SETTLE_MAX_FRAMES).toBeLessThanOrEqual(10);
    expect(GESTURE_WINDOW_MS).toBeGreaterThan(100);
    expect(GESTURE_WINDOW_MS).toBeLessThan(1000);
    expect(SMOOTH_JUMP_MS).toBeGreaterThan(0);
    expect(SMOOTH_JUMP_MS).toBeLessThan(1000);
  });
});

/**
 * 「回到底部」的可见性（Owner 2026-11-28）：稍微离开底部就弹按钮是最烦人的那类提示，
 * 至少半屏才给。阈值按**比例**而不是固定像素 —— 同一个 200px 在小窗口里是半屏，
 * 在 4K 窗口里什么都不是。
 */
describe('shouldShowScrollAffordance —— 离底超过半屏才给「回到底部」', () => {
  const viewport = (clientHeight: number, distance: number) => ({
    scrollHeight: 10_000,
    clientHeight,
    scrollTop: 10_000 - clientHeight - distance,
  });

  it('贴底 / 小幅度上滑 → 不显示', () => {
    expect(shouldShowScrollAffordance(viewport(800, 0))).toBe(false);
    expect(shouldShowScrollAffordance(viewport(800, 40))).toBe(false);
    expect(shouldShowScrollAffordance(viewport(800, 399))).toBe(false);
  });

  it('刚过半屏 → 显示（严格大于，边界不抖）', () => {
    expect(shouldShowScrollAffordance(viewport(800, 400))).toBe(false);
    expect(shouldShowScrollAffordance(viewport(800, 401))).toBe(true);
  });

  it('阈值跟视口高度走：同为 300px 距离，矮窗口给按钮、高窗口不给', () => {
    expect(shouldShowScrollAffordance(viewport(500, 300))).toBe(true);
    expect(shouldShowScrollAffordance(viewport(1200, 300))).toBe(false);
  });

  it('内容不可滚动 → 永远不给（没有“下面”可回）', () => {
    expect(shouldShowScrollAffordance({ scrollHeight: 500, clientHeight: 500, scrollTop: 0 })).toBe(false);
  });

  it('比例可覆盖（比如更克制的 0.8 屏）', () => {
    expect(shouldShowScrollAffordance(viewport(800, 500), { ratio: 0.8 })).toBe(false);
    expect(shouldShowScrollAffordance(viewport(800, 700), { ratio: 0.8 })).toBe(true);
  });
});

/**
 * 窗口化方向：一次上滑不能永久压制跟随。
 *
 * 现场：`Team.tsx` 的 `gestureDirectionRef` 是 sticky 的（只在真正 resume 时才清），
 * 所以一个残留的 'up' 会在手势窗口关闭后继续回答 "up"，takeover 分支据此一直 hold ——
 * 用户回到底部也不恢复跟随。修法：方向随手势窗口过期，`activeGestureDirection` 是唯一闸门。
 */
describe('窗口化方向 —— 残留上滑不能永久压制跟随', () => {
  it('手势窗口内：上滑方向继续 hold（不抢视口，防止抖动）', () => {
    expect(decideScrollFollow(atBottom({ takeover: true, gestureDirection: 'up', gestureActive: true })))
      .toBe('hold');
  });

  it('窗口过期后：同一残留方向不再压制，回到底部即 resume（旧实现永久 hold = 红）', () => {
    expect(decideScrollFollow(atBottom({ takeover: true, gestureDirection: 'up', gestureActive: false })))
      .toBe('resume');
  });

  it('窗口过期但仍离底：保持 hold（不越权把视口拽回去）', () => {
    expect(decideScrollFollow(atBottom({ takeover: true, gestureDirection: 'up', gestureActive: false, distance: 300 })))
      .toBe('hold');
  });

  it('activeGestureDirection 纯函数边界', () => {
    expect(activeGestureDirection('up', true)).toBe('up');
    expect(activeGestureDirection('up', false)).toBe('none');
    expect(activeGestureDirection('down', false)).toBe('none');
    expect(activeGestureDirection('none', true)).toBe('none');
  });
});

/**
 * 「回到底部」的恢复入口：用户接管（不跟随）时必须可见。
 *
 * 旧实现只按「离底半屏」判，用户上滑后又回到底部不足半屏时既没恢复跟随、按钮也不出现
 * → 视口被锁死、没有回头路。修法：`following: false` 时只要可滚动就给按钮。
 */
describe('shouldShowScrollAffordance —— 不跟随时必须给恢复入口', () => {
  const viewport = (clientHeight: number, distance: number) => ({
    scrollHeight: 10_000,
    clientHeight,
    scrollTop: 10_000 - clientHeight - distance,
  });

  it('接管 + 可滚动 + 离底不足半屏 → 仍然显示（旧实现漏给 = 无恢复入口）', () => {
    expect(shouldShowScrollAffordance(viewport(800, 0), { following: false })).toBe(true);
    expect(shouldShowScrollAffordance(viewport(800, 40), { following: false })).toBe(true);
    expect(shouldShowScrollAffordance(viewport(800, 399), { following: false })).toBe(true);
  });

  it('跟随中（following: true）→ 仍按半屏阈值（不噪声）', () => {
    expect(shouldShowScrollAffordance(viewport(800, 40), { following: true })).toBe(false);
    expect(shouldShowScrollAffordance(viewport(800, 401), { following: true })).toBe(true);
  });

  it('接管但内容不可滚动 → 不给（没有“下面”可回）', () => {
    expect(shouldShowScrollAffordance({ scrollHeight: 500, clientHeight: 500, scrollTop: 0 }, { following: false })).toBe(false);
  });
});
