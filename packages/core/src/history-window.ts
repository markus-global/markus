/**
 * Prefix-cache-safe request-history window.
 *
 * Why this exists
 * ---------------
 * Every LLM call replays a window of the session transcript. The naive
 * implementation (`getRecentMessages(sessionId, N)`) returns the **last N**
 * messages, so once a session exceeds N the window head slides by 1–2 messages
 * on EVERY turn. The implicit prefix cache (OpenAI / DeepSeek / OpenRouter) is
 * byte-prefix based: a single changed message at the head invalidates the whole
 * replayed history (~90k tokens re-billed per call in a long agent loop).
 *
 * The fix is quantization, not a bigger N: keep at least `minMessages` and only
 * advance the window start in `block`-sized jumps. The head then stays
 * byte-identical for ~block/2 turns, so the cache keeps hitting while the
 * window is still bounded.
 *
 * Sanity: for total=399/min=400 → start 0 (no cut).
 *         total=400 → 0; total=499 → 0; total=500 → 100 (a single 100-message
 *         jump instead of 100 single-message slides).
 */
import { SESSION_REQUEST_HISTORY_BLOCK } from '@markus/shared';

/**
 * Index of the first message to replay. Always `>= 0` and `<= total - minMessages`
 * (clamped), and a multiple of `block` whenever a cut happens.
 */
export function requestHistoryStart(
  total: number,
  minMessages: number,
  block: number = SESSION_REQUEST_HISTORY_BLOCK,
): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  const safeMin = Math.max(1, Math.floor(minMessages));
  if (total <= safeMin) return 0;
  const safeBlock = Math.max(1, Math.floor(block));
  return Math.max(0, Math.floor((total - safeMin) / safeBlock) * safeBlock);
}

/** Slice `messages` down to the cache-safe request window (see module doc). */
export function requestHistoryWindow<T>(
  messages: readonly T[],
  minMessages: number,
  block?: number,
): T[] {
  return messages.slice(requestHistoryStart(messages.length, minMessages, block));
}

/**
 * Block epoch of the request history — the ONE gate for HISTORY REWRITES.
 *
 * `requestHistoryStart` quantizes the window HEAD so the replayed prefix stays
 * byte-identical between slides. The same block size quantizes the other
 * history rewrites (`collapseStateCheckpoints`, `elideForRequest`, the durable
 * state-checkpoint append): they used to run on EVERY call, so any session that
 * crossed a checkpoint or an elision threshold had old messages rewritten
 * mid-turn and the cached prefix invalidated from that point on (measured
 * 2026-12-15: 74 tool-elide + 33 checkpoint-collapse breaks = 18.5% of adjacent
 * call pairs).
 *
 * `Math.floor(total / block)` only changes at block boundaries, so a session
 * rewrites old messages at most once per block of messages and the only state
 * a caller needs is the last gate state. Use `historyRewriteAllowed` (below)
 * rather than comparing epochs directly: an epoch is an ordinal relative to one
 * block size. A transcript that SHRANK (compaction) must still open a fresh
 * block window, while a block-size migration must not look like a crossing.
 */
export function historyRewriteEpoch(
  total: number,
  block: number = SESSION_REQUEST_HISTORY_BLOCK,
): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  return Math.floor(total / Math.max(1, Math.floor(block)));
}

/** Per-session state persisted at the last history-rewrite gate decision. */
export interface HistoryRewriteGateState {
  epoch: number;
  /** Quantization block the epoch was computed with (absent in legacy snapshots). */
  block?: number;
  /** Raw message count when the gate was last evaluated. */
  messageCount?: number;
}

/**
 * Decide whether this request may rewrite old history.
 *
 * The epoch alone is not a stable identifier: it is an ordinal relative to one
 * block size. The 2026-12-26 move from a fixed 100-message block to a
 * context-derived block changed every session's epoch and made old snapshots
 * compare unequal — opening the gate on the first request after an upgrade and
 * paying a checkpoint-collapse prefix miss (measured on group-chat sessions
 * 2026-12-28). A *smaller* block made the ordinal larger; an unchanged count
 * could therefore look like a boundary crossing.
 *
 * Rules:
 *  - no previous gate state → allowed (first request / new session);
 *  - message count SHRANK → allowed (compaction must open a fresh window);
 *  - block changed (or legacy snapshot without the block) → do NOT unlock;
 *  - same block → allowed exactly when the epoch changed.
 *
 * Callers must persist the current `{epoch, block, messageCount}` after every
 * evaluation (even when this returns false) so a block change is a one-request
 * re-baseline, not a permanently closed gate.
 */
export function historyRewriteAllowed(
  previous: HistoryRewriteGateState | undefined,
  messageCount: number,
  block: number,
): boolean {
  if (!previous) return true;
  if (previous.messageCount !== undefined && messageCount < previous.messageCount) return true;
  if (previous.block === undefined) return false;
  if (previous.block !== block) return false;
  return historyRewriteEpoch(messageCount, block) !== previous.epoch;
}
