/**
 * 概览「关注」弹窗 —— **一个壳，两个入口，两个默认 tab**（Owner 2026-12-29）：
 *
 *   · 卡片「查看全部 N 条」 → 默认「待办」tab（完整队列，按呈现层分类筛选）
 *   · 卡片「历史」 / 桌面通知点击（`requestHistoryModal`） → 默认「历史」tab
 *     （已结束的审批 + 通知分页，面板本体在 `HistoryPanel`）
 *
 * 之前是两个弹窗：待办队列一个、历史一个。同一件事（"我最近要看的东西"）
 * 拆成两个壳，外观不同（2xl vs lg）、打开方式不同，用户要在两个地方找同一条记录。
 * 合起来之后：壳只负责 遮罩 / 标题 / 顶部分段 / 关闭 / ESC / 滚动锁；
 * 内容按 tab 交给对应的面板，成员判定与取数仍各自唯一：
 *   · 待办 = `deriveInbox` → `buildAttentionQueue`（调用方传入）
 *   · 历史 = `HistoryPanel`（自己取数、分页）
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AttentionItem } from '../lib/attentionQueue.ts';
import {
  ATTENTION_TABS,
  ATTENTION_TAB_LABEL_KEY,
  attentionTabCounts,
  filterAttention,
  type AttentionTab,
} from '../lib/attentionGroups.ts';
import { useBackgroundScrollLock } from '../lib/useBackgroundScrollLock.ts';
import { markNotificationsRead, shouldDeferReadForChatAck } from '../lib/notifyRead.ts';
import { AttentionRow } from './AttentionRow.tsx';
import { HistoryPanel } from './HistoryPanel.tsx';

/** 顶层分段：待办 / 历史。 */
export type AttentionCenterSection = 'todo' | 'history';

export function AttentionCenterModal({
  open,
  onClose,
  initialTab,
  items,
  now,
  onOpenItem,
  userId,
}: {
  open: boolean;
  onClose: () => void;
  /** 入口决定默认 tab：`todo` = 查看全部；`history` = 历史按钮 / 通知点击。 */
  initialTab: AttentionCenterSection;
  items: readonly AttentionItem[];
  now: number;
  onOpenItem: (item: AttentionItem) => void;
  /** 历史面板取数用；无登录态时历史面板不取数（保持原来的行为）。 */
  userId?: string;
}) {
  const { t } = useTranslation(['home', 'common']);
  const [section, setSection] = useState<AttentionCenterSection>(initialTab);
  const [tab, setTab] = useState<AttentionTab>('all');
  /** 每次打开从入口给的默认 tab 开始（不沿用上次停留的顶层 tab）。 */
  const wasOpen = useRef(false);

  useEffect(() => {
    if (open && !wasOpen.current) {
      setSection(initialTab);
      setTab('all');
    }
    wasOpen.current = open;
  }, [open, initialTab]);

  // ESC 关闭 + 背景滚动锁（两个面板共用同一个壳）。
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  useBackgroundScrollLock(open);

  const counts = useMemo(() => attentionTabCounts(items), [items]);
  const visible = useMemo(() => filterAttention(items, tab), [items, tab]);
  const newCount = useMemo(() => items.filter(i => i.isNew).length, [items]);

  // ── 未读消息 tab 的**分类**（Owner 2026-12-29）：agent 单独发的消息 / 任务通知（可一键已读）──
  const msgAgent = useMemo(
    () => (tab === 'messages' ? visible.filter(i => i.messageClass === 'agent') : []),
    [visible, tab],
  );
  const msgTask = useMemo(
    () => (tab === 'messages' ? visible.filter(i => i.messageClass !== 'agent') : []),
    [visible, tab],
  );
  const [marking, setMarking] = useState(false);
  const [markError, setMarkError] = useState<string | null>(null);

  /** 任务通知「全部标为已读」：只标这一组折进去的通知 id（不碰 agent 消息）。 */
  const markTaskRead = async () => {
    const ids = msgTask.flatMap(i =>
      (i.notices ?? []).filter(n => !n.read && !shouldDeferReadForChatAck(n)).map(n => n.id),
    );
    if (ids.length === 0) return;
    setMarking(true);
    setMarkError(null);
    try {
      await markNotificationsRead(ids);
    } catch (e) {
      setMarkError(e instanceof Error ? e.message : String(e));
    } finally {
      setMarking(false);
    }
  };

  if (!open) return null;

  const sectionBtn = (id: AttentionCenterSection, label: string, count?: number) => {
    const isCurrent = section === id;
    return (
      <button
        key={id}
        type="button"
        data-center-tab={id}
        aria-pressed={isCurrent}
        onClick={() => setSection(id)}
        className={`px-2.5 py-1 rounded-full text-xs font-semibold transition-colors flex items-center gap-1.5 shrink-0 ${
          isCurrent ? 'bg-surface-overlay text-fg-primary' : 'text-fg-tertiary hover:text-fg-secondary'
        }`}
      >
        {label}
        {count !== undefined && count > 0 && <span className="tabular-nums opacity-70 font-medium">{count}</span>}
      </button>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 sm:p-6 overflow-hidden overscroll-none"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('attention.title')}
        data-attention-center-modal
        className="w-full max-w-2xl h-[80vh] bg-surface-elevated rounded-2xl shadow-xl overflow-hidden flex flex-col mt-4"
        onClick={e => e.stopPropagation()}
      >
        {/* 顶栏：分段（待办 / 历史）+ 关闭 */}
        <div className="flex items-center justify-between px-4 pt-3 pb-1 shrink-0">
          <div className="flex items-center gap-1 min-w-0">
            {sectionBtn('todo', t('attention.center.todo'), items.length)}
            {sectionBtn('history', t('attention.history'))}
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

        {/* 待办面板 */}
        <div className={`flex-1 min-h-0 flex-col ${section === 'todo' ? 'flex' : 'hidden'}`}>
          <div className="px-4 pb-2.5 shrink-0 flex items-center gap-1 overflow-x-auto">
            {ATTENTION_TABS.map(seg => {
              const isCurrent = tab === seg;
              return (
                <button
                  key={seg}
                  type="button"
                  data-attention-tab={seg}
                  aria-pressed={isCurrent}
                  onClick={() => setTab(seg)}
                  className={`px-2.5 py-1 rounded-full text-[11px] font-medium transition-colors flex items-center gap-1 shrink-0 ${
                    isCurrent ? 'bg-surface-overlay text-fg-primary' : 'text-fg-tertiary hover:text-fg-secondary'
                  }`}
                >
                  {t(ATTENTION_TAB_LABEL_KEY[seg])}
                  <span className="tabular-nums opacity-70">{counts[seg]}</span>
                </button>
              );
            })}
            {newCount > 0 && (
              <span className="ml-auto shrink-0 inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-brand-500/15 text-brand-500">
                {t('attention.newCount', { count: newCount })}
              </span>
            )}
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto scrollbar-thin px-2 pb-3">
            {visible.length === 0 ? (
              <div className="px-3 py-10 text-center text-xs text-fg-tertiary">
                {t('attention.queueModal.empty')}
              </div>
            ) : tab === 'messages' ? (
              /* 未读消息分成两组：agent 单独发的消息 ｜ 任务通知（任务待评审/完成等，可一键已读） */
              <div className="space-y-3">
                {msgAgent.length > 0 && (
                  <div data-msg-group="agent">
                    <div className="px-3 pb-1 text-[11px] font-semibold text-fg-tertiary flex items-center gap-1.5">
                      <span>{t('attention.messages.groupAgent')}</span>
                      <span className="tabular-nums opacity-70">{msgAgent.length}</span>
                    </div>
                    <div className="space-y-1">
                      {msgAgent.map(item => (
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
                  </div>
                )}
                {msgTask.length > 0 && (
                  <div data-msg-group="task">
                    <div className="px-3 pb-1 flex items-center justify-between gap-2">
                      <div className="text-[11px] font-semibold text-fg-tertiary flex items-center gap-1.5">
                        <span>{t('attention.messages.groupTask')}</span>
                        <span className="tabular-nums opacity-70">{msgTask.length}</span>
                      </div>
                      <button
                        type="button"
                        data-mark-task-read
                        onClick={() => { void markTaskRead(); }}
                        disabled={marking}
                        className="text-[11px] font-medium text-brand-400 hover:text-brand-300 px-2 py-0.5 rounded-lg hover:bg-surface-overlay/60 transition-colors disabled:opacity-50 shrink-0"
                      >
                        {marking ? '…' : t('attention.messages.markTaskRead')}
                      </button>
                    </div>
                    {markError && (
                      <div
                        data-mark-task-read-error
                        className="mx-2 mb-1 rounded-lg bg-rose-500/10 text-rose-600 text-[11px] px-3 py-1.5 flex items-center gap-2"
                      >
                        <span className="flex-1">{t('attention.messages.markFailed')}</span>
                        <button
                          type="button"
                          onClick={() => { void markTaskRead(); }}
                          disabled={marking}
                          className="shrink-0 rounded bg-rose-500/15 px-2 py-0.5 font-semibold hover:bg-rose-500/25 disabled:opacity-50"
                        >
                          {t('common:retry')}
                        </button>
                      </div>
                    )}
                    <div className="space-y-1">
                      {msgTask.map(item => (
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
                  </div>
                )}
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

        {/* 历史面板：只在「历史」tab 激活时取数/监听（从「待办」入口进来不额外请求） */}
        <HistoryPanel active={section === 'history'} onClose={onClose} userId={userId} />
      </div>
    </div>
  );
}
