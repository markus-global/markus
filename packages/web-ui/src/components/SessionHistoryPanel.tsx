/**
 * SessionHistoryPanel — 1:1 聊天的浮动历史面板（从 Team.tsx 抽出，#597）。
 *
 * 抽出动机：① issue #597 要给每个会话加 Delete 动作，内联在 2200 行的
 * Team.tsx 里无法单测；② 面板是纯呈现 + 回调，状态（sessions / renaming /
 * active）全部由 Team.tsx 持有，删除后的状态演算在 lib/sessionDelete.ts。
 *
 * 交互口径：
 * - 每行 hover 出现 Rename（主会话除外，与旧行为一致）与 **Delete（所有行，
 *   含主会话）**；
 * - Delete 先弹确认（ConfirmModal，样式与群聊删除一致），confirm 才回调
 *   `onDeleteSession`；面板自身不调 API；
 * - 时间戳按 今天 / 昨天 / 7 天内 / 更早 分组（与旧内联实现同一口径）。
 */
import { useState, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChatSessionInfo } from '../api.ts';
import { ConfirmModal } from './ConfirmModal.tsx';
import { ListLoading } from './AsyncState.tsx';
import { sessionTabTitle, sessionTabTooltip } from '../lib/sessionTitles.ts';

export interface SessionHistoryPanelProps {
  /** 面板容器 ref —— Team.tsx 的 outside-click 关闭依赖它。 */
  panelRef: Ref<HTMLDivElement>;
  sessions: ChatSessionInfo[];
  sessionsLoading: boolean;
  sessionsHasMore: boolean;
  sessionsLoadingMore: boolean;
  sessionsTotal: number;
  /** 正在行内重命名的会话 id（null = 无）。 */
  renamingSessionId: string | null;
  renamingDraft: string;
  activeSessionId: string | null;
  onClose: () => void;
  onSelectSession: (s: ChatSessionInfo) => void;
  onStartRename: (s: ChatSessionInfo) => void;
  onSubmitRename: (s: ChatSessionInfo) => void;
  onCancelRename: () => void;
  onRenameDraftChange: (value: string) => void;
  onLoadMore: () => void;
  /** 确认弹窗通过后才回调；API 调用与状态更新由 Team.tsx 负责。 */
  onDeleteSession: (s: ChatSessionInfo) => void;
}

export function SessionHistoryPanel(props: SessionHistoryPanelProps) {
  const {
    panelRef, sessions, sessionsLoading, sessionsHasMore, sessionsLoadingMore,
    sessionsTotal, renamingSessionId, renamingDraft, activeSessionId,
    onClose, onSelectSession, onStartRename, onSubmitRename, onCancelRename,
    onRenameDraftChange, onLoadMore, onDeleteSession,
  } = props;
  const { t } = useTranslation(['team', 'common']);
  // 待确认删除的会话（null = 无弹窗）。
  const [pendingDelete, setPendingDelete] = useState<ChatSessionInfo | null>(null);

  return (
    <div
      ref={panelRef}
      className="absolute right-4 top-full mt-1 w-72 max-h-[420px] bg-surface-secondary border border-border-default rounded-xl shadow-2xl shadow-black/40 z-50 flex flex-col overflow-hidden"
    >
      <div className="px-4 py-3 border-b border-border-default flex items-center justify-between">
        <span className="text-xs font-semibold text-fg-secondary uppercase tracking-wider">{t('page.historyTitle')}</span>
        <button onClick={onClose} className="text-fg-tertiary hover:text-fg-secondary text-xs"><IconX /></button>
      </div>
      <div className="flex-1 overflow-y-auto p-2">
        {sessionsLoading && sessions.length === 0 ? (
          <ListLoading rows={3} variant="skeleton" className="px-2 py-2" />
        ) : sessions.length === 0 ? (
          <div className="text-xs text-fg-tertiary text-center py-6">{t('page.noConversationsYet')}</div>
        ) : null}
        {(() => {
          const now = new Date();
          const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
          const yesterdayStart = todayStart - 86400000;
          const weekStart = todayStart - 7 * 86400000;
          const groups: Array<{ label: string; items: ChatSessionInfo[] }> = [];
          const today: ChatSessionInfo[] = [];
          const yesterday: ChatSessionInfo[] = [];
          const week: ChatSessionInfo[] = [];
          const older: ChatSessionInfo[] = [];
          for (const s of sessions) {
            const msgTime = new Date(s.lastMessageAt).getTime();
            if (msgTime >= todayStart) today.push(s);
            else if (msgTime >= yesterdayStart) yesterday.push(s);
            else if (msgTime >= weekStart) week.push(s);
            else older.push(s);
          }
          if (today.length > 0) groups.push({ label: t('page.dateToday'), items: today });
          if (yesterday.length > 0) groups.push({ label: t('page.dateYesterday'), items: yesterday });
          if (week.length > 0) groups.push({ label: t('page.datePrevious7Days'), items: week });
          if (older.length > 0) groups.push({ label: t('page.dateOlder'), items: older });
          return groups.map(g => (
            <div key={g.label} className="mb-2">
              <div className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider px-3 py-1.5">{g.label}</div>
              {g.items.map(s => (
                <div
                  key={s.id}
                  data-session-row-id={s.id}
                  className={`w-full text-left px-3 py-2 rounded-lg text-xs mb-0.5 transition-colors ${
                    s.id === activeSessionId ? 'bg-brand-600/20 text-brand-500' : 'hover:bg-surface-elevated'
                  }`}
                >
                  {renamingSessionId === s.id ? (
                    <div className="flex items-center gap-1.5">
                      <input
                        autoFocus
                        value={renamingDraft}
                        onChange={(e) => onRenameDraftChange(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') { e.stopPropagation(); void onSubmitRename(s); }
                          if (e.key === 'Escape') onCancelRename();
                        }}
                        onClick={(e) => e.stopPropagation()}
                        placeholder={s.isMain ? t('page.sessionMain') : (s.title || t('page.sessionConversation'))}
                        className="w-full bg-surface-primary border border-brand-500/50 rounded-md px-2 py-1 text-xs text-fg-primary outline-none focus:ring-1 focus:ring-brand-500/50"
                      />
                      <button
                        onClick={(e) => { e.stopPropagation(); void onSubmitRename(s); }}
                        className="text-brand-400 hover:text-brand-300 shrink-0"
                        title={t('common:save')}
                      >
                        <IconCheck />
                      </button>
                      <button
                        onClick={(e) => { e.stopPropagation(); onCancelRename(); }}
                        className="text-fg-tertiary hover:text-fg-secondary shrink-0"
                        title={t('common:cancel')}
                      >
                        <IconXSmall />
                      </button>
                    </div>
                  ) : (
                    <button
                      onClick={() => onSelectSession(s)}
                      title={sessionTabTooltip(s, t)}
                      className="w-full text-left group/session"
                    >
                      <div className="truncate font-medium flex items-center gap-1">
                        {s.isMain && <span className="text-[10px] text-brand-500 opacity-80">●</span>}
                        <span className="truncate">{sessionTabTitle(s, t)}</span>
                        {!s.isMain && (
                          <span
                            role="button"
                            tabIndex={0}
                            data-session-rename
                            onClick={(e) => { e.stopPropagation(); onStartRename(s); }}
                            onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); onStartRename(s); } }}
                            className="opacity-0 group-hover/session:opacity-100 transition-opacity ml-auto text-fg-tertiary hover:text-brand-400 shrink-0"
                            title={t('page.renameSession')}
                          >
                            <IconPencil />
                          </span>
                        )}
                        {/* #597 — Delete：所有会话（含主会话）都有删除入口。 */}
                        <span
                          role="button"
                          tabIndex={0}
                          data-session-delete
                          onClick={(e) => { e.stopPropagation(); setPendingDelete(s); }}
                          onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); setPendingDelete(s); } }}
                          className={`opacity-0 group-hover/session:opacity-100 transition-opacity text-fg-tertiary hover:text-red-400 shrink-0 ${s.isMain ? 'ml-auto' : ''}`}
                          title={t('page.deleteSession')}
                        >
                          <IconTrash />
                        </span>
                      </div>
                      <div className="text-fg-tertiary text-[10px] mt-0.5">{new Date(s.lastMessageAt).toLocaleString()}</div>
                    </button>
                  )}
                </div>
              ))}
            </div>
          ));
        })()}
        {sessionsHasMore && (
          <button
            onClick={onLoadMore}
            disabled={sessionsLoadingMore}
            data-sessions-load-more
            className="w-full text-center text-[11px] text-fg-tertiary hover:text-brand-400 py-2 rounded-lg transition-colors disabled:opacity-50"
          >
            {sessionsLoadingMore ? t('page.loadingEarlierMessages') : `${t('page.loadMoreSessions')} (${sessions.length}/${sessionsTotal})`}
          </button>
        )}
      </div>

      {pendingDelete && (
        <ConfirmModal
          title={t('modals.deleteSession.title')}
          message={t('modals.deleteSession.message', { title: sessionTabTitle(pendingDelete, t) })}
          confirmLabel={t('modals.deleteSession.confirm')}
          onConfirm={() => { const s = pendingDelete; setPendingDelete(null); onDeleteSession(s); }}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </div>
  );
}

// ── 行内小图标（与旧内联实现同一组 svg，抽出后保持视觉不变） ─────────────

function IconX() {
  return <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>;
}
function IconXSmall() {
  return <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>;
}
function IconCheck() {
  return <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6L9 17l-5-5" /></svg>;
}
function IconPencil() {
  return <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" /></svg>;
}
function IconTrash() {
  return <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18" /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" /><path d="M10 11v6" /><path d="M14 11v6" /></svg>;
}