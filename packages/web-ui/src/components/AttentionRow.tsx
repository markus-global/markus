/**
 * 「需要你的关注」的**一行** —— 概览卡片与「查看全部」弹窗共用这一份实现。
 *
 * 曾经卡片自己内联了一整段行渲染；弹窗要展示同一批行时，复制一份必然漂移
 * （颜色、优先级文案、截断方式各写各的）。所以行的视觉只在这里：
 *   · `ATTENTION_VIEW` — kind → 色调 + 图标；
 *   · `PRIORITY_CHIP` — 只有 urgent 占色（红 = 真紧急），其余中性；
 *   · 标题两行封顶 + `title` 悬浮提示（单行截断 + 无提示 ⇒ 长标题永远看不全，
 *     移动端没有 hover 更是彻底读不到）；
 *   · 优先级走 `common:priority.*` 的 i18n（不再把 `high` 原样印在中文界面上）。
 */
import { useTranslation } from 'react-i18next';
import { formatWaiting, type AttentionItem, type AttentionKind } from '../lib/attentionQueue.ts';
import { NamedIcon } from '../lib/namedIcons.tsx';
import { TONE, type Tone } from '../lib/tone.ts';

export const ATTENTION_VIEW: Record<AttentionKind, { tone: Tone; iconName: string }> = {
  // 四类「在等你」全用 attention 紫：颜色只回答「需不需要我」，具体是什么事由图标 + 文案说。
  agent_question: { tone: 'attention', iconName: 'help-circle' },
  approval_request: { tone: 'attention', iconName: 'check-circle' },
  requirement_approval: { tone: 'attention', iconName: 'file-check' },
  task_review: { tone: 'attention', iconName: 'clipboard-check' },
  // 卡住（等外部/依赖）与出错各有自己的含义，不能和「等你」混成一个颜色。
  blocked_hold: { tone: 'blocked', iconName: 'circle-pause' },
  task_failed: { tone: 'danger', iconName: 'circle-x' },
  // 未读消息：只是消息，不要求你动手 → 中性灰。
  unread_message: { tone: 'neutral', iconName: 'message-square' },
};

/** 优先级 chip：**只有 urgent 占色**（红 = 真紧急），其余一律中性。 */
export const PRIORITY_CHIP: Record<string, string> = {
  urgent: TONE.danger.chip,
  high: 'bg-surface-overlay text-fg-secondary font-semibold',
  medium: 'bg-surface-overlay text-fg-secondary',
  low: 'bg-surface-overlay text-fg-tertiary',
  none: 'bg-surface-overlay text-fg-tertiary',
};

export function AttentionRow({
  item,
  now,
  onOpen,
  fullTitle = false,
}: {
  item: AttentionItem;
  /** 当前时刻（毫秒）：等待时长的格式化基准。调用方每分钟刷新一次，不在渲染里取时钟。 */
  now: number;
  onOpen: (item: AttentionItem) => void;
  /** 弹窗（查看全部）里不截断标题 —— 那里就是来读全称的。卡片里两行封顶。 */
  fullTitle?: boolean;
}) {
  const { t } = useTranslation(['home', 'common']);
  const view = ATTENTION_VIEW[item.kind];
  return (
    <button
      type="button"
      data-attention-row={item.kind}
      data-attention-new={item.isNew ? '1' : '0'}
      onClick={() => onOpen(item)}
      className="group w-full flex items-start gap-2.5 px-3 py-2.5 rounded-xl hover:bg-surface-overlay/40 transition-colors text-left"
    >
      {/* 行首竖条 = 「比上次访问新」。不是动画：动画会一直抢注意力。 */}
      <span
        aria-hidden
        className={`w-1 self-stretch rounded-full shrink-0 ${item.isNew ? 'bg-brand-500' : 'bg-transparent'}`}
      />
      <span className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${TONE[view.tone].chip}`}>
        <NamedIcon name={view.iconName} size={15} />
      </span>
      <span className="flex-1 min-w-0">
        <span className="flex items-start gap-2">
          <span
            title={item.title}
            className={`text-xs font-medium text-fg-primary leading-5 break-words min-w-0 flex-1 ${fullTitle ? '' : 'line-clamp-2'}`}
          >
            {item.title}
          </span>
          {item.priority !== 'none' && (
            <span className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-semibold ${PRIORITY_CHIP[item.priority] ?? PRIORITY_CHIP.none}`}>
              {t(`common:priority.${item.priority}`, { defaultValue: item.priority })}
            </span>
          )}
        </span>
        <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-fg-tertiary min-w-0">
          <span className="shrink-0">{t(`attention.kind.${item.kind}`)}</span>
          <span>·</span>
          <span className="tabular-nums shrink-0">{formatWaiting(item, now)}</span>
          {item.meta && (
            <>
              <span>·</span>
              <span className="truncate" title={item.meta}>{item.meta}</span>
            </>
          )}
        </span>
      </span>
      <span className={`shrink-0 text-[11px] font-medium px-2.5 py-1 rounded-lg transition-colors ${TONE[view.tone].btn}`}>
        {t(`attention.act.${item.kind}`)}
      </span>
    </button>
  );
}
