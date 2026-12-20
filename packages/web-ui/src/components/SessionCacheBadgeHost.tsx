/**
 * SessionCacheBadgeHost — mounts the per-bubble usage trigger/dialog and
 * fetches the turn's reading (batched across bubbles). The old inline
 * cache-hit sentences are gone; the dialog now owns the full breakdown.
 * Readings bind to the message's turn, not the session total; a missing
 * reading renders nothing rather than a fabricated 0.
 */
import { useEffect, useState } from 'react';
import { type SessionCacheMetrics } from '../api.ts';
import { getMessageUsageBatched } from '../lib/messageUsageBatch.ts';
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

  return <TurnUsageBadge metrics={metrics} />;
}
