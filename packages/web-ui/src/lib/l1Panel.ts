/**
 * L1（列表侧栏）几何的唯一出处（W28）。
 *
 * 团队 / 任务 / 产出 三个页面的 L1 是**同一条栏**，宽度必须联动：
 * 同一个 storageKey，所以拖一次三页都变；同一组 min/max，所以某页存的宽度
 * 不会在另一页被悄悄夹窄（此前三页各自 360/400/600 的上限就是这么来的）。
 */
export const L1_PANEL = {
  side: 'left' as const,
  defaultWidth: 280,
  minWidth: 220,
  maxWidth: 400,
  storageKey: 'markus_l1_width',
};
