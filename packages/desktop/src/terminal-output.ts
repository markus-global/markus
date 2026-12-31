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

/**
 * First line to send to a Windows embedded terminal: switch the console code
 * page to UTF-8.
 *
 * The embedded terminal runs in a ConPTY whose console code page is the system
 * OEM one (936 on a Chinese Windows). Under a ConPTY the console has VT
 * processing on, and node/Electron then write raw UTF-8 bytes — which the
 * console decodes as GBK: `—` shows up as `鈥?`, box drawing as `鈺斺晲`.
 * Measured on Windows rc.5 (2026-12-31): `chcp` → 936; `chcp 65001` →
 * `markus doctor` borders and the CLI's em dashes render correctly; `chcp 936`
 * → garbled again. Only the CP made the difference, no code change.
 *
 * Also ask the shell in its own dialect: PowerShell prefers `| Out-Null`,
 * cmd.exe `>nul`.
 */
export function windowsConsoleUtf8Init(shellFile: string, platform: string = process.platform): string | null {
  if (platform !== 'win32') return null;
  const isPowerShell = /powershell|pwsh/i.test(shellFile);
  return isPowerShell ? 'chcp 65001 | Out-Null\r' : 'chcp 65001>nul\r';
}

/** Normalise raw terminal input for the platform's line discipline (LF → CR on Windows). */
export function normalizeTerminalInput(data: string, platform: string = process.platform): string {
  if (platform !== 'win32') return data;
  return data.replace(/\r?\n/g, '\r');
}
