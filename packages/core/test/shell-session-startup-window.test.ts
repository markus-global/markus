/**
 * Startup noise must be decided by structure, not by timing.
 *
 * Regression for CI run 48771400532 (2026-12-11): `bash -i` on Linux without a
 * tty writes banners to **stderr** ("cannot set terminal process group", "no job
 * control in this shell") plus the echo of the init line. stdout and stderr are
 * two independent pipes, so that noise can be DELIVERED to Node after a command's
 * sentinel already resolved on the other pipe — and then it landed in the NEXT
 * command's window and was returned to the agent as its output.
 *
 * The fix is a per-stream startup window closed by a marker written on the same
 * pipe (a pipe is FIFO). These tests pin both directions:
 *   - startup noise never reaches a command's stdout (the bug), and
 *   - real command output — including stderr — is NOT swallowed by the window
 *     (the over-correction that would silently break every session).
 *
 * They are real subprocesses, not stubs. The banner assertions are scoped to
 * Linux on purpose: they are the exact strings GNU bash 5 prints. macOS's bash
 * 3.2 prints a different notice ("The default interactive shell is now zsh") —
 * that one comes from `-i` as well: `printf 'echo hi\n' | /bin/bash --norc
 * --noprofile -i` prints it, the same command without `-i` prints nothing
 * (measured 2026-12-12, bash 3.2.57). Removing `-i` removes it too; it is NOT
 * an outstanding item.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ShellSessionManager } from '../src/tools/shell-session.js';

/** Exactly what GNU bash 5 prints when interactive without a tty. */
const LINUX_BASH_NOISE = [
  'cannot set terminal process group',
  'no job control in this shell',
  'set +m 2>/dev/null; set +o emacs 2>/dev/null',
];

const isLinux = process.platform === 'linux';

describe('shell session startup window', () => {
  let manager: ShellSessionManager;
  let originalShell: string | undefined;

  beforeEach(() => {
    originalShell = process.env['SHELL'];
    process.env['SHELL'] = '/bin/sh';
    manager = new ShellSessionManager();
  });

  afterEach(() => {
    manager.destroyAll();
    if (originalShell === undefined) {
      delete process.env['SHELL'];
    } else {
      process.env['SHELL'] = originalShell;
    }
  });

  it('keeps the first command output intact and never leaks the window markers', async () => {
    const result = await manager.execute('agent-startup-1', 'echo first-value');

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('first-value');
    // The marker that closes a window is protocol, never output: if it shows up
    // in the result, the window logic is broken on every platform.
    expect(result.stdout).not.toContain('__MARKUS_INIT_');
  });

  it.skipIf(!isLinux)('drops GNU bash startup noise from the very first command window', async () => {
    const result = await manager.execute('agent-startup-2', 'echo first-value');

    expect(result.exitCode).toBe(0);
    // Exact equality is the point: the old implementation passed a `toContain`
    // check while returning the banners *plus* the value to the agent.
    expect(result.stdout.trim()).toBe('first-value');
    for (const noise of LINUX_BASH_NOISE) {
      expect(result.stdout).not.toContain(noise);
    }
  });

  it.skipIf(!isLinux)(
    'keeps a later command window clean even when the noise arrived in between',
    async () => {
      await manager.execute('agent-startup-3', 'true');
      const second = await manager.execute('agent-startup-3', 'echo second-value');

      expect(second.stdout.trim()).toBe('second-value');
      for (const noise of LINUX_BASH_NOISE) {
        expect(second.stdout).not.toContain(noise);
      }
    },
  );

  it('does not swallow a command stderr while the window is closing', async () => {
    const result = await manager.execute(
      'agent-startup-4',
      // The sleep is not decorative: stdout and stderr are separate pipes, so a
      // stderr write can legitimately be delivered *after* the stdout sentinel
      // resolved. The question here is only "does the startup window swallow a
      // command's own stderr?", so stderr must be on the wire first.
      'echo to-stderr >&2; sleep 0.1; echo to-stdout',
    );

    // Both streams are merged into `stdout` on purpose (that is how agents see
    // compiler errors). The window must only eat *startup* noise — a command
    // that talks to stderr on its first run must still be visible.
    expect(result.stdout).toContain('to-stderr');
    expect(result.stdout).toContain('to-stdout');
  });

  it('still parses the exit code of the first command', async () => {
    // `false` exits 1 without killing the shell (an `exit` builtin would end the
    // session and resolve with the "session exited" sentinel, which is a
    // different path).
    const result = await manager.execute('agent-startup-5', 'false');
    expect(result.exitCode).toBe(1);
  });

  it.skipIf(!isLinux)(
    'is structural: five fresh sessions in a row carry no startup noise',
    async () => {
      // A timing fix would pass once and flake later; every fresh session must
      // start clean because the window is closed by a marker, not by a race.
      for (let i = 0; i < 5; i += 1) {
        const result = await manager.execute(`agent-startup-loop-${i}`, 'echo clean');
        expect(result.stdout.trim()).toBe('clean');
      }
    },
  );

  it('keeps env continuity of the existing sentinel protocol', async () => {
    // Guards the protocol against the window change: dropping startup data must
    // not drop the command that follows the marker.
    await manager.execute('agent-startup-6', 'export STARTUP_WINDOW_TEST=hello');
    const result = await manager.execute('agent-startup-6', 'echo $STARTUP_WINDOW_TEST');
    expect(result.stdout).toContain('hello');
    expect(result.stdout).not.toContain('__MARKUS_INIT_');
  });
});