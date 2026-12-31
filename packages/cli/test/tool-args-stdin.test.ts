/**
 * `markus tool call <name> --args-file -` hangs forever when stdin is an open
 * pipe that never sends anything (the Windows cmd session's stdin is such a
 * pipe — seen 2026-12-30: 15s zero output, then the shell timed the command
 * out). It must fail with an actionable hint instead.
 */
import { describe, it, expect } from 'vitest';
import { PassThrough } from 'node:stream';
import { readStdinText } from '../src/commands/tool.js';

describe('readStdinText (--args-file -)', () => {
  it('reads the JSON the caller piped in', async () => {
    const input = new PassThrough();
    const p = readStdinText({ input: input as never, timeoutMs: 1000 });
    input.end('{"a":1}');
    await expect(p).resolves.toBe('{"a":1}');
  });

  it('rejects with a hint after the timeout when nothing arrives', async () => {
    const input = new PassThrough(); // never ends
    await expect(readStdinText({ input: input as never, timeoutMs: 30 })).rejects.toThrow(/stdin/i);
  });

  it('keeps the interactive TTY behaviour: reads typed JSON with no timer', async () => {
    const input = new PassThrough();
    (input as unknown as { isTTY?: boolean }).isTTY = true;
    const p = readStdinText({ input: input as never, timeoutMs: 5 });
    setTimeout(() => input.end('{"typed":true}'), 30); // outlives the pipe timeout
    await expect(p).resolves.toBe('{"typed":true}');
  });

  it('rejects with a hint when the stream ends without data', async () => {
    const input = new PassThrough();
    const p = readStdinText({ input: input as never, timeoutMs: 1000 });
    input.end('');
    await expect(p).rejects.toThrow(/stdin/i);
  });
});
