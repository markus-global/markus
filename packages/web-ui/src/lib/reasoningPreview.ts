/**
 * Collapsed reasoning preview helpers, adapted from DeepSeek Harness'
 * ReasoningRow (MIT). While reasoning is still streaming, a paragraph is only
 * safe to show after its first line is complete; otherwise the summary jumps
 * on every token.
 */

/** First line of the latest COMPLETED paragraph (a paragraph followed by a newline). */
export function latestCompletedParagraphFirstLine(text: string): string {
  let summary = '';
  let paragraphStart = 0;
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g;
  while (true) {
    const nextParagraph = separator.exec(text);
    const paragraphEnd = nextParagraph === null
      ? text.length
      : nextParagraph.index + nextParagraph[0].indexOf('\n');
    const newline = text.indexOf('\n', paragraphStart);
    if (newline !== -1 && newline <= paragraphEnd) {
      const candidate = text.slice(paragraphStart, newline).trim();
      if (candidate !== '') summary = candidate;
    }
    if (nextParagraph === null) return summary;
    paragraphStart = nextParagraph.index + nextParagraph[0].length;
  }
}

export interface ThinkingPreviewEntry {
  type: string;
  content?: string;
  metadata?: { isThinking?: unknown };
}

/**
 * The latest thinking text in a process run, reduced to a safe streaming
 * preview. Returns '' until the first complete paragraph line exists.
 */
export function latestThinkingPreview(entries: readonly ThinkingPreviewEntry[]): string {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type === 'text' && entry.metadata?.isThinking === true) {
      const text = latestCompletedParagraphFirstLine(entry.content ?? '');
      if (text) return text.replaceAll('**', '');
    }
  }
  return '';
}
