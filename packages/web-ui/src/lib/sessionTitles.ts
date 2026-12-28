/**
 * 会话在 tab 栏 / 历史面板里的**默认**标签与 hover tooltip。
 *
 * 从 Team.tsx 抽出（#597）：历史面板抽成 SessionHistoryPanel 组件后，
 * 两个函数必须与 tab 栏共用同一份实现 —— 同一条业务规则在两个呈现点
 * 不能有两种口径。
 */
import type { TFunction } from 'i18next';
import type { ChatSessionInfo } from '../api.ts';
import { ConversationBufferManager } from './ConversationBufferManager.ts';

/**
 * 主会话（isMain）有特殊性：它是与当前 Agent 的一号对话，标签位是它的「身份
 * 锚点」，因此**无论是否被重命名都一律显示「主会话」**，真实标题只在悬停时
 * 露出（见 sessionTabTooltip）。其余会话显示自己的标题。
 */
export function sessionTabTitle(s: ChatSessionInfo, t: TFunction): string {
  if (s.id === ConversationBufferManager.NEW_CHAT_ID) return t('page.newChat');
  if (s.isMain) return t('page.sessionMain');
  return s.title?.trim() || t('page.sessionConversation');
}

/**
 * hover tooltip —— 悬停时显示的完整信息。
 *
 * 两个来源都需要它：① 普通 tab 在 max-w-[180px] 处被截断；② 主会话的默认
 * 标签根本不含真实标题。主会话一旦被命名，悬停显示「主会话 · 真实标题」，
 * 既保留身份锚点又给出全名。
 */
export function sessionTabTooltip(s: ChatSessionInfo, t: TFunction): string {
  const titled = s.title?.trim();
  // "Has a real title" is just "the title is non-empty". It used to also require
  // `!== 'Main'`, a sentinel the storage layer fabricated — structure inferred
  // from a payload value. The storage now leaves the title NULL when there is no
  // real one, so the field alone is authoritative.
  const hasOwnTitle = !!titled;
  if (s.isMain) {
    return hasOwnTitle ? `${t('page.sessionMain')} · ${titled}` : t('page.sessionMain');
  }
  return sessionTabTitle(s, t);
}