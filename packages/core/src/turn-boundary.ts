/**
 * Where the CURRENT TURN starts — one definition, for everyone who needs it.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * `findCurrentTurnStart` + `isSyntheticMessage` used to live as private methods on
 * `ContextEngine`. That is fine while ContextEngine is the only reader, but two
 * other places legitimately need the same boundary:
 *   - `tool-result-elision` (never elide what the agent is working on right now);
 *   - `MemoryStore` (durable-transcript compaction must not cut the live turn).
 * Two copies of "which message is the newest real user instruction" is how the
 * same session gets two different turn boundaries — the bug class that made the
 * cache breakpoint land on a summary block and made turn-length accounting
 * measure against the wrong boundary (see the incident note on the old
 * `isSyntheticMessage`).
 *
 * So the predicate and the scan live HERE, and ContextEngine delegates.
 */
import { getTextContent, type LLMMessage } from '@markus/shared';

/**
 * Messages the platform injects into a session are NOT user intent: the volatile
 * live-context tail, state checkpoints, archive summaries, loop warnings.
 *
 * Promoting them to `role: 'system'` is NOT an option — the Anthropic adapter does
 * `find(m => m.role === 'system')` then `filter(m => m.role !== 'system')`, so any
 * non-first system message is silently dropped there. Skipping them during
 * accounting is the safe fix.
 */
export function isSyntheticText(text: string): boolean {
  const t = text.trim();
  return (
    t.startsWith('[SYSTEM] [Live context]') ||
    t.startsWith('[SYSTEM] [State checkpoint]') ||
    t.startsWith('[SYSTEM] [Conversation history summary') ||
    t.startsWith('[Conversation history summary') ||
    t.startsWith('[SYSTEM] Loop detected:') ||
    t.startsWith('[Continue from where you left off') ||
    t.startsWith('[CONTEXT SUMMARY]') ||
    // C8-B empty turn-delta segment, appended after EVERY tool round.
    // It is a harness message, not something the human said.
    t.startsWith('[LIVE UPDATE @seq=') ||
    // Agent-pinned working anchors are injected as a user-role message too.
    t.startsWith('[SLOTS]')
  );
}

export function isSyntheticMessage(m: LLMMessage): boolean {
  return isSyntheticText(getTextContent(m.content));
}

/**
 * Index of the newest non-synthetic `user` message — the start of the current
 * turn. Returns 0 when the history holds no real user instruction at all.
 *
 * Index semantics (not a count): callers compare it against message indices
 * directly, e.g. "nothing at index >= this may be elided".
 */
export function findCurrentTurnStart(messages: readonly LLMMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== 'user') continue;
    if (isSyntheticMessage(m)) continue;
    return i;
  }
  return 0;
}
