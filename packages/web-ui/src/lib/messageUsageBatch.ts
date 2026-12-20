/**
 * Coalesce per-bubble usage reads into one request per session.
 *
 * Before this, every mounted assistant bubble called `cache-metrics?messageId=`
 * independently (N HTTP requests for a loaded transcript). All bubbles that
 * mount in the same turn enqueue here; a setTimeout(0) flush sends one
 * `POST /sessions/:id/message-usages` and resolves each waiter with its slice.
 */
import { api, type SessionCacheMetrics } from '../api.ts';

type Resolve = (metrics: SessionCacheMetrics | null) => void;

interface SessionQueue {
  ids: Set<string>;
  waiters: Map<string, Resolve[]>;
  timer: ReturnType<typeof setTimeout> | null;
}

const queues = new Map<string, SessionQueue>();

async function flush(sessionId: string): Promise<void> {
  const queue = queues.get(sessionId);
  if (!queue) return;
  queues.delete(sessionId);
  const ids = [...queue.ids];
  try {
    const res = await api.sessions.messageUsages(sessionId, ids);
    for (const id of ids) {
      const raw = res?.usages?.[id] ?? null;
      const metrics = raw && raw.llmCalls > 0 ? raw : null;
      for (const resolve of queue.waiters.get(id) ?? []) resolve(metrics);
    }
  } catch {
    for (const id of ids) {
      for (const resolve of queue.waiters.get(id) ?? []) resolve(null);
    }
  }
}

export function getMessageUsageBatched(
  sessionId: string,
  messageId: string,
): Promise<SessionCacheMetrics | null> {
  if (!sessionId || !messageId) return Promise.resolve(null);
  let queue = queues.get(sessionId);
  if (!queue) {
    queue = { ids: new Set(), waiters: new Map(), timer: null };
    queues.set(sessionId, queue);
  }
  queue.ids.add(messageId);
  return new Promise<SessionCacheMetrics | null>((resolve) => {
    const list = queue.waiters.get(messageId) ?? [];
    list.push(resolve);
    queue.waiters.set(messageId, list);
    if (!queue.timer) {
      queue.timer = setTimeout(() => { void flush(sessionId); }, 0);
    }
  });
}

/** Test-only: drop pending queues so a test never leaks into the next one. */
export function resetMessageUsageBatchForTests(): void {
  for (const q of queues.values()) {
    if (q.timer) clearTimeout(q.timer);
  }
  queues.clear();
}
