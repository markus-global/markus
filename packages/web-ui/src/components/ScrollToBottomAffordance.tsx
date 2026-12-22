/**
 * ScrollToBottomAffordance —— 聊天视口的「回到底部」浮标。
 *
 * **可见性不在这里判定**：唯一写者是 `Team.tsx#syncScrollAffordance` +
 * `lib/chatScrollFollow.ts#shouldShowScrollAffordance`（离底超过半个视口高才可见，
 * 接管与否都一样；Owner 2026-12-22）。本组件只负责「可见时长什么样」，因此可以单独
 * 做可见性渲染测试，不必拉起整个 Team 页面。
 *
 * 文案由调用方用 `t()` 计算后传入，i18n 键仍只出现在 Team.tsx（keys 扫描的口径不变）。
 */

export interface ScrollToBottomAffordanceProps {
  /** 是否可见（由单一写者决定）。 */
  show: boolean;
  /** 离开底部期间的新消息数；> 0 时显示「N 条新消息」。 */
  newMsgCount: number;
  /** t('page.scrollToBottom') */
  label: string;
  /** t('page.newMessages', { count }) */
  newMsgLabel: string;
  onClick: () => void;
}

export function ScrollToBottomAffordance({
  show,
  newMsgCount,
  label,
  newMsgLabel,
  onClick,
}: ScrollToBottomAffordanceProps) {
  if (!show) return null;
  return (
    // Must contribute ZERO height to the scroll content. Whether this affordance
    // is shown is decided by `scrollHeight - clientHeight - scrollTop`; if it
    // occupies space inside the scroller, showing it grows scrollHeight by its own
    // height (measured: 42px), which flips the decision that governs it — a
    // bistable loop right around the threshold, visible as endless flicker.
    // So: a zero-height sticky anchor, the pill absolutely positioned inside it.
    <div className="sticky bottom-0 z-20 h-0 pointer-events-none" data-testid="scroll-to-bottom-anchor">
      {/* 靠右：这是「去往下」的控件，靠右侧拇指区比居中更顺手，也不挡读正文。 */}
      <div className="absolute inset-x-0 bottom-2 flex justify-end pr-4">
        <button
          type="button"
          data-testid="scroll-to-bottom"
          onClick={onClick}
          className="pointer-events-auto flex items-center gap-1.5 px-3.5 py-2 bg-brand-600 text-on-brand rounded-full shadow-lg hover:bg-brand-500 transition-colors text-xs font-medium"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="6 9 12 15 18 9" /></svg>
          {newMsgCount > 0 ? newMsgLabel : label}
        </button>
      </div>
    </div>
  );
}
