import { useState } from 'react';
import type { ChatTurn } from '../lib/chatTurns.ts';

/**
 * TurnRail —— 聊天区左侧的「轮次导航轨」（Owner 2026-12-22）。
 *
 * 一横一横的小刻度 = 一轮（用户提问 + agent 回复）；当前所在轮次用更宽、更深的那一条
 * 表示；悬停显示浮窗：**用户问题一行 + agent 回答三行**；点击跳到该轮起点。
 *
 * 本组件只负责「长什么样 + 悬停状态」；轮次数据来自 lib/chatTurns，跳转（滚动）由
 * Team.tsx 的 onSelect 负责（复用「跳到某条消息」那条滚动意图链）。
 */
export function TurnRail({
  turns,
  activeIndex,
  onSelect,
  labelFor,
}: {
  turns: ChatTurn[];
  activeIndex: number;
  onSelect: (turn: ChatTurn) => void;
  /** 无障碍标签（第 n 轮）—— 文案由调用方用 t() 算好。 */
  labelFor: (n: number) => string;
}) {
  const [hover, setHover] = useState<number | null>(null);

  // 单轮（或空）没有「切换」可言：不画轨。
  if (turns.length < 2) return null;

  // 轨道高度：随轮次数增长，但封顶 360px（再多就按比例压缩刻度间距）。
  const height = Math.max(48, Math.min(360, turns.length * 14));
  const slot = height / turns.length;
  const tickBox = Math.max(slot, 5);
  const hovered = hover !== null ? turns[hover] : undefined;
  // 浮窗半高约 52px：首尾刻度处把浮窗夹回轨道内，避免被裁。
  const popoverTop = hover !== null
    ? Math.min(height - 52, Math.max(52, hover * slot + slot / 2))
    : 0;

  return (
    <nav
      data-turn-rail
      aria-label="turns"
      className="pointer-events-auto relative w-6"
      style={{ height }}
      onMouseLeave={() => setHover(null)}
    >
      {turns.map((turn, i) => {
        const active = i === activeIndex;
        const isHover = i === hover;
        return (
          <button
            key={turn.anchorMessageId}
            type="button"
            data-turn-tick={i}
            aria-label={labelFor(i + 1)}
            aria-current={active ? 'true' : undefined}
            onClick={() => onSelect(turn)}
            onMouseEnter={() => setHover(i)}
            onFocus={() => setHover(i)}
            onBlur={() => setHover((h) => (h === i ? null : h))}
            className="absolute left-0 flex w-6 cursor-pointer items-center justify-center focus-visible:outline-none"
            style={{ top: i * slot, height: tickBox }}
          >
            <span
              aria-hidden="true"
              className={`block rounded-full transition-all duration-150 ${
                active
                  ? 'h-[3px] w-[18px] bg-fg-primary'
                  : isHover
                    ? 'h-[2px] w-[14px] bg-fg-secondary'
                    : 'h-[2px] w-[10px] bg-fg-tertiary/30'
              }`}
            />
          </button>
        );
      })}

      {hovered && (
        <div
          role="tooltip"
          data-turn-rail-popover
          className="pointer-events-none absolute left-full z-30 ml-2 w-[300px] rounded-2xl border border-border-default bg-surface-primary px-3.5 py-2.5 shadow-xl"
          style={{ top: popoverTop, transform: 'translateY(-50%)' }}
        >
          {hovered.question && (
            <div className="truncate text-[13px] font-semibold text-fg-primary">{hovered.question}</div>
          )}
          {hovered.answer && (
            <div className={`line-clamp-3 break-words text-[12px] leading-[18px] text-fg-secondary ${hovered.question ? 'mt-1' : ''}`}>
              {hovered.answer}
            </div>
          )}
          {!hovered.question && !hovered.answer && (
            <div className="text-[12px] text-fg-tertiary">…</div>
          )}
        </div>
      )}
    </nav>
  );
}
