/**
 * Composer 自增高：测量 + 写回的**唯一**实现。
 *
 * 为什么值得单独一个模块（Owner 2026-12-10 报障：「有文字时高度没有自动增长，
 * 会闪一下正确的高度，然后又会回到初始高度」）：
 * 旧实现在 `Team.tsx` 里内联，顺序是
 *
 *     el.style.height = 'auto';      // 测量手段
 *     const h = …el.scrollHeight…;
 *     if (h === last) return;        // ← 守卫在这之后
 *     el.style.height = `${h}px`;
 *
 * 一旦「算出来的高度和上次一样」，它就在写完 `auto` 之后直接 return ——
 * DOM 被留在 `height:auto` 上，textarea 立刻缩回 `rows` 决定的**初始高度**。
 * 用户看到的就是「闪一下正确高度，然后缩回去」。
 *
 * 判据：`height='auto'` 只是测量手段，**任何出口都必须以显式 px 收尾**。
 * 把这段从组件里搬出来，就是为了让「跳过写回」这个分支可以用假元素直接测到。
 */

/** 单行紧凑态与空会话起始态的最小高度（px）。 */
export const COMPOSER_MIN_HEIGHT = { compact: 36, roomy: 52 } as const;

/** 只读 `scrollHeight` / 写 `style.height` 的最小面 —— 让测试不必有真实 DOM。 */
export interface AutosizeTarget {
  scrollHeight: number;
  style: { height: string; overflowY: string };
}

export function composerMinHeight(compact: boolean): number {
  return compact ? COMPOSER_MIN_HEIGHT.compact : COMPOSER_MIN_HEIGHT.roomy;
}

/** 纯计算：给定内容高度，得出应写入的高度与溢出策略。 */
export function planComposerHeight(input: {
  scrollHeight: number;
  compact: boolean;
  maxHeight: number;
}): { height: number; overflowY: 'auto' | 'hidden' } {
  const height = Math.max(composerMinHeight(input.compact), Math.min(input.scrollHeight, input.maxHeight));
  return { height, overflowY: height >= input.maxHeight ? 'auto' : 'hidden' };
}

/**
 * 测量并写回，返回本次高度。
 *
 * 注意这里**没有**「高度没变就跳过」的快速返回：旧版正是那条守卫把 `auto` 留在
 * DOM 上。写回同值不产生几何变化，代价只是一次样式赋值 —— 比缩回去便宜得多。
 */
export function applyComposerAutosize(
  el: AutosizeTarget,
  opts: { compact: boolean; maxHeight: number },
): number {
  el.style.height = 'auto';
  const { height, overflowY } = planComposerHeight({
    scrollHeight: el.scrollHeight,
    compact: opts.compact,
    maxHeight: opts.maxHeight,
  });
  if (el.style.overflowY !== overflowY) el.style.overflowY = overflowY;
  el.style.height = `${height}px`;
  return height;
}
