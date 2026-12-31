import { describe, it, expect } from 'vitest';
import { terminalOutputSince, windowsConsoleUtf8Init } from './terminal-output.js';

describe('terminalOutputSince', () => {
  it('returns only output produced since start when the ring buffer grows', () => {
    expect(terminalOutputSince('PREFIXnew-output', 16, 6)).toBe('new-output');
  });

  it('still returns produced output when the buffer is at its cap and length stops growing', () => {
    const buffer = '0123456789'; // at MAX_BUFFER_CHARS; length did not change
    const startSeq = 100;
    const totalOutputChars = 105;
    expect(terminalOutputSince(buffer, totalOutputChars, startSeq)).toBe('56789');
  });

  it('returns empty string when no output was produced', () => {
    expect(terminalOutputSince('same', 42, 42)).toBe('');
  });

  it('does not underflow if a caller passes a future sequence', () => {
    expect(terminalOutputSince('buffer', 1, 2)).toBe('');
  });
});

describe('windowsConsoleUtf8Init', () => {
  it('cmd.exe: chcp 65001 with the cmd redirect, CR-terminated', () => {
    expect(windowsConsoleUtf8Init('C:\\Windows\\System32\\cmd.exe', 'win32')).toBe('chcp 65001>nul\r');
  });

  it('PowerShell: chcp 65001 piped to Out-Null (no cmd redirect syntax)', () => {
    expect(windowsConsoleUtf8Init('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'win32'))
      .toBe('chcp 65001 | Out-Null\r');
    expect(windowsConsoleUtf8Init('C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'win32'))
      .toBe('chcp 65001 | Out-Null\r');
  });

  it('nothing on POSIX — macOS/Linux terminals are already UTF-8', () => {
    expect(windowsConsoleUtf8Init('/bin/zsh', 'darwin')).toBeNull();
    expect(windowsConsoleUtf8Init('/bin/bash', 'linux')).toBeNull();
  });
});
