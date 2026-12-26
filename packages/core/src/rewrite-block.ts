/**
 * Derive the history-rewrite quantization block from the routed model's
 * context budget.
 *
 * Historically this was the fixed 100-message `SESSION_REQUEST_HISTORY_BLOCK`.
 * That grid was tuned for the old 400-message request window and is wrong for
 * other windows: a 1M-token model can safely keep a much larger block than a
 * 32k model, and a block of 100 can mean anything from 2k to 80k tokens.
 *
 * The unit must be stable for the whole session: rewriting old messages can
 * only happen on a block boundary, and the boundary needs to be identical for
 * all rewrite gates (`historyRewriteEpoch`, reasoning elision, tool-result
 * elision). So this function only takes the model budget (contextWindow +
 * outputReserve), not per-call provider readings — those change as the session
 * grows and would make the grid slide.
 *
 * Calibration: a 262,144-token window with 32,768 output reserve (the default
 * route when this rule was written) resolves to the historical 100-message
 * block. Other windows scale by the same share of their token-pressure
 * threshold (`resolveCompactionPolicy(...).thresholdTokens`). Clamp to the old
 * floor for smaller windows and a safety ceiling for very large ones.
 */
import { SESSION_REQUEST_HISTORY_BLOCK } from '@markus/shared';
import { resolveCompactionPolicy } from './compaction-policy.js';

const CALIBRATION_CONTEXT_WINDOW = 262_144;
const CALIBRATION_OUTPUT_RESERVE = 32_768;
const MAX_REWRITE_BLOCK_MESSAGES = 1_000;

const CALIBRATION_THRESHOLD_TOKENS = resolveCompactionPolicy(
  CALIBRATION_CONTEXT_WINDOW,
  CALIBRATION_OUTPUT_RESERVE,
).thresholdTokens;

/**
 * A context-window-scaled message block shared by every history rewrite gate.
 * Minimum stays `SESSION_REQUEST_HISTORY_BLOCK` (100) to avoid more frequent
 * rewrites than before on small windows.
 */
export function resolveHistoryRewriteBlock(contextWindow: number, outputReserve: number): number {
  const thresholdTokens = resolveCompactionPolicy(contextWindow, outputReserve).thresholdTokens;
  const scaled = Math.round(
    SESSION_REQUEST_HISTORY_BLOCK * (thresholdTokens / CALIBRATION_THRESHOLD_TOKENS),
  );
  return Math.min(
    MAX_REWRITE_BLOCK_MESSAGES,
    Math.max(SESSION_REQUEST_HISTORY_BLOCK, scaled),
  );
}
