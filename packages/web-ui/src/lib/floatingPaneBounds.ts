/**
 * 聊天区浮窗的水平边界（以右栏为界）。
 *
 * ── 为什么不是 z-index，也不是隐藏浏览器 ────────────────────────────────
 * Electron 桌面端的右栏浏览器是原生 WebContentsView，永远画在 HTML 之上：
 * CSS z-index 再高也盖不住它。用平台 overlay 锁把原生视图隐藏（模态框的
 * 做法）确实能让浮窗露出来，但右栏会整块变黑——浮窗是轻量读数，不该让
 * 右栏陪葬。唯一既可见又不黑屏的做法是把浮窗夹在右栏左侧的聊天区里。
 *
 * 所以这里只做一件事：量出聊天区的水平范围。
 *   右界 = 右栏（[data-right-panel] 左缘） - 间距；右栏没开/量不到 → 视口右缘。
 *   左界 = 视口左缘 + 间距。
 * 纯几何计算，不持有任何状态，不是第二事实源。
 */

export const POPOVER_MARGIN = 8;

export interface HorizontalBounds {
  minLeft: number;
  maxRight: number;
}

/** 纯函数：给定右栏左缘（未知/无效传 null）与视口宽度，算聊天区水平范围。 */
export function horizontalBoundsFor(
  panelLeft: number | null | undefined,
  viewportWidth: number,
  margin: number = POPOVER_MARGIN,
): HorizontalBounds {
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 0;
  const usablePanelLeft = typeof panelLeft === 'number'
    && Number.isFinite(panelLeft)
    && panelLeft > 0
    && panelLeft <= vw
    ? panelLeft
    : null;
  const right = usablePanelLeft !== null ? usablePanelLeft : vw;
  return { minLeft: margin, maxRight: Math.max(margin, right - margin) };
}

/** DOM 读数：右栏开着就用它的左缘，否则退到视口右缘。 */
export function floatingPaneBounds(): HorizontalBounds {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return { minLeft: POPOVER_MARGIN, maxRight: POPOVER_MARGIN };
  }
  const panel = document.querySelector<HTMLElement>('[data-right-panel]');
  const panelLeft = panel ? panel.getBoundingClientRect().left : null;
  return horizontalBoundsFor(panelLeft, window.innerWidth);
}

/**
 * 把浮窗横向摆进 bounds：优先以锚点为中心，放不下（或伸进右栏）就往左挪，
 * 宽度不超过可用范围。返回 left/width（fixed 定位坐标）。
 */
export function placeFloatingDialog(
  anchorCenter: number,
  preferredWidth: number,
  bounds: HorizontalBounds,
): { left: number; width: number } {
  const available = Math.max(0, bounds.maxRight - bounds.minLeft);
  const width = Math.min(preferredWidth, available);
  const centered = anchorCenter - width / 2;
  const maxLeft = Math.max(bounds.minLeft, bounds.maxRight - width);
  const left = Math.min(Math.max(bounds.minLeft, centered), maxLeft);
  return { left, width };
}

/**
 * 右缘锚定的浮窗（输入框右下角的模型选择菜单）：优先右对齐触发按钮的右缘，
 * **两侧**（left >= 间距、right <= 右界）都夹进 bounds。
 *
 * 事故（Owner 2027-01-01）：聊天页移动端输入框右侧有 `pr-10` 预留，模型按钮
 * 右缘距视口右缘约 87px；旧实现是 `absolute right-0 w-[300px]`，390px 屏上
 * 左缘只剩 3px，360px 屏落到 -27px → 弹窗左侧文字被视口裁掉。只夹右侧不够，
 * 这里同时用 minLeft / maxRight 夹两侧，并把宽度收进可用范围。
 *
 * 返回 fixed 定位坐标 left/width。
 */
export function placeAnchoredPopup(
  anchorRight: number,
  preferredWidth: number,
  bounds: HorizontalBounds,
): { left: number; width: number } {
  const available = Math.max(0, bounds.maxRight - bounds.minLeft);
  const width = Math.min(preferredWidth, available);
  const maxLeft = Math.max(bounds.minLeft, bounds.maxRight - width);
  const anchorLeft = Number.isFinite(anchorRight) ? anchorRight - width : maxLeft;
  const left = Math.min(Math.max(bounds.minLeft, anchorLeft), maxLeft);
  return { left, width };
}

export interface AnchoredPopupVerticalPlacement {
  /** CSS `bottom`（距 layout 视口底部的距离，fixed 定位用）。 */
  bottom: number;
  /** 浮窗最大高度（已夹进可见视口）。 */
  maxHeight: number;
}

/**
 * 浮窗的垂直摆放 —— 软键盘弹起后仍整块落在可见视口里（Owner 2027-01-01）。
 *
 * 事故：移动端在模型选择浮窗里点搜索框，软键盘弹起后 visual viewport 缩小，
 * 但元素相对 layout 视口 fixed 定位，浮窗仍贴在原位（被键盘盖住）—— 输入的
 * 内容看不见，得先把键盘收掉。这里把浮窗夹进**可见视口**
 * [visibleTop, visibleBottom]（`visualViewport.offsetTop / height`；没有
 * visualViewport 时退化为 layout 视口）：
 *
 *   · 触发按钮仍在可见区：贴按钮上方（bottom 边 = anchorTop - margin），
 *     高度不超过「按钮上方到可见区上缘」；
 *   · 触发按钮被键盘盖住（anchorTop 掉出可见区）：改贴可见区下缘，高度不超过
 *     整个可见区（扣两侧 margin）—— 浮窗连同顶部搜索框一起可见。
 *
 * 返回 fixed 定位用的 CSS bottom + 内联 maxHeight。
 */
export function placeAnchoredPopupVertical(opts: {
  anchorTop: number;
  layoutHeight: number;
  visibleTop: number;
  visibleBottom: number;
  preferredMaxHeight: number;
  margin?: number;
}): AnchoredPopupVerticalPlacement {
  const margin = opts.margin ?? POPOVER_MARGIN;
  const layoutHeight = Number.isFinite(opts.layoutHeight) && opts.layoutHeight > 0 ? opts.layoutHeight : 0;
  const rawTop = Number.isFinite(opts.visibleTop) ? opts.visibleTop : 0;
  const rawBottom = Number.isFinite(opts.visibleBottom) ? opts.visibleBottom : layoutHeight;
  const visTop = Math.min(Math.max(0, rawTop), layoutHeight);
  const visBottom = Math.min(Math.max(visTop, rawBottom), layoutHeight);
  const usableTop = visTop + margin;
  const usableBottom = Math.max(usableTop, visBottom - margin);
  const anchorVisible = opts.anchorTop > usableTop && opts.anchorTop <= visBottom;
  const bottomEdge = anchorVisible ? Math.min(opts.anchorTop - margin, usableBottom) : usableBottom;
  const space = Math.max(0, bottomEdge - usableTop);
  const maxHeight = Math.min(opts.preferredMaxHeight, space);
  const bottom = Math.max(0, layoutHeight - bottomEdge);
  return { bottom, maxHeight };
}
