/**
 * Which detail slot is open — ONE derivation, unit-tested.
 *
 * History (2026-11-28, Owner-reported blank right pane): the page used to gate the right panel
 * with `hasDetail = mode !== 'closed'`, which was written when "panel open" implied "a panel with
 * content". Clicking a project then started setting `mode = 'project'` (its detail panel lives on
 * the LEFT), so the right container rendered while none of its content branches matched — an empty
 * column that also squeezed the item list.
 *
 * The three-state confusion came from re-deriving "is something open?" from a mode enum in two
 * places. It is answered once, here.
 *
 * W54（Owner 2026-12-08）：项目详情也走右侧。
 * Owner 2026-12-22：详情槽整体退役 —— 项目详情成为弹窗（ProjectDetailModal），
 * 任务 / 需求 / 空态详情也成为弹窗（DetailModalShell）。'project' 模式随之消失，
 * 剩下的 'item' / 'empty' 只决定详情是否挂载。
 *
 * Owner 2027-01-01：移动端详情不再是弹窗 —— 手机上弹窗本身也是铺满全屏（和页面同
 * 一个效果），但 portal 浮层会让手势/滚动和背后的待办列表打架（里面的内容没滚、
 * 外面的列表反而被滚），退出后列表滚动位置还保不住。移动端改渲染**页内整页**
 * （surface='page'，非 portal），列表保持挂载仅隐藏，退出时恢复滚动位置。
 * 桌面端仍是弹窗（surface='modal'）。
 */
export type RightDetailMode = 'closed' | 'item' | 'empty';

/**
 * 详情的呈现形态：
 *  - 'modal'  桌面端弹窗（DetailModalShell，portal 到 body）
 *  - 'page'   移动端页内整页（列表隐藏、不进 portal）
 *  - 'none'   没有要渲染的详情
 */
export type DetailSurface = 'none' | 'modal' | 'page';

export interface DetailSlots {
  /** 详情是否挂载（item / empty 共用）。 */
  showDetailSlot: boolean;
  /** 详情呈现形态：桌面 = 弹窗，移动端 = 整页。 */
  surface: DetailSurface;
}

export function resolveDetailSlots(opts: {
  isMobile: boolean;
  mode: RightDetailMode;
  hasSelectedItem: boolean;
  mobileShowDetail: boolean;
}): DetailSlots {
  if (opts.isMobile) {
    return opts.mobileShowDetail
      ? { showDetailSlot: true, surface: 'page' }
      : { showDetailSlot: false, surface: 'none' };
  }
  const showDetailSlot =
    opts.mode === 'empty'
    || (opts.mode === 'item' && opts.hasSelectedItem);
  return { showDetailSlot, surface: showDetailSlot ? 'modal' : 'none' };
}
