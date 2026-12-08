/**
 * W10(MB-1)：视口断点 token 的唯一事实源。
 *
 * review 前「移动端 = max-width:767px」这一事实硬编码在三处
 * （hooks/useIsMobile.ts、App.tsx resolveForViewport、index.css @media），
 * 另有 640px 第二轴（MarkdownMessage useIsNarrow 手写 matchMedia）未登记——
 * 改一次断点要同步多处且无人提醒。本模块是 TS 侧唯一出口；index.css
 * 无法 import TS，用注释锚回这里。守卫：src/lib/breakpoints.test.ts（源扫描）。
 *
 * 对齐事实（勿破坏）：MOBILE_MAX_PX=767 与 Tailwind `md`(min-width:768px)
 * 互补——`md:` 前缀与 isMobile 在 768px 同步翻转。
 */

/** 移动分支判定上界（与 Tailwind md=768px 互补）。 */
export const MOBILE_MAX_PX = 767;

/** 移动分支的 matchMedia 查询串——useIsMobile 与 App.resolveForViewport 共用同一份。 */
export const MOBILE_MQL = `(max-width: ${MOBILE_MAX_PX}px)`;

/**
 * 窄视口次轴上界（Tailwind sm=640px 的补集），供 MarkdownMessage 图文切换等消费。
 * 原先是 MarkdownMessage 里手写的 `breakpoint = 640` 字面量。
 */
export const NARROW_MAX_PX = 639;