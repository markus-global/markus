/**
 * 移动底栏 auto-hide 判定（W14 / LN-11）。
 *
 * 旧实现（BottomNav.tsx）用**单帧 dy** 与 6px 阈值判定：iOS 惯性滚动每帧 dy
 * 轻易 > 6px ⇒ 「阈值」形同虚设，慢读时底栏反复闪隐现；且没有任何键盘态豁免，
 * 键盘顶起 + 惯性滚动叠加时更抖。
 *
 * 判定改为**同向累计位移**：
 *  - 方向翻转 → 累计清零（一次回弹不算「用户想读」）；
 *  - 同向累计 ≥ 32px 才切换可见性；
 *  - 回到顶部 / 键盘打开 → 强制可见（键盘态暂停 auto-hide，行为不被删）。
 *
 * 纯函数，便于守卫测试（旧实现是 effect 内联，无法单测）。
 */
export const NAV_HIDE_AFTER_PX = 32;
export const NAV_SHOW_AFTER_PX = 32;
export const NAV_TOP_ALWAYS_VISIBLE_PX = 56;

export interface AutoHideState {
  hidden: boolean;
  /** 当前方向上的累计位移（带符号：向下为正）。 */
  accum: number;
  /** 上次采样方向：1 向下 / -1 向上 / 0 未知。 */
  dir: -1 | 0 | 1;
}

export const INITIAL_AUTO_HIDE_STATE: AutoHideState = { hidden: false, accum: 0, dir: 0 };

export function nextAutoHideState(
  state: AutoHideState,
  dy: number,
  scrollY: number,
  keyboardOpen: boolean,
): AutoHideState {
  // 键盘态：底栏必须留给用户（否则输入框下方的可视区无处可点）。暂停 auto-hide。
  if (keyboardOpen) {
    return state.hidden || state.accum !== 0 || state.dir !== 0
      ? { hidden: false, accum: 0, dir: 0 }
      : state;
  }
  if (scrollY <= NAV_TOP_ALWAYS_VISIBLE_PX) {
    return state.hidden || state.accum !== 0 || state.dir !== 0
      ? { hidden: false, accum: 0, dir: 0 }
      : state;
  }
  if (dy === 0) return state;

  const dir: -1 | 1 = dy > 0 ? 1 : -1;
  const accum = state.dir === dir ? state.accum + dy : dy;

  if (accum >= NAV_HIDE_AFTER_PX) return { hidden: true, accum: 0, dir };
  if (accum <= -NAV_SHOW_AFTER_PX) return { hidden: false, accum: 0, dir };
  return { hidden: state.hidden, accum, dir };
}
