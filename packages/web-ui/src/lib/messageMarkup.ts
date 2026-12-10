/**
 * Message-body markup normalisation — ONE owner (RI-12 / RI-14).
 *
 * Before this module the "strip model markup" rule and the "is this an error
 * notice" predicate each had multiple inline copies inside
 * pages/ChatComponents.tsx. The copies drifted: the legacy `msg.text` path
 * re-typed the strip chain but FORGOT to strip `notify_context` comments, so
 * agent-internal notes leaked into the prose of old messages; and the error
 * predicate was written three different ways with different null-safety
 * (`(msg.text ?? '').startsWith('⚠')` vs `msg.text.startsWith('⚠')`). Both now
 * live here and are read by the segment path AND the legacy path.
 *
 * The strip regexes are copied VERBATIM from the previously-canonical inline
 * implementation (behaviour-preserving move, not a rewrite) — including the
 * space-prefixed ` think` marker, which mirrors the upstream quirk that
 * MarkdownMessage's thinkRegex also handles.
 */

const NOTIFY_CONTEXT_RE = /\n*<!--\s*notify_context:\s*[\s\S]*?-->/g;
const THINK_RE = / think[\s\S]*?(<\/think>|$)/g;
const TOOL_CALL_RE = /<(invoke|function_calls|antml:\w+)\b[\s\S]*?(<\/\1>|$)/g;
const TOOL_TAG_RE = /<\/?(invoke|function_calls|antml:\w+)[^>]*>/g;

/**
 * Strip model-internal markup from a message body before rendering as prose:
 * notify_context comments (agent-internal), think blocks, and tool-call markup.
 * Returns the trimmed text (`''` when nothing is left).
 */
export function stripModelMarkup(text: string): string {
  return text
    .replace(NOTIFY_CONTEXT_RE, '')
    .replace(THINK_RE, '')
    .replace(TOOL_CALL_RE, '')
    .replace(TOOL_TAG_RE, '')
    .trim();
}

/** Single owner of the "this message is an error notice" predicate (RI-14). */
export function isErrorNoticeMessage(msg: { isError?: boolean; text?: string | null }): boolean {
  return !!(msg.isError || (msg.text ?? '').startsWith('⚠'));
}
