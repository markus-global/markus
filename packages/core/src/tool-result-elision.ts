import {
  getTextContent,
  type LLMMessage,
  CONTEXT_TOOL_RESULT_ELIDE_HEAD_CHARS,
  CONTEXT_TOOL_RESULT_ELIDE_TAIL_CHARS,
  CONTEXT_TOOL_RESULT_ELIDE_HEAD_RATIO,
  CONTEXT_TOOL_RESULT_ELIDE_TAIL_RATIO,
} from '@markus/shared';

/**
 * Elide STALE tool results when the request no longer fits.
 *
 * WHY THIS IS NOT "TRIMMING HISTORY"
 * ----------------------------------
 * The platform was told, correctly, not to cut history to make the bill smaller:
 * inside a turn, history IS the agent's working memory, and dropping it makes the
 * agent re-derive state for more than it saved.
 *
 * A tool result from 200 calls ago is a different object. It is not working
 * memory — it is a payload the agent already acted on. Keeping it verbatim costs
 * the cache, the budget, and attention; the agent almost never re-reads it, and
 * when it does, re-running the tool is cheap and CORRECT (the file may have
 * changed since).
 *
 * So this elides the *bulk*, never the reasoning: assistant prose, user
 * instructions and the recent tool results are untouched.
 *
 * INVARIANTS
 * ----------
 *  - `toolCallId` is preserved on every elided message. Providers require the
 *    tool message to answer the assistant's `tool_calls` entry; dropping or
 *    changing the id would invalidate the whole message sequence (400 from the
 *    API), which is a much worse failure than a cache miss.
 *  - The current turn is never touched (the agent is actively using it).
 *  - The elision is VISIBLE in-band, with the size and how to get the data back.
 *    A silently shortened history is the failure mode we already paid for once.
 */
export interface ElideResult {
  messages: LLMMessage[];
  elided: number;
  freedChars: number;
}

export interface ElideOptions {
  /** Keep this many most-recent tool results verbatim (0 = elide all eligible). */
  keepRecent: number;
  /** Only elide results at least this long — small ones are not worth a stub. */
  minChars: number;
  /**
   * Index at which the current turn starts. Nothing at or after it is eligible:
   * those results are what the agent is reasoning about right now.
   */
  currentTurnStart: number;
}

/** Marker so a re-elision pass does not re-wrap an already-elided result. */
export const ELIDED_MARKER = '[tool result elided';

/**
 * The elision boundary implied by a COUNT of tool results, not by a turn.
 *
 * Why this exists (T3)
 * --------------------
 * `currentTurnStart` (the turn) is the wrong unit for the sessions that actually
 * cost money. A task-execution session is ONE turn with 100–250 tool calls, so the
 * last real user message sits at index ~1 and a turn-boundary elision pass finds
 * nothing eligible — the most expensive sessions get exactly zero elision.
 *
 * The working set the agent actually reasons about is a COUNT: "a few files plus
 * the last few command outputs" (see CONTEXT_TOOL_RESULT_KEEP_RECENT). Everything
 * older than the last N results is a payload it has already acted on, and re-running
 * the tool is cheap AND gives the current state. So the boundary is derived from
 * the count, which is correct for both a 250-call single turn and a 6-turn chat.
 *
 * Returns an index such that exactly the newest `keep` tool messages (and
 * everything after them) are protected: passing it as `currentTurnStart` makes
 * every older tool result eligible, including results inside the current turn.
 */
export function toolResultCountBoundary(messages: readonly LLMMessage[], keep: number): number {
  if (keep <= 0) return messages.length;
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role !== 'tool') continue;
    seen += 1;
    // The `keep`-th newest tool message is the first one that must stay verbatim,
    // so the boundary is its index: `i >= boundary` is never eligible.
    if (seen === keep) return i;
  }
  return 0; // fewer than `keep` tool results: nothing is stale yet
}

export function elideStaleToolResults(messages: LLMMessage[], opts: ElideOptions): ElideResult {
  const { keepRecent, minChars, currentTurnStart } = opts;

  // Indices (in history order) of tool messages that are eligible at all.
  const eligible: number[] = [];
  messages.forEach((m, i) => {
    if (m.role !== 'tool') return;
    if (i >= currentTurnStart) return;                       // current turn: hands off
    const text = getTextContent(m.content);
    if (text.length < minChars) return;                      // not worth a stub
    if (text.startsWith(ELIDED_MARKER)) return;               // already elided
    eligible.push(i);
  });

  // Keep the most recent N of the eligible ones verbatim.
  const toElide = keepRecent > 0 ? eligible.slice(0, Math.max(0, eligible.length - keepRecent)) : eligible;
  if (toElide.length === 0) return { messages, elided: 0, freedChars: 0 };

  const next = messages.slice();
  let freedChars = 0;

  for (const i of toElide) {
    const m = next[i]!;
    const text = getTextContent(m.content);
    // Keep a working head + a trailer instead of the whole stub (dsh pruner shape).
    // An all-stub elision made the agent re-run the tool to see what it had —
    // which costs more than the kept bytes. Both are capped by a fraction of the
    // text so a 600-char result still shrinks meaningfully.
    const headLen = Math.min(
      CONTEXT_TOOL_RESULT_ELIDE_HEAD_CHARS,
      Math.floor(text.length * CONTEXT_TOOL_RESULT_ELIDE_HEAD_RATIO),
    );
    const tailLen = Math.min(
      CONTEXT_TOOL_RESULT_ELIDE_TAIL_CHARS,
      Math.floor(text.length * CONTEXT_TOOL_RESULT_ELIDE_TAIL_RATIO),
    );
    const head = text.slice(0, headLen);
    const tail = tailLen > 0 ? text.slice(text.length - tailLen) : '';
    const omitted = text.length - headLen - tailLen;
    const stub =
      `${ELIDED_MARKER} — ${text.length.toLocaleString()} chars; kept first ` +
      `${headLen.toLocaleString()} + last ${tailLen.toLocaleString()}, middle ` +
      `${omitted.toLocaleString()} chars omitted to free context; ` +
      `nothing was decided from it that is not already in your later messages. ` +
      `Re-run the tool (or re-read the file) if you need it again — that also gives you ` +
      `the CURRENT state instead of this stale copy.]\n` +
      `${head}\n[... ${omitted.toLocaleString()} chars omitted ...]\n${tail}`;
    freedChars += text.length - stub.length;
    next[i] = {
      // Spread first: `toolCallId` and every other transport field must survive.
      ...m,
      content: stub,
    };
  }

  return { messages: next, elided: toElide.length, freedChars };
}

/**
 * TWO CALL SITES, ONE POLICY
 * --------------------------
 * Before this, `elideStaleToolResults` had zero production callers (design review
 * R3: "写了不调"). Both callers now go through the named entry points below so the
 * policy — which constants, which turn boundary — is decided in ONE file.
 *
 * The two differ in a single parameter, and that difference is deliberate:
 *
 *  - `elideForRequest` protects the CURRENT TURN. Inside a turn, history IS the
 *    agent's working memory, so nothing at or after the turn start is touched.
 *    This is the module's original contract.
 *
 *  - `elideForStorage` compresses the DURABLE transcript, where the age window is
 *    the only honest boundary: a single task turn can issue 250+ tool calls, and
 *    the 240 results before the last 8 are not "working memory" — they are
 *    payloads already acted on, replayed on every subsequent request from then
 *    on (measured: 175k prompt tokens/call, 89% of it cache reads of exactly this
 *    ballast). Keeping the newest `keepRecent` results verbatim, regardless of
 *    which turn they belong to, is the whole point.
 *
 * Neither entry point may drop or renumber `toolCallId` — that is a 400 from the
 * provider, strictly worse than a cache miss.
 */
export interface StaleElisionPolicy {
  /** Keep this many most-recent tool results verbatim. */
  keepRecent: number;
  /** Only elide results at least this long. */
  minChars: number;
}

/** Live request pack: current turn is hands-off (the module's original contract). */
export function elideForRequest(
  messages: LLMMessage[],
  currentTurnStart: number,
  policy: StaleElisionPolicy,
): ElideResult {
  return elideStaleToolResults(messages, {
    keepRecent: policy.keepRecent,
    minChars: policy.minChars,
    currentTurnStart,
  });
}

/** Durable transcript: age window only — the newest N results stay verbatim. */
export function elideForStorage(
  messages: LLMMessage[],
  policy: StaleElisionPolicy,
): ElideResult {
  return elideStaleToolResults(messages, {
    keepRecent: policy.keepRecent,
    minChars: policy.minChars,
    // `messages.length` == "no index is protected": eligibility is purely the
    // keepRecent window. Not a magic sentinel — an index past the last message.
    currentTurnStart: messages.length,
  });
}
