/**
 * SessionCacheBadgeHost —— 会话视图里的挂载点：按 sessionId 拉取 per-session
 * 前缀缓存读数（`GET /api/sessions/:id/cache-metrics`）并渲染 SessionCacheBadge。
 *
 * 为什么单独一个组件：Team.tsx 的会话头部很大，拉取逻辑必须有一个可独立挂载、
 * 可测的宿主；它同时是「一次且仅一次」的读数归属点（会话切换时重置）。
 * 失败静默为 null（badge 不渲染），绝不编 0%。
 */
import { useEffect, useState } from 'react';
import { api, type SessionCacheMetrics } from '../api.ts';
import { SessionCacheBadge } from './SessionCacheBadge.tsx';

export interface SessionCacheBadgeHostProps {
  sessionId: string | null | undefined;
  /** 未建会话的占位 id（如 NEW_CHAT_PLACEHOLDER_ID），不发起请求。 */
  placeholderId?: string;
}

export function SessionCacheBadgeHost({ sessionId, placeholderId }: SessionCacheBadgeHostProps) {
  const [metrics, setMetrics] = useState<SessionCacheMetrics | null>(null);

  useEffect(() => {
    if (!sessionId || (placeholderId && sessionId === placeholderId)) {
      setMetrics(null);
      return;
    }
    let cancelled = false;
    api.sessions.cacheMetrics(sessionId)
      .then((m) => { if (!cancelled) setMetrics(m); })
      .catch(() => { if (!cancelled) setMetrics(null); });
    return () => { cancelled = true; };
  }, [sessionId, placeholderId]);

  return <SessionCacheBadge metrics={metrics} />;
}
