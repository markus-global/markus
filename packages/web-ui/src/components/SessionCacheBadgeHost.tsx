/**
 * SessionCacheBadgeHost —— 气泡底部的读数挂载点：按 (sessionId, messageId) 拉取
 * **那一条气泡所属那一轮**的前缀缓存读数并渲染 SessionCacheBadge。
 *
 * 为什么单独一个组件：Team.tsx 很大，拉取逻辑必须有一个可独立挂载、可测的宿主。
 * 读数绑定到气泡（`?messageId=`）而不是会话累计：气泡下的数字必须能和气泡对上。
 * 失败静默为 null（badge 不渲染），绝不编 0%。
 */
import { useEffect, useState } from 'react';
import { type SessionCacheMetrics } from '../api.ts';
import { getMessageUsageBatched } from '../lib/messageUsageBatch.ts';
import { SessionCacheBadge } from './SessionCacheBadge.tsx';
import { TurnUsageBadge } from './TurnUsageBadge.tsx';

export interface SessionCacheBadgeHostProps {
  sessionId: string | null | undefined;
  /** 这枚徽章归属的气泡（消息 id）：读数绑定到这条回复那一轮。 */
  messageId?: string | null;
  /** 未建会话的占位 id（如 NEW_CHAT_PLACEHOLDER_ID），不发起请求。 */
  placeholderId?: string;
}

export function SessionCacheBadgeHost({ sessionId, messageId, placeholderId }: SessionCacheBadgeHostProps) {
  const [metrics, setMetrics] = useState<SessionCacheMetrics | null>(null);

  useEffect(() => {
    if (!sessionId || !messageId || (placeholderId && sessionId === placeholderId)) {
      setMetrics(null);
      return;
    }
    let cancelled = false;
    getMessageUsageBatched(sessionId, messageId)
      // llmCalls === 0 ⇒ 这一条气泡没有可归属的 llm 调用（老数据/非回复）→ 不画徽章。
      .then((m) => { if (!cancelled) setMetrics(m && m.llmCalls > 0 ? m : null); })
      .catch(() => { if (!cancelled) setMetrics(null); });
    return () => { cancelled = true; };
  }, [sessionId, messageId, placeholderId]);

  return (
    <>
      <TurnUsageBadge metrics={metrics} />
      <SessionCacheBadge metrics={metrics} />
    </>
  );
}
