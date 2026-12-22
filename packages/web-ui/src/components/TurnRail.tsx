import { useEffect, useRef, useState } from 'react';
import type { ChatTurn } from '../lib/chatTurns.ts';

/**
 * TurnRail —— 聊天区左侧的「轮次导航轨」（Owner 2026-12-22）。
 *
 * 一横一横的小刻度 = 一轮（用户提问 + agent 回复）；当前所在轮次用更宽、更深的那一条
 * 表示；悬停显示浮窗：**用户问题一行 + agent 回答三行**；点击跳到该轮起点。
 *
 * 轮次多时（Owner 2026-12-22）：刻度不再被压扁——每条刻度固定 `TURN_TICK_SLOT` 高，
 * 轨道高度封顶 `TURN_RAIL_MAX_HEIGHT`，超出部分**在轨道内上下滚动**（滚轮/触控板），
 * 当前轮次的刻度自动滚进视野。浮窗挂在滚动区外（滚动区 overflow 会裁切它）。
 *
 * 本组件只负责「长什么样 + 悬停状态」；轮次数据来自 lib/chatTurns，跳转（滚动）由
 * Team.tsx 的 onSelect 负责（复用「跳到某条消息」那条滚动意图链）。
 */
export const TURN_TICK_SLOT = 14;
export const TURN_RAIL_MAX_HEIGHT = 320;

export function TurnRail({
  turns,
  activeIndex,
  onSelect,
  labelFor,
  maxHeight = TURN_RAIL_MAX_HEIGHT,
}: {
  turns: ChatTurn[];
  activeIndex: number;
  onSelect: (turn: ChatTurn) => void;
  /** 无障碍标签（第 n 轮）—— 文案由调用方用 t() 算好。 */
  labelFor: (n: number) => string;
  /**
   * 轨道最大高度 = 调用方按**可用纵向空间**（消息视口高）算好的预算（Owner 2026-12-22）。
   * 默认 TURN_RAIL_MAX_HEIGHT；窗口矮时调用方把它调小，避免刻度盖到输入框上。
   */
  maxHeight?: number;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);

  // 空间不够（< 48px，连 3 条刻度都放不下）就不画轨，绝不溢出视口。
  const height = Math.min(maxHeight, Math.max(48, turns.length * TURN_TICK_SLOT));

  // 当前轮次的刻度滚进视野（只随 activeIndex 变；用户自己滚轨道不触发）。
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || activeIndex < 0) return;
    const top = activeIndex * TURN_TICK_SLOT;
    const bottom = top + TURN_TICK_SLOT;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight;
  }, [activeIndex]);

  // 单轮（或空）没有「切换」可言：不画轨；可用高度不足以画轨也不画。
  if (turns.length < 2 || maxHeight < 48) return null;

  const contentHeight = turns.length * TURN_TICK_SLOT;
  const hovered = hover !== null ? turns[hover] : undefined;
  // 浮窗在滚动区外：按刻度在**可见窗口内**的位置算（扣掉 scrollTop），并夹回轨内。
  const edge = Math.min(56, height / 2);
  const popoverTop = hover !== null
    ? Math.min(height - edge, Math.max(edge, hover * TURN_TICK_SLOT - scrollTop + TURN_TICK_SLOT / 2))
    : 0;

  return (
    <nav
      data-turn-rail
      aria-label="turns"
      className="pointer-events-auto relative w-6"
      style={{ height }}
      onMouseLeave={() => setHover(null)}
    >
      <div
        ref={scrollRef}
        data-turn-rail-scroll
        className="scrollbar-hide h-full overflow-y-auto"
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      >
        <div className="relative" style={{ height: contentHeight }}>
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
                style={{ top: i * TURN_TICK_SLOT, height: TURN_TICK_SLOT }}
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
        </div>
      </div>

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
