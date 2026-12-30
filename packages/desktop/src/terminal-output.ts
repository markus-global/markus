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


/**
 * What to write to the PTY so `command` actually runs.
 *
 * Windows ConPTY / cmd treats a bare LF as a line break inside the input
 * buffer, not as Enter: the command is echoed but never executed (measured
 * 2026-12-31 on Windows 10: `echo %COMSPEC% & echo hello\n` printed the echo
 * and stopped; `\r` executed). POSIX ptys accept `\n`.
 */
export function terminalCommandPayload(command: string, platform: string = process.platform): string {
  if (platform === 'win32') {
    return command.endsWith('\r') ? command : `${command.replace(/\r?\n?$/, '')}\r`;
  }
  return command.endsWith('\n') || command.endsWith('\r') ? command : `${command}\n`;
}

/** Normalise raw terminal input for the platform's line discipline (LF → CR on Windows). */
export function normalizeTerminalInput(data: string, platform: string = process.platform): string {
  if (platform !== 'win32') return data;
  return data.replace(/\r?\n/g, '\r');
}
