import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ShellSessionManager, shellSessionIdFor } from '../src/tools/shell-session.js';
import { SHELL_SESSION_IDLE_TIMEOUT_MS, SHELL_MAX_SESSIONS_PER_AGENT } from '@markus/shared';

describe('ShellSessionManager', () => {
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

  it('creates default session for agent lazily on execute', async () => {
    const result = await manager.execute('agent-1', 'echo session-test');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('session-test');

    const sessions = manager.listForAgent('agent-1');
    expect(sessions.length).toBe(1);
    expect(sessions[0].alive).toBe(true);
  });

  it('persists shell state across commands in same session', async () => {
    await manager.execute('agent-2', 'export MARKUS_TEST=hello');
    const result = await manager.execute('agent-2', 'echo $MARKUS_TEST');
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('hello');
  });

  it('creates named session via create()', async () => {
    const session = manager.create('agent-3', 'build');
    expect(session).not.toBeNull();
    expect(session!.alive).toBe(true);

    const result = await manager.execute('agent-3', 'echo named-session', {
      sessionId: 'agent-3:build',
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('named-session');
  });

  it('returns null when max sessions per agent exceeded', async () => {
    // 上限以常量为准（并发会话隔离后默认 shell 按会话细分，帽从 3 提到 16）。
    for (let i = 0; i < SHELL_MAX_SESSIONS_PER_AGENT; i++) {
      expect(manager.create('agent-4', `s${i}`)).not.toBeNull();
    }
    const overflow = manager.create('agent-4', 'one-too-many');
    expect(overflow).toBeNull();
  });

  it('returns error for unknown session id', async () => {
    const result = await manager.execute('agent-5', 'echo x', {
      sessionId: 'agent-5:nonexistent',
    });
    expect(result.exitCode).toBe(-1);
    expect(result.stdout).toContain('not found');
  });

  it('returns busy message when session has pending command', async () => {
    const session = manager.getOrCreateDefault('agent-6');
    const slowPromise = session.execute('sleep 2 && echo slow', 5000);
    const busyResult = await session.execute('echo fast', 1000);
    expect(busyResult.exitCode).toBe(-1);
    expect(busyResult.stdout).toContain('busy');
    await slowPromise;
  });

  it('kills session and removes from registry', async () => {
    await manager.execute('agent-7', 'echo before-kill');
    const sessions = manager.listForAgent('agent-7');
    expect(sessions.length).toBe(1);

    const killed = manager.killSession(`${sessions[0].id}`);
    expect(killed).toBe(true);
    expect(manager.listForAgent('agent-7')).toHaveLength(0);
  });

  it('killAllForAgent removes all agent sessions', async () => {
    manager.create('agent-8', 'a');
    manager.create('agent-8', 'b');
    expect(manager.listForAgent('agent-8').length).toBe(2);

    manager.killAllForAgent('agent-8');
    expect(manager.listForAgent('agent-8')).toHaveLength(0);
  });

  it('destroyAll cleans up all sessions', async () => {
    await manager.execute('agent-9', 'echo one');
    manager.create('agent-10', 'x');
    manager.destroyAll();
    expect(manager.listForAgent('agent-9')).toHaveLength(0);
    expect(manager.listForAgent('agent-10')).toHaveLength(0);
  });

  it('handles cd to invalid directory', async () => {
    const result = await manager.execute('agent-11', 'echo fail', {
      cwd: '/nonexistent/path/xyz123',
    });
    expect(result.exitCode).toBe(-1);
    expect(result.stdout).toContain('Failed to cd');
  });

  it('times out long-running commands', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const execPromise = manager.execute('agent-12', 'sleep 30', { timeoutMs: 500 });
    await vi.advanceTimersByTimeAsync(600);
    const result = await execPromise;
    expect(result.exitCode).toBe(-1);
    expect(result.stdout).toContain('timed out');
    vi.useRealTimers();
  }, 15000);

  it('cleans up dead sessions on get()', async () => {
    const session = manager.getOrCreateDefault('agent-13');
    session.kill();
    const retrieved = manager.get(shellSessionIdFor('agent-13'));
    expect(retrieved).toBeUndefined();
  });

  it('kills idle sessions after timeout', async () => {
    vi.useFakeTimers();
    await manager.execute('agent-14', 'echo idle-test');
    expect(manager.listForAgent('agent-14')).toHaveLength(1);

    vi.advanceTimersByTime(SHELL_SESSION_IDLE_TIMEOUT_MS + 1000);
    await vi.runAllTimersAsync();

    expect(manager.listForAgent('agent-14')).toHaveLength(0);
    vi.useRealTimers();
  });

  it('a command that reads the session stdin does not swallow the sentinel', async () => {
    // Regression (measured on macOS rc.5, 2026-12-31): the sentinel line sat in
    // the session's stdin pipe behind the command, so `cat` (or a bare
    // `markus tool call x --args-file -`) ate it — the shell never echoed the
    // sentinel, the call waited out its timeout and the session was reset
    // (env vars / shell state lost). The command's stdin is /dev/null now.
    const r1 = await manager.execute('agent-stdin', 'cat', { timeoutMs: 5000 });
    expect(r1.exitCode).toBe(0);
    const r2 = await manager.execute('agent-stdin', 'echo still-alive');
    expect(r2.exitCode).toBe(0);
    expect(r2.stdout).toContain('still-alive');
  }, 20000);

  it('heredoc and trailing-comment commands still reach the sentinel', async () => {
    // The frame wraps the command in a brace group — a heredoc body and a
    // trailing `# comment` must both survive the wrapper.
    const heredoc = await manager.execute('agent-heredoc', "cat <<'EOF'\nhello-heredoc\nEOF");
    expect(heredoc.exitCode).toBe(0);
    expect(heredoc.stdout).toContain('hello-heredoc');
    const comment = await manager.execute('agent-heredoc', 'echo comment-ok  # trailing note');
    expect(comment.exitCode).toBe(0);
    expect(comment.stdout).toContain('comment-ok');
  }, 20000);

  it('cd still persists across commands inside the brace-group frame', async () => {
    await manager.execute('agent-cd', 'cd /tmp');
    const pwd = await manager.execute('agent-cd', 'pwd');
    expect(pwd.exitCode).toBe(0);
    expect(pwd.stdout.trim()).toBe('/tmp');
  }, 20000);
});
