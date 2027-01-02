import { useCallback, useRef } from 'react';

/**
 * A callback whose IDENTITY never changes while its CLOSURE always sees the
 * latest render's values.
 *
 * Why this exists: props handed to a `React.memo` subtree are compared by
 * identity. A `useCallback(fn, [someArray])` breaks that memo boundary every
 * time `someArray` is a fresh array from a poll (React Data refresh), and the
 * subtree then redoes everything — for the Team page that meant re-parsing
 * every visible message's markdown (react-markdown has no internal cache:
 * `createProcessor` + `runSync` on each render).
 *
 * Measured on Windows rc.7 (2026-01-02 CPU profile): `agents` is replaced by
 * `refreshAgents()` on a 30 s poll and by the WS 3 s throttle; each replacement
 * gave `handleMentionClick` (dep `[agents]`) a new identity, which defeated the
 * `MarkdownMessage` / `AgentMessageBody` memo comparator
 * (`prev.onMentionClick === next.onMentionClick`) and re-parsed 4 visible blocks
 * for ~2.4 s (react-markdown inclusive 2415 ms, runSync 1932 ms). Page switches
 * that happened between refreshes stayed at ~0.3 s.
 */
export function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const latest = useRef(fn);
  latest.current = fn;
  return useCallback((...args: A) => latest.current(...args), []);
}
