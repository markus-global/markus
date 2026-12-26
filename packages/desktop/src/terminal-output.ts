/**
 * Slice the terminal output produced since an exec started.
 *
 * The PTY ring buffer is capped at MAX_BUFFER_CHARS. Using `buffer.length` as
 * a marker therefore fails once the buffer reaches the cap: the length stops
 * changing although output is still arriving. Callers should track a
 * monotonic output sequence (`totalOutputChars`) instead and use this helper
 * to recover the tail belonging to the current command from the capped buffer.
 */
export function terminalOutputSince(buffer: string, totalOutputChars: number, startSeq: number): string {
  const produced = Math.max(0, totalOutputChars - startSeq);
  if (produced === 0) return '';
  return buffer.slice(-Math.min(produced, buffer.length));
}
