/**
 * Handoff summary prompt / framing / validation for compaction.
 *
 * Ported from DSH `dsh-compaction-basic` (summarizer.ts): the compaction
 * instruction is the FINAL user message after the replayed conversation so the
 * auxiliary call can reuse the provider's warm prefix cache. The summary is
 * framed as established background for the next model, and it must actually be
 * smaller than the span it replaces — a summary that grows the prompt is a
 * failed compaction, not a success.
 */

import type { TokenCounter } from './token-counter.js';
import { estimateMessagesTokens } from './context-meter.js';
import type { LLMMessage } from '@markus/shared';

export const COMPACTION_SUMMARY_OPEN_TAG = '<compacted-summary>';
export const COMPACTION_SUMMARY_CLOSE_TAG = '</compacted-summary>';
/** Output cap for the auxiliary summary call (DSH caps this at its headroom).
 *  Generous enough that a reasoning route can spend some budget before the
 *  handoff text; the actual call clamps it to the model's advertised output. */
export const COMPACTION_SUMMARY_MAX_TOKENS = 16_384;

/** DSH's handoff directive, kept verbatim apart from the tag reference. */
export const COMPACTION_INSTRUCTION = [
  'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.',
  '',
  'Include:',
  '- Current progress and key decisions made',
  '- Important context, constraints, or user preferences',
  '- What remains to be done (clear next steps)',
  '- Any critical data, examples, or references needed to continue',
  '',
  'Be concise, structured, and focused on helping the next LLM seamlessly continue the work.',
  '',
  '- Output only the checkpoint text: do not call any tool.',
  `- If the conversation contains an earlier ${COMPACTION_SUMMARY_OPEN_TAG} block, preserve facts that are still true and merge newer information into this summary instead of copying it forward.`,
  '',
].join('\n');

const CHECKPOINT_PREAMBLE =
  'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.';

/** Frame the model summary as established background (same user-role shape as DSH). */
export function frameCompactionSummary(text: string): string {
  const clean = text.trim();
  if (!clean) return '';
  if (clean.includes(COMPACTION_SUMMARY_OPEN_TAG)) return clean;
  return `${CHECKPOINT_PREAMBLE}\n\n${COMPACTION_SUMMARY_OPEN_TAG}\n${clean}\n${COMPACTION_SUMMARY_CLOSE_TAG}`;
}

/**
 * Storage form of an LLM handoff anchor. Unlike the 400-char heuristic line,
 * this keeps markdown/newlines for the model and must fit the prompt cap
 * (`CONTEXT_SUMMARY_MAX_CHARS`) so `buildSummarySegment` never truncates it.
 * Validation in the caller measures THIS string (same shape as persisted).
 */
export function formatCompactionAnchorLine(summary: string, at: Date = new Date()): string {
  return `- [${at.toISOString()}] ${summary.trim()}`;
}

/**
 * Shrink validation: compare the candidate summary's token estimate against
 * the span it replaces. Returns the token counts so the caller can log both.
 */
export function validateCompactionSummary(
  summary: string,
  removedMessages: readonly LLMMessage[],
  counter: TokenCounter,
): { ok: boolean; summaryTokens: number; removedTokens: number } {
  const clean = summary.trim();
  const summaryTokens = clean ? counter.countTokens(clean) : 0;
  const removedTokens = estimateMessagesTokens(removedMessages, counter);
  return {
    ok: summaryTokens > 0 && summaryTokens < removedTokens,
    summaryTokens,
    removedTokens,
  };
}
