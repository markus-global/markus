/**
 * Windows ConPTY / cmd needs CR to submit a command line (measured 2026-12-31
 * on a Windows 10 box: `terminal__exec_terminal` wrote `echo %COMSPEC% & echo
 * hello\n` — the command was echoed but never ran; writing `\r` executed it).
 */
import { describe, it, expect } from 'vitest';
import { terminalCommandPayload, normalizeTerminalInput } from './terminal-output.js';

describe('terminalCommandPayload', () => {
  it('windows: terminates a bare command with CR', () => {
    expect(terminalCommandPayload('echo hi', 'win32')).toBe('echo hi\r');
  });

  it('windows: converts a trailing LF to CR (no LF left in front of it)', () => {
    expect(terminalCommandPayload('echo hi\n', 'win32')).toBe('echo hi\r');
    expect(terminalCommandPayload('echo hi\r\n', 'win32')).toBe('echo hi\r');
  });

  it('posix: keeps LF semantics', () => {
    expect(terminalCommandPayload('echo hi', 'linux')).toBe('echo hi\n');
    expect(terminalCommandPayload('echo hi\n', 'darwin')).toBe('echo hi\n');
  });
});

describe('normalizeTerminalInput', () => {
  it('windows: newlines become CR, CRLF is not doubled', () => {
    expect(normalizeTerminalInput('a\nb\r\nc', 'win32')).toBe('a\rb\rc');
  });

  it('posix: raw text is untouched', () => {
    expect(normalizeTerminalInput('a\nb', 'linux')).toBe('a\nb');
  });
});
