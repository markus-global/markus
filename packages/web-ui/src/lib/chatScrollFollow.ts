/**
 * chatScrollFollow — the sticky-bottom contract for the chat message list.
 *
 * The rule the product wants: **while the user has not touched the viewport the
 * system keeps it glued to the newest output; the moment the user scrolls up the
 * system hands the viewport over completely, and only takes it back once the
 * user is genuinely back at the bottom.**
 *
 * That sounds trivial and was implemented twice by reasoning about *position*
 * alone ("distance from bottom < 48px → keep following"). Position alone cannot
 * work here, because during a streaming reply the content grows every frame:
 * while the user drags slowly upward the growing content keeps `distance` small
 * for many frames, so a position test keeps deciding "still at the bottom" and
 * yanks the viewport back. The result is the reported jitter — the viewport
 * fighting the gesture.
 *
 * So the decisions below are driven by *intent* (a real user gesture) plus a
 * sticky takeover flag, and position is only consulted to answer one question:
 * "has the user actually arrived back at the bottom?".
 *
 * Kept pure and DOM-free so the whole contract is unit-testable;
 * `Team.tsx` owns the refs, listeners and rAF plumbing.
 */

/** Distance (px) from the bottom still treated as "at the bottom". */
export const AT_BOTTOM_EPSILON = 12;

/**
 * How long after the last gesture event programmatic follow stays frozen.
 * Long enough to cover a wheel burst / a touch flick, short enough that the
 * viewport re-glues almost immediately when the user is done.
 */
export const GESTURE_WINDOW_MS = 400;

/**
 * Frames the follow loop is allowed to re-assert the bottom for. Rows are sized
 * from measurements, so landing on the current bottom renders rows that measure
 * taller and push the real bottom down; a handful of re-asserts converges, and a
 * hard cap keeps a pathological list from scrolling forever.
 */
export const SETTLE_MAX_FRAMES = 4;

/**
 * Window during which an explicit smooth jump owns the viewport. The per-frame
 * instant follow would otherwise cut the animation short on the next token.
 */
export const SMOOTH_JUMP_MS = 350;

/** The geometry we need from a scroll container (a DOM element satisfies it). */
export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export function maxScrollTop(el: ScrollMetrics): number {
  return Math.max(0, el.scrollHeight - el.clientHeight);
}

/** Can this container be scrolled at all? Short content cannot be "taken over". */
export function isScrollable(el: ScrollMetrics): boolean {
  return maxScrollTop(el) > 1;
}

export function distanceFromBottom(el: ScrollMetrics): number {
  return maxScrollTop(el) - el.scrollTop;
}

export function isAtBottom(el: ScrollMetrics): boolean {
  return distanceFromBottom(el) <= AT_BOTTOM_EPSILON;
}

/**
 * 「回到底部」从多远开始才露出：默认 **半个视口高**。
 *
 * 判据必须是「距离」而不是「是否贴底」——只要稍微离开底部就把按钮怼到脸上，是最
 * 惹人烦的那类提示（Owner 2026-11-28：至少半屏再显示）。
 *
 * 取 `clientHeight` 的比例而不是固定像素：同一个 200px 在小窗口里是半屏，在 4K 窗口
 * 里什么都不是，用户感知的是比例而不是像素。
 */
export const AFFORDANCE_MIN_DISTANCE_RATIO = 0.5;

/**
 * 该不该显示「回到底部」——**只看距离**：离底超过 `ratio × 视口高` 才给。
 *
 * Owner 2026-12-22：「离开一点点距离就马上出现」太吵——即使处于「用户接管（不跟随）」
 * 状态，也不因接管就无条件亮按钮；半屏以内照样安静（此时用户就在底部附近，
 * 本来不需要「回到底部」这个入口）。
 *
 * 旧实现曾给 `following: false` 加「可滚动即显示」的短路（为修 W42 的「接管后
 * 靠近底部既没跟随也没按钮」）。那条短路让任何一次轻微上滑都把按钮怼到脸上，
 * 代价大于收益；死锁风险已被另外两条路径兜住：
 *   - 用户滚回底部（≤ AT_BOTTOM_EPSILON）即恢复跟随（decideScrollFollow 的 resume）；
 *   - 接管期间新消息到达会拉大离底距离，超过半屏按钮自然出现（newMsgCount 也一并亮）。
 *
 * 不可滚动的内容永远不需要这个入口（没有“下面”可回）。
 */
export function shouldShowScrollAffordance(
  el: ScrollMetrics,
  opts: { ratio?: number } = {},
): boolean {
  if (!isScrollable(el)) return false;
  const ratio = opts.ratio ?? AFFORDANCE_MIN_DISTANCE_RATIO;
  return distanceFromBottom(el) > el.clientHeight * ratio;
}

// ─── Gesture classification ──────────────────────────────────────────────────

export type GestureDirection = 'up' | 'down' | 'none';

/**
 * Wheel/trackpad direction. A horizontal-dominant delta (sideways swipe over a
 * code block) is not a vertical scroll intent and must not be read as one.
 */
export function wheelDirection(deltaX: number, deltaY: number): GestureDirection {
  if (Math.abs(deltaY) <= Math.abs(deltaX)) return 'none';
  if (deltaY < 0) return 'up';
  if (deltaY > 0) return 'down';
  return 'none';
}

const UP_KEYS = new Set(['ArrowUp', 'PageUp', 'Home']);
const DOWN_KEYS = new Set(['ArrowDown', 'PageDown', 'End']);

export function keyDirection(key: string): GestureDirection {
  if (UP_KEYS.has(key)) return 'up';
  if (DOWN_KEYS.has(key)) return 'down';
  return 'none';
}

/**
 * Touch direction: a finger moving *down* the screen is the user scrolling
 * content *up* (that is the direction that steals the viewport).
 */
export function touchDirection(prevClientY: number | null, clientY: number): GestureDirection {
  if (prevClientY == null) return 'none';
  if (clientY > prevClientY + 1) return 'up';
  if (clientY < prevClientY - 1) return 'down';
  return 'none';
}

/**
 * 指针是不是按在**滚动条**上（而不是内容区）。
 *
 * 旧判据是 `e.clientX - rect.left < el.clientWidth → 算内容`。它只在 classic 滚动条
 * （占布局宽度，clientWidth 不含它）时成立；macOS 默认的浮层滚动条画在内容区右缘**内侧**
 * （clientWidth == offsetWidth），于是拖 thumb 被当成点内容 → 不 arm 手势窗、不接管，
 * 流式输出时跟随继续把视口写回底部。
 *
 * 判据：有布局占位（offsetWidth - clientWidth > 1）→ gutter 在 clientWidth 右侧；
 * 浮层滚动条 → 内容区右缘 16px 视为 gutter。
 */
export function isScrollbarPointer(g: {
  clientX: number;
  rectLeft: number;
  rectWidth: number;
  clientWidth: number;
  offsetWidth: number;
}): boolean {
  const x = g.clientX - g.rectLeft;
  if (x < 0 || x > g.rectWidth) return false;
  if (g.offsetWidth - g.clientWidth > 1) return x >= g.clientWidth;
  return x >= g.rectWidth - 16;
}

// ─── Decisions ───────────────────────────────────────────────────────────────

export interface ScrollFollowInput {
  /** True while the user owns the viewport (sticky until they return to the bottom). */
  takeover: boolean;
  /** A user gesture event arrived within GESTURE_WINDOW_MS. */
  gestureActive: boolean;
  /** Direction of the most recent gesture. */
  gestureDirection: GestureDirection;
  /** The container can actually be scrolled. */
  scrollable: boolean;
  /** Pixels between the current position and the bottom. */
  distance: number;
  /** scrollTop delta since the previous scroll event. */
  deltaScrollTop: number;
  /**
   * scrollTop 相对**本次手势起点**的累计位移（负 = 用户把内容往上推）。
   *
   * 为什么需要它：兜底判定曾经只看「单个 scroll 事件」的 delta（< -4px）。浏览器按帧合并
   * scroll 事件，慢拖滚动条 / 斜向触控板滑动每帧只走 1~3px → 永远够不到阈值 → 不接管；
   * 手势窗一过，下一条流式 chunk 就把视口写回底部。累计位移从手势第一下算起，慢拖也能
   * 攒过阈值。缺省回退到 `deltaScrollTop`（兼容旧输入）。
   */
  gestureDelta?: number;
  /**
   * 这次判定是谁触发的：用户自己的 scroll 事件（'scroll'），还是布局/容器尺寸变化
   * （ResizeObserver 等，'resize'）。缺省 'scroll'。
   *
   * 为什么必须区分：接管态下「离底 ≤ 12px」不等于「用户回来了」——容器变高（输入框折叠、
   * 右栏开关、窗口放大、移动端地址栏收起）或内容收缩被浏览器 clamp 到底，都会让
   * `distance` 归零，但用户一下都没滑。这时 resume 会把下一帧的流式输出重新贴回底部。
   */
  source?: 'scroll' | 'resize';
  /** This scroll event was produced by our own follow loop. */
  programmatic: boolean;
  /**
   * 有**在途滚动意图**（跳到某条消息 / 向上翻页补偿 / 视图位置记忆）正在驱动视口。
   *
   * 为什么必须让这个输入参与判定：意图链的每一趟都是**直接写 `el.scrollTop`**，它产生的
   * 滚动事件与用户手势在事件层**无法区分**（`programmatic` 只由 follow 循环自己点亮，
   * 意图链不点）。于是跳转落位过程中任何一次瞬时贴底（内容被裁剪 / `scrollHeight` 收缩使
   * `maxScrollTop` 变小 / 中间趟恰好落到底部）都会命中那条「到达底部 → 交还视口」的口子，
   * 把 follow 重新武装起来，下一帧贴底追加把视口拽走 —— 用户看到「闪一下正确的消息，
   * 然后被拽到别处」。
   *
   * 判据：**「谁拥有视口」只能由一个地方判定**。意图机制在途时，它是唯一归属判定点；
   * 滚动事件处理器不得从它手里把视口要走（用户真要用滚轮抢，走的是手势分支）。
   */
  intentPending?: boolean;
}

export type ScrollFollowDecision =
  /** Keep following (the follow loop owns scrolling). */
  | 'follow'
  /** The user just took control — cancel any in-flight snap, show the affordance. */
  | 'handover'
  /** The user is genuinely back at the bottom — take the viewport back. */
  | 'resume'
  /** Nothing to change. */
  | 'hold';

/**
 * Decide what one scroll event (or recomputation) means for the follow contract.
 *
 * `programmatic` exists so our own snap-to-bottom cannot be mistaken for a user
 * gesture: it moves scrollTop a long way in one step, which would otherwise look
 * like the user scrolling *down* (and would wrongly let a snapped-back viewport
 * "resume" itself out of a user takeover).
 */
export function decideScrollFollow(i: ScrollFollowInput): ScrollFollowDecision {
  // Short content: there is nothing to take over, and a stray gesture must not
  // freeze the follow — otherwise the first message that finally makes the list
  // scrollable would arrive with follow silently disabled.
  if (!i.scrollable) return i.takeover ? 'resume' : 'follow';

  if (!i.takeover) {
    // While following, an explicit upward gesture is a takeover even before the
    // scroll event lands (the wheel listener fires first, and waiting for the
    // event means losing a frame to a snap).
    if (i.gestureDirection === 'up' && i.gestureActive) return 'handover';
    // Fallback for gestures whose direction we cannot read (scrollbar drag /
    // diagonal trackpad swipe): a real upward movement that we did not produce
    // ourselves. Uses the displacement accumulated since the gesture started,
    // so a slow drag (1–3px per scroll event) still trips the threshold.
    const gestureDelta = i.gestureDelta ?? i.deltaScrollTop;
    if (i.gestureActive && !i.programmatic && gestureDelta < -4) return 'handover';
    return 'follow';
  }

  // Takeover: only an arrival at the bottom gives control back. A *live* upward
  // gesture still owns the viewport (mid-flick), but its direction must expire
  // with the gesture window — otherwise a single swipe would pin the viewport
  // forever and the user could never get follow back (Owner W42).
  if (activeGestureDirection(i.gestureDirection, i.gestureActive) === 'up') return 'hold';
  // 在途滚动意图（跳转 / 翻页补偿 / 位置记忆）正驱动视口：它产生的滚动事件不是用户行为，
  // 不得据此把视口交还给贴底。见 ScrollFollowInput.intentPending。
  if (i.intentPending) return 'hold';
  if (i.distance > AT_BOTTOM_EPSILON) return 'hold';
  // ——「现在离底 0px」不等于「用户回来了」——
  // 下面三种都可能是**布局**把底送到用户脚下，而不是用户自己滑下来的：
  //   • 容器变高（输入框折叠 / 右栏开关 / 窗口放大 / 移动端地址栏收起）→ ResizeObserver；
  //   • 内容收缩（流式消息重排、虚拟表行高收敛、工具行折叠）→ 浏览器 clamp 到底 → scroll；
  //   • 我们自己的写入（programmatic）。
  // 据此 resume 会把下一帧流式输出重新贴回底部（用户报障的「又弹回去了」）。
  // 判据：必须拿得到**用户向下的动作**作证据 —— down 手势，或用户自己把 scrollTop 往大了滑。
  if ((i.source ?? 'scroll') === 'resize') return 'hold';
  if (i.programmatic) return 'hold';
  if (activeGestureDirection(i.gestureDirection, i.gestureActive) === 'down') return 'resume';
  if (i.deltaScrollTop > 0) return 'resume';
  return 'hold';
}

/**
 * A recorded gesture direction only counts while its gesture window is still
 * open. `Team.tsx` keeps `gestureDirectionRef` sticky (it is only cleared on a
 * real resume), so without this gate a single upward swipe would suppress follow
 * **forever** — the direction would keep answering "up" long after the user
 * stopped gesturing, and the takeover branch would refuse to hand the viewport
 * back even when the user is back at the bottom.
 *
 * This is the windowing the contract needs: intent expires, intent is not state.
 */
export function activeGestureDirection(
  direction: GestureDirection,
  gestureActive: boolean,
): GestureDirection {
  return gestureActive ? direction : 'none';
}

/** May the follow loop scroll right now? */
export function canFollow(state: { takeover: boolean; gestureActive: boolean }): boolean {
  return !state.takeover && !state.gestureActive;
}

/** Should this gesture immediately hand the viewport over? */
export function gestureTakesOver(direction: GestureDirection, scrollable: boolean): boolean {
  return scrollable && direction === 'up';
}
