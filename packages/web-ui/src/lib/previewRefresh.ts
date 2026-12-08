/**
 * 右栏预览的「就地刷新」判据（W11 / LN-17）。
 *
 * 右栏有两条完全不同的加载语义，过去被同一段 effect 当成一件事处理：
 *  - identity：用户换了文件 / 标签页 → 换对象，允许一帧 loading 骨架；
 *  - refresh ：同一个对象的内容变了（自动探测到 mtime/size）→ 就地刷新：
 *              旧内容必须留在屏幕上直到新内容到达（原子替换），
 *              并且滚动位置必须保持（用户正在读的那一段不跳）。
 *
 * 判据做成纯函数、滚动读写做成薄适配，是为了让「刷新不回骨架、不复位滚动」
 * 能被单测钉住 —— effect 里的时序测不到，判据可以。
 */
export type PreviewLoadIntent = 'identity' | 'refresh';

/**
 * 同 key 重跑 = 就地刷新（reloadNonce 变的唯一原因）；换 key = 换对象。
 * 首次挂载（previous = null）视为换对象。
 */
export function decidePreviewLoad(
  previousContentKey: string | null,
  nextContentKey: string,
): PreviewLoadIntent {
  if (previousContentKey === null) return 'identity';
  return previousContentKey === nextContentKey ? 'refresh' : 'identity';
}

/** 只有换对象才允许把面板清成骨架；就地刷新保留旧内容。 */
export function shouldEnterLoadingState(intent: PreviewLoadIntent): boolean {
  return intent === 'identity';
}

/** 刷新失败 ≠ 文件不可预览：保留旧内容，不要把用户正在读的东西清掉。 */
export function shouldKeepContentOnError(intent: PreviewLoadIntent): boolean {
  return intent === 'refresh';
}

export interface ScrollBox {
  scrollTop: number;
}

/** 0 / 不可滚动的容器不记为「需要还原」（存 null 让还原成为 no-op）。 */
export function captureScrollTop(el: ScrollBox | null | undefined): number | null {
  if (!el) return null;
  return el.scrollTop > 0 ? el.scrollTop : null;
}

export function restoreScrollTop(el: ScrollBox | null | undefined, top: number | null): boolean {
  if (!el || top === null || top <= 0) return false;
  el.scrollTop = top;
  return true;
}
