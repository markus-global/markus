/**
 * 右栏终端的焦点守卫判据（纯函数，可单测）。
 *
 * Owner 2026-12-23 报的 bug：终端里执行命令时突然失去焦点，命令跑完后
 * 键盘敲不进去，必须鼠标点一下终端才能继续输入。
 *
 * 失焦之后焦点有两种去向，只修其中一种：
 *   · 焦点落在**别的真实元素**上（聊天输入框 / 搜索框 / 右栏按钮）——
 *     用户（或程序）明确把焦点给了谁，就尊重谁，不抢；
 *   · 焦点**悬空**（body / null）—— 没有任何元素接管。若这次悬空是
 *     **指针点击**造成的（点了聊天气泡等不可聚焦处），那是用户的选择，
 *     不抢（保住 W49：点聊天区后 j/k 仍是列表导航，不会被终端劫持）；
 *     若**没有近期指针事件**（xterm 内部 textarea 被替换 / 程序性 blur，
 *     命令输出期间常见），就把焦点还给终端 —— 这正是 bug 的形态。
 */

/** 指针点击后多久以内的悬空视为「用户点的」，不抢焦点。 */
export const TERMINAL_FOCUS_POINTER_GRACE_MS = 350;

export function shouldReclaimTerminalFocus(args: {
  /** focusout 之后的 document.activeElement。 */
  active: Element | null;
  /** document.body（悬空的判据：active === body 或 null）。 */
  body: Element;
  /** 距最近一次 document 级 pointerdown 的毫秒数；从未发生过给 Infinity。 */
  msSincePointerDown: number;
}): boolean {
  const { active, body, msSincePointerDown } = args;
  // 焦点去了别的真实元素 → 尊重，不抢。
  if (active && active !== body) return false;
  // 刚发生过指针点击 → 悬空是用户的选择，不抢。
  if (msSincePointerDown < TERMINAL_FOCUS_POINTER_GRACE_MS) return false;
  return true;
}