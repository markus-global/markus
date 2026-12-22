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
 * 剩下的 'item' / 'empty' 只决定**弹窗**是否挂载；移动端仍由 mobileShowDetail 门控
 * （返回键 / popstate 关弹窗）。
 */
export type RightDetailMode = 'closed' | 'item' | 'empty';

export interface DetailSlots {
  /** 详情弹窗是否挂载（item / empty 共用）。 */
  showDetailSlot: boolean;
}

export function resolveDetailSlots(opts: {
  isMobile: boolean;
  mode: RightDetailMode;
  hasSelectedItem: boolean;
  mobileShowDetail: boolean;
}): DetailSlots {
  if (opts.isMobile) {
    return { showDetailSlot: opts.mobileShowDetail };
  }
  return {
    showDetailSlot:
      opts.mode === 'empty'
      || (opts.mode === 'item' && opts.hasSelectedItem),
  };
}