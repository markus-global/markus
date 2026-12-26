import { SESSION_REQUEST_HISTORY_BLOCK, type LLMMessage } from '@markus/shared';

/**
 * Bound how much OLD `reasoningContent` is replayed to the model.
 *
 * WHY THIS EXISTS
 * ---------------
 * A reasoning model's chain of thought is useful on the step that produced it,
 * but replaying every previous chain of thought forever is what made one
 * 2026-12-19 session send 194.6M prompt tokens: 188 assistant messages carried
 * 1.42M chars of `reasoningContent` (vs. 2.7k visible assistant text and 304k
 * tool output) and every one of the 786 requests re-sent all of it. The model
 * then read its own "Let me re-orient…" notes forever and thought longer on
 * every call.
 *
 * DeepSeek requires the `reasoning_content` FIELD on assistant messages when
 * `tools` is supplied (missing field => 400), but the placeholder empty string
 * is accepted — the same mechanism `convertMessagesOpenAI({backfillReasoning})`
 * already relies on for sessions that predate reasoning tracking. Therefore we
 * blank stale values instead of deleting the field / deleting messages.
 *
 * CACHE CONTRACT
 * --------------
 * The boundary is quantised on the SAME context-derived history-rewrite block
 * as `historyRewriteEpoch` (`resolveHistoryRewriteBlock`; 100 messages at the
 * 262k calibration window). Within a block the transform is byte-identical on
 * every call (the boundary does not slide with the append-only history); it
 * only moves when the message count crosses a block boundary, so this adds at
 * most one prefix break per block — not one per call. The stored
 * messages are never mutated; callers get a copy.
 */

export interface ReasoningElideResult {
  messages: LLMMessage[];
  /** Assistant messages whose stale reasoning was blanked. */
  elided: number;
  /** Characters removed from the outgoing request. */
  freedChars: number;
}

/**
 * A boundary move rewrites old messages, so it costs one whole-prompt cache
 * miss. On cs_874d4ffb064a4fc7 (2026-12-21) the 300-message move freed only
 * 2,987 estimated reasoning tokens (1.2% of a 252,959-token prompt) and cost
 * 112,923 uncached tokens on the next call. The other four moves freed 4.2%-
 * 13.2% and paid back. Skip moves whose newly-exposed reasoning is below this
 * share; stepping down block-by-block is deterministic, so a skipped band
 * stays stable until a later, worthwhile band is reached. The block itself
 * is derived from the model context budget (`resolveHistoryRewriteBlock`).
 */
export const REASONING_ELISION_MIN_BAND_SHARE = 0.02;

/**
 * Exclusive index: assistant messages before it have stale reasoning blanked.
 *
 * This is the start of the CURRENT block (`floor(count / block) * block`), so
 * the retained reasoning window is at most one block (context-derived; 100
 * messages at the 262k calibration window).
 * The value is constant between block boundaries, which is what keeps the
 * outgoing prefix byte-stable for the whole block.
 */
export function reasoningElisionBoundary(
  messageCount: number,
  block: number = SESSION_REQUEST_HISTORY_BLOCK,
): number {
  if (!Number.isFinite(messageCount) || messageCount <= 0) return 0;
  const size = Math.max(1, Math.floor(block));
  return Math.floor(messageCount / size) * size;
}

/**
 * Blank `reasoningContent` on assistant messages older than `boundary`.
 *
 * Pure: returns the original array when nothing is eligible, otherwise a new
 * array containing new message objects for the changed entries. Never mutates
 * the input (history immutability is a hard contract in ContextEngine).
 */
export function elideStaleReasoning(
  messages: readonly LLMMessage[],
  boundary: number,
): ReasoningElideResult {
  if (!Number.isFinite(boundary) || boundary <= 0) {
    return { messages: messages as LLMMessage[], elided: 0, freedChars: 0 };
  }
  let elided = 0;
  let freedChars = 0;
  const out = messages.map((m, i) => {
    if (i >= boundary) return m;
    if (m.role !== 'assistant' || !m.reasoningContent) return m;
    freedChars += m.reasoningContent.length;
    elided++;
    return { ...m, reasoningContent: '' };
  });
  return { messages: out, elided, freedChars };
}
