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
 * W54（Owner 2026-12-08）：**项目详情也走右侧**。此前桌面端把 project 面板放在主体**左侧**
 * 一个独立槽位（showProjectSlot），与需求/任务详情分居两侧 —— 同一种「看详情」的操作
 * 却会有两种落点，鼠标要往不同方向找。现在只有一个右侧详情槽，project / item / empty
 * 共用它（移动端本来就是这样），最多三列不变。
 */
export type RightDetailMode = 'closed' | 'project' | 'item' | 'empty';

export interface DetailSlots {
  /** 右侧详情槽（project / item / empty 共用）。 */
  showDetailSlot: boolean;
}

export function resolveDetailSlots(opts: {
  isMobile: boolean;
  mode: RightDetailMode;
  hasSelectedItem: boolean;
  hasProject: boolean;
  mobileShowDetail: boolean;
}): DetailSlots {
  if (opts.isMobile) {
    return { showDetailSlot: opts.mobileShowDetail };
  }
  return {
    showDetailSlot:
      opts.mode === 'empty'
      // `project` 无选中项目时不能渲染任何东西 —— 当作关闭，不挂空容器。
      || (opts.mode === 'project' && opts.hasProject)
      || (opts.mode === 'item' && opts.hasSelectedItem),
  };
}
