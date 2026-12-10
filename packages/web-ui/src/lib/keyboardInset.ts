/**
 * W10(MB-2)：虚拟键盘几何兜底。
 *
 * 聊天主链路依赖 dvh 收缩把 composer 顶到键盘上方，现代 Chromium（含
 * interactive-widget=resizes-content 的版本）工作正常；但旧版 iOS Safari
 * 未落地该 meta 行为，dvh 不随键盘收缩，聚焦输入框会被键盘盖住且无补偿。
 * 兜底策略：元素聚焦期间监听 visualViewport resize，把它滚回可视区
 * （scrollIntoView block:'nearest'——已在可视区时为零位移 no-op）。
 *
 * visualViewport 不存在（桌面/极旧浏览器）时返回 no-op cleanup，零副作用。
 * 调用方契约：focus 时 attach、blur/unmount 时执行返回的 cleanup。
 */
/**
 * 虚拟键盘是否打开（W14 / LN-11 的输入）。
 *
 * 判据：visualViewport 高度比布局视口少出一个键盘量级（>120px）。
 * 不用 focus 事件推断——焦点在输入框不代表键盘弹出（外接键盘 / 桌面窄屏）。
 * 无 visualViewport 的环境（桌面 / 旧浏览器）恒为 false，即不豁免、行为同旧版。
 */
export const KEYBOARD_OPEN_MIN_PX = 120;

export function isVirtualKeyboardOpen(): boolean {
  const vv = typeof window !== 'undefined' ? window.visualViewport : undefined;
  if (!vv) return false;
  return window.innerHeight - vv.height > KEYBOARD_OPEN_MIN_PX;
}

export function attachKeyboardInsetGuard(el: HTMLElement): () => void {
  const vv = typeof window !== 'undefined' ? window.visualViewport : undefined;
  if (!vv) return () => {};
  const onResize = () => {
    el.scrollIntoView({ block: 'nearest' });
  };
  vv.addEventListener('resize', onResize);
  return () => {
    vv.removeEventListener('resize', onResize);
  };
}