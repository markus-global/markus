/**
 * 「需要你的关注 · 查看全部」弹窗 —— 把概览卡片没放下的那 N 条**原样**列出来。
 *
 * ── 为什么是它，而不是「历史」弹窗 ───────────────────────────────────────
 * 旧实现里「还有 20 条」点开的是 HistoryModal（历史 / 通知 / 审批结果），
 * 那里面根本没有队列的第 6..25 条（待验收、已挂起、失败、未读消息都不在）。
 * 标题写着「还有 20 条」，点进去看到的却是另一个列表 —— 这是错位，不是"有点小问题"。
 *
 * 列表只渲染 `items`（成员/去重/排序仍归 `deriveInbox`），按 tab 做**呈现层**
 * 分类（`lib/attentionGroups.ts`）：全部 / 待你处理 / 异常 / 未读消息。
 * 点一行 = 与卡片同一动作（`onOpenItem`：标已读 + 跳转）。
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AttentionItem } from '../lib/attentionQueue.ts';
import {
  ATTENTION_TABS,
  ATTENTION_TAB_LABEL_KEY,
  attentionTabCounts,
  filterAttention,
  type AttentionTab,
} from '../lib/attentionGroups.ts';
import { AttentionRow } from './AttentionRow.tsx';

export function AttentionQueueModal({
  open,
  onClose,
  items,
  now,
  onOpenItem,
}: {
  open: boolean;
  onClose: () => void;
  items: readonly AttentionItem[];
  now: number;
  onOpenItem: (item: AttentionItem) => void;
}) {
  const { t } = useTranslation(['home', 'common']);
  const [tab, setTab] = useState<AttentionTab>('all');

  // ESC 关闭（与 HistoryModal 同一习惯）+ 背景滚动锁。
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [open, onClose]);

  const counts = useMemo(() => attentionTabCounts(items), [items]);
  const visible = useMemo(() => filterAttention(items, tab), [items, tab]);
  const newCount = useMemo(() => items.filter(i => i.isNew).length, [items]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 sm:p-6 overflow-hidden overscroll-none"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="attention-queue-title"
        data-attention-queue-modal
        className="w-full max-w-2xl h-[80vh] bg-surface-elevated rounded-2xl shadow-xl overflow-hidden flex flex-col mt-4"
        onClick={e => e.stopPropagation()}
      >
        {/* 头 */}
        <div className="flex items-center justify-between px-4 pt-3.5 pb-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <span aria-hidden className="w-2 h-2 rounded-full bg-violet-500 shrink-0" />
            <h3 id="attention-queue-title" className="text-sm font-semibold text-fg-primary truncate">
              {t('attention.queueModal.title')}
            </h3>
            <span className="text-[11px] text-fg-tertiary tabular-nums shrink-0">
              {t('attention.queueCount', { count: items.length })}
            </span>
            {newCount > 0 && (
              <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-brand-500/15 text-brand-500 shrink-0">
                {t('attention.newCount', { count: newCount })}
              </span>
            )}
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-surface-overlay text-fg-tertiary shrink-0"
            aria-label={t('common:close')}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        {/* 分类 tab：呈现层词汇（见 lib/attentionGroups.ts），不重判成员 */}
        <div className="px-4 pb-2.5 shrink-0 flex items-center gap-1 overflow-x-auto">
          {ATTENTION_TABS.map(seg => {
            const active = tab === seg;
            return (
              <button
                key={seg}
                type="button"
                data-attention-tab={seg}
                aria-pressed={active}
                onClick={() => setTab(seg)}
                className={`px-2.5 py-1 rounded-full text-[11px] font-medium transition-colors flex items-center gap-1 shrink-0 ${
                  active ? 'bg-surface-overlay text-fg-primary' : 'text-fg-tertiary hover:text-fg-secondary'
                }`}
              >
                {t(ATTENTION_TAB_LABEL_KEY[seg])}
                <span className="tabular-nums opacity-70">{counts[seg]}</span>
              </button>
            );
          })}
        </div>

        {/* 列表 */}
        <div className="flex-1 min-h-0 overflow-y-auto scrollbar-thin px-2 pb-3">
          {visible.length === 0 ? (
            <div className="px-3 py-10 text-center text-xs text-fg-tertiary">
              {t('attention.queueModal.empty')}
            </div>
          ) : (
            <div className="space-y-1">
              {visible.map(item => (
                <AttentionRow
                  key={item.id}
                  item={item}
                  now={now}
                  fullTitle
                  onOpen={it => {
                    onClose();
                    onOpenItem(it);
                  }}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
