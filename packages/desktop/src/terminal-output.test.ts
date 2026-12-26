import { describe, it, expect } from 'vitest';
import { terminalOutputSince } from './terminal-output.js';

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
