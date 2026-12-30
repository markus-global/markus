/**
 * `markus tool list --names-only | find /c "name"` (Windows, rc.2 probe) with a
 * downstream that exits early crashed the CLI with an uncaught EPIPE stack.
 * `| head` / `| more q` hit the same path on every platform.
 */
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { installEpipeGuard } from '../src/output.js';

describe('installEpipeGuard', () => {
  it('exits 0 when stdout emits EPIPE', () => {
    const stream = new EventEmitter();
    const exit = vi.fn();
    installEpipeGuard(stream as never, exit);
    stream.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('ignores other stream errors (leaves them to node)', () => {
    const stream = new EventEmitter();
    const exit = vi.fn();
    installEpipeGuard(stream as never, exit);
    expect(() => stream.emit('error', Object.assign(new Error('boom'), { code: 'EIO' }))).not.toThrow();
    expect(exit).not.toHaveBeenCalled();
  });
});
