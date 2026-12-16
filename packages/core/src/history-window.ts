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
 * a caller needs is "what epoch did I last rewrite at". Callers compare with
 * `!==` (NOT `>`): a transcript that SHRANK (compaction) lands in a different
 * epoch and therefore opens a fresh block window too — right after a compaction
 * is the moment for one full cleanup, and `>` would starve it until the
 * session climbed back past the pre-compaction epoch.
 */
export function historyRewriteEpoch(
  total: number,
  block: number = SESSION_REQUEST_HISTORY_BLOCK,
): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  return Math.floor(total / Math.max(1, Math.floor(block)));
}
