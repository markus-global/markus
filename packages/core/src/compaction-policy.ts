/**
 * Token-pressure compaction policy.
 *
 * Ported from DSH `dsh-compaction-basic` (config + region retention):
 *   trigger = min(W × thresholdRatio, W − O − headroomTokens)
 *   retain  = retainTokens ?? (W − O) × retainRatio
 * and the tail is selected by summed token price rather than message count.
 *
 * This is deliberately a pure module: it has no session or Cordis service
 * dependency, so Markus can use it without adopting DSH's event-sourced
 * runtime. Small windows fall back to a usable ratio budget instead of DSH's
 * fail-at-startup rule — Markus has many 32k/128k routes.
 */

import type { LLMMessage } from '@markus/shared';
import { estimateMessageTokens } from './context-meter.js';
import type { TokenCounter } from './token-counter.js';

export const COMPACTION_DEFAULT_THRESHOLD_RATIO = 0.8;
export const COMPACTION_DEFAULT_HEADROOM_TOKENS = 65_536;
export const COMPACTION_DEFAULT_RETAIN_RATIO = 0.16;

export interface CompactionPolicy {
  contextWindow: number;
  outputReserve: number;
  headroomTokens: number;
  thresholdRatio: number;
  thresholdTokens: number;
  retainTokens: number;
}

export interface CompactionPolicyOverrides {
  thresholdRatio?: number;
  headroomTokens?: number;
  retainRatio?: number;
  retainTokens?: number;
}

/**
 * Resolve the token threshold and retention budget for one routed model.
 *
 * `usable = W − O` is the prompt capacity after reserving the reply. The
 * default 64k headroom is capped by `usable` so a small-window route still gets
 * a positive threshold: there, `W × ratio` governs (as before) rather than
 * every request throwing.
 */
export function resolveCompactionPolicy(
  contextWindow: number,
  outputReserve: number,
  overrides: CompactionPolicyOverrides = {},
): CompactionPolicy {
  const W = Math.max(1, Math.floor(contextWindow));
  const O = Math.max(0, Math.min(Math.floor(outputReserve), W - 1));
  const usable = Math.max(1, W - O);
  const ratio = overrides.thresholdRatio ?? COMPACTION_DEFAULT_THRESHOLD_RATIO;
  const headroom = Math.max(0, Math.floor(overrides.headroomTokens ?? COMPACTION_DEFAULT_HEADROOM_TOKENS));
  const ratioThreshold = Math.floor(W * ratio);
  const headroomThreshold = W - O - headroom;
  // On small windows the default 64k headroom does not fit. Fall back to the
  // ratio of the USABLE budget (not W) so the trigger is still reachable
  // before the provider's hard limit — a threshold above W−O is dead code.
  const smallWindowThreshold = Math.max(1, Math.min(ratioThreshold, Math.floor(usable * ratio)));
  const thresholdTokens = Math.max(
    1,
    headroomThreshold > 0 ? Math.min(ratioThreshold, headroomThreshold) : smallWindowThreshold,
  );
  const wantedRetain = overrides.retainTokens ?? Math.floor(usable * (overrides.retainRatio ?? COMPACTION_DEFAULT_RETAIN_RATIO));
  // DSH rejects retain >= threshold at config time. For the adaptive Markus
  // default we clamp instead, keeping at least one estimated message in the tail.
  const retainTokens = Math.max(1, Math.min(Math.max(1, Math.floor(wantedRetain)), Math.max(1, thresholdTokens - 1)));
  return {
    contextWindow: W,
    outputReserve: O,
    headroomTokens: headroom,
    thresholdRatio: ratio,
    thresholdTokens,
    retainTokens,
  };
}

/**
 * Translate the window's token-pressure threshold into an equivalent
 * message-count safety ceiling using the latest provider reading.
 *
 * A fixed count cap does not scale with the model window: 1000 messages was
 * 17.6% of a 1M-token window on 2026-12-22 and still triggered compaction,
 * invalidating the cached prefix for no token-pressure reason. If the last
 * reading says `reportedTokens` covered `reportedMessageCount` messages, then
 * the same threshold is reached at roughly
 * `thresholdTokens / (reportedTokens / reportedMessageCount)` messages.
 *
 * `fallback` preserves the old storage backstop only until the first
 * provider reading (with its window) is available.
 */
export function deriveMessageCountCap(
  thresholdTokens: number,
  reading: { tokens: number; messageCount: number } | undefined,
  fallback: number,
): number {
  if (
    Number.isFinite(thresholdTokens) && thresholdTokens > 0
    && reading
    && Number.isFinite(reading.tokens) && reading.tokens > 0
    && Number.isFinite(reading.messageCount) && reading.messageCount > 0
  ) {
    return Math.max(1, Math.floor((thresholdTokens / reading.tokens) * reading.messageCount));
  }
  return Math.max(1, Math.floor(fallback));
}

/**
 * Index of the first message to keep verbatim when retaining `retainTokens`.
 *
 * Mirrors DSH `selectCompactableRange`: walk the priced nodes from the tail
 * until the retention budget is reached. The caller must still snap the cut
 * to a tool-call/result boundary; `MemoryStore.computeSafeCutoff` does that.
 */
export function selectRetainedTailStart(
  messages: readonly LLMMessage[],
  retainTokens: number,
  counter: TokenCounter,
): number {
  if (messages.length === 0) return 0;
  let accumulated = 0;
  let keepFromIdx = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    keepFromIdx = i;
    accumulated += estimateMessageTokens(messages[i]!, counter);
    if (accumulated >= retainTokens) break;
  }
  return keepFromIdx;
}

/**
 * Snap a raw cut index BACKWARD to a tool-pairing-balanced boundary.
 *
 * DSH's `selectCompactableRange` moves `keepFromIdx` backward while the cut
 * before it is unbalanced. The old Markus `computeSafeCutoff` did the
 * opposite (widened forward), so a cut at the trailing assistant(toolCalls)
 * could swallow the entire transcript, including the current prompt/tool
 * results. Returning a balanced index here keeps that group verbatim.
 *
 * First use the historical prefix-balanced cut (the head must end at a clean
 * boundary). If that yields 0, fall back to checking the SUFFIX at each
 * candidate: every assistant tool-call in it must have its tool results later
 * in the suffix (and no orphan tool result may appear without its assistant),
 * independent of anything before the cut.
 *
 * The fallback matters because a malformed old prefix (e.g. an assistant
 * tool-call whose result was lost to a user interrupt) made every
 * prefix-based boundary false: on 2026-12-21 one dangling `close_page` at
 * messages[0] made compaction silently no-op repeatedly while the session sat
 * at 77% context. Returns 0 when neither scan finds a non-empty cut, which
 * callers treat as "nothing safe to compact".
 */
export function selectBalancedCutoff(messages: readonly LLMMessage[], cutoff: number): number {
  const n = messages.length;
  if (n === 0) return 0;
  const start = Math.max(0, Math.min(cutoff, n));
  if (start <= 0) return 0;
  if (start >= n) return n;

  // Historical prefix-based scan (kept first to preserve existing behavior,
  // including synthetic malformed transcripts).
  let open = 0;
  let valid = true;
  const prefixBalanced = new Array<boolean>(n + 1).fill(false);
  prefixBalanced[0] = true;
  for (let i = 0; i < n; i++) {
    const m = messages[i]!;
    if (m.role === 'assistant' && m.toolCalls?.length) {
      open += m.toolCalls.length;
    } else if (m.role === 'tool') {
      open -= 1;
      if (open < 0) {
        valid = false;
        open = 0;
      }
    }
    prefixBalanced[i + 1] = valid && open === 0;
  }
  for (let i = start; i > 0; i--) {
    if (prefixBalanced[i]) return i;
  }

  // Fallback: a cut is safe when the suffix it retains is itself balanced,
  // even if the paged-out head is malformed past repair.
  const suffixBalanced = new Array<boolean>(n + 1).fill(false);
  suffixBalanced[n] = true;
  let waitingForAssistant = 0;
  valid = true;
  for (let i = n - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'tool') {
      waitingForAssistant += 1;
    } else if (m.role === 'assistant' && m.toolCalls?.length) {
      if (waitingForAssistant !== m.toolCalls.length) valid = false;
      waitingForAssistant = 0;
    } else if (waitingForAssistant > 0) {
      valid = false;
    }
    suffixBalanced[i] = valid && waitingForAssistant === 0;
  }
  for (let i = start; i > 0; i--) {
    if (suffixBalanced[i]) return i;
  }
  return 0;
}
