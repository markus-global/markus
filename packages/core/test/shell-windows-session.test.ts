/**
 * Real cmd.exe session tests (Windows only).
 *
 * The persistent session protocol had never been exercised on Windows — ci.yml
 * only ran storage tests there, and the POSIX shell e2e early-returns on
 * win32. So four POSIX-isms (cd 2>/dev/null, $? sentinel, POSIX init line,
 * LF-only sentinel matcher) shipped unnoticed and EVERY shell_execute on
 * Windows failed with "Failed to cd to …" / exitCode -1 (2026-12-30).
 *
 * These spawn a real cmd.exe (COMSPEC) through ShellSessionManager and pin the
 * contract: exit code in / out, state across calls, cwd with a Windows path,
 * timeout → session reset. They run on the windows-latest CI job.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ShellSessionManager } from '../src/tools/shell-session.js';
import { createShellTool } from '../src/tools/shell.js';
import { createBackgroundExecTool, createProcessTool } from '../src/tools/process-manager.js';
import { windowsOemEncoding } from '../src/tools/windows-codepage.js';

// What non-ASCII text cmd can round-trip at all depends on the host OEM code
// page: CP936 (zh-CN) carries 中文; on an en-US runner (CP437) `é` is the
// character that exercises the encoding (中文 becomes `?` by design there).
const NON_ASCII = windowsOemEncoding() === 'cp936' ? '你好中文' : 'café';

describe.skipIf(process.platform !== 'win32')('shell session — real cmd.exe (Windows)', () => {
  let manager: ShellSessionManager;

  beforeEach(() => {
    manager = new ShellSessionManager();
  });

  afterEach(() => {
    manager.destroyAll();
  });

  it('runs a command and reads its exit code (0)', async () => {
    const r = await manager.execute('agent-win-1', 'echo hello-cmd');
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('hello-cmd');
  });

  it('propagates a non-zero exit code through the sentinel', async () => {
    const r = await manager.execute('agent-win-2', 'cmd /c exit 7');
    expect(r.exitCode).toBe(7);
  });

  it('a failing command does not break the session — the next one still resolves', async () => {
    const bad = await manager.execute('agent-win-3', 'cmd /c exit 7');
    expect(bad.exitCode).toBe(7);
    const ok = await manager.execute('agent-win-3', 'echo after-fail');
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toContain('after-fail');
  });

  it('keeps cmd state (set) across commands in the same session', async () => {
    const set = await manager.execute('agent-win-4', 'set MARKUS_WIN_TEST=abc123', { timeoutMs: 5000 });
    expect(set.exitCode, `set → exit ${set.exitCode} stdout ${JSON.stringify(set.stdout)}`).toBe(0);
    const r = await manager.execute('agent-win-4', 'echo %MARKUS_WIN_TEST%', { timeoutMs: 5000 });
    expect(r.stdout, `echo → ${JSON.stringify(r.stdout)}`).toContain('abc123');
  });

  it('cds to a Windows cwd (spaces in the path) — no "Failed to cd to"', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'markus win cwd '));
    try {
      const r = await manager.execute('agent-win-5', 'cd', { cwd: dir });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain(dir);
      expect(r.stdout).not.toContain('Failed to cd');
    } finally {
      // The session holds the temp dir as its cwd — Windows refuses to rmdir a
      // directory another process is sitting in (EBUSY).
      manager.destroyAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('times out a hung command with exitCode -1 and a clean session afterwards', async () => {
    const hung = await manager.execute('agent-win-6', 'ping -n 30 127.0.0.1', { timeoutMs: 1500 });
    expect(hung.exitCode).toBe(-1);
    expect(hung.stdout).toContain('Command timed out');

    const after = await manager.execute('agent-win-6', 'echo still-alive');
    expect(after.exitCode).toBe(0);
    expect(after.stdout).toContain('still-alive');
  });

  it('first command output is clean — no cmd banner, no prompt, no POSIX init line', async () => {
    const r = await manager.execute('agent-win-7', 'echo clean-output', { timeoutMs: 5000 });
    expect(r.exitCode, `stdout ${JSON.stringify(r.stdout)}`).toBe(0);
    expect(r.stdout).not.toContain('set +m');
    expect(r.stdout).not.toContain('emacs');
    expect(r.stdout).not.toContain('Microsoft Windows');
    expect(r.stdout.trim()).toBe('clean-output');
  });

  it('echo after a failing command reports 0 — ERRORLEVEL does not go stale', async () => {
    const bad = await manager.execute('agent-win-8', 'cmd /c exit 7');
    expect(bad.exitCode).toBe(7);
    const ok = await manager.execute('agent-win-8', 'echo back-to-zero');
    expect(ok.exitCode).toBe(0);
  });

  it('non-ASCII text round-trips through the OEM code page (session output + cwd path)', async () => {
    // Node pipes are UTF-8; cmd (and console programs) speak the OEM code page
    // (CP936 on a Chinese Windows, CP437 on an en-US runner). chcp 65001 does
    // NOT change piped I/O — the fix is OEM encode/decode in Node.
    const dir = mkdtempSync(join(tmpdir(), `markus ${NON_ASCII} cwd `));
    try {
      const echo = await manager.execute('agent-win-9', `echo ${NON_ASCII}`, { timeoutMs: 10000 });
      expect(echo.exitCode, JSON.stringify(echo.stdout)).toBe(0);
      expect(echo.stdout).toContain(NON_ASCII);

      const cd = await manager.execute('agent-win-9', 'cd', { cwd: dir, timeoutMs: 10000 });
      expect(cd.exitCode, JSON.stringify(cd.stdout)).toBe(0);
      expect(cd.stdout).toContain(dir);
    } finally {
      manager.destroyAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('one-shot cmd path decodes OEM non-ASCII output', async () => {
    const tool = createShellTool();
    const out = JSON.parse(String(await tool.execute({ command: `echo ${NON_ASCII} one-shot` })));
    expect(out.status).toBe('success');
    expect(out.stdout).toContain(`${NON_ASCII} one-shot`);
  });

  it('one-shot cmd path keeps embedded double quotes intact (verbatim argv)', async () => {
    const tool = createShellTool();
    const out = JSON.parse(String(await tool.execute({ command: 'echo "hello world"' })));
    expect(out.status, JSON.stringify(out)).toBe('success');
    expect(out.stdout.trim()).toBe('"hello world"');
  });

  it('background_exec keeps embedded double quotes intact (verbatim argv)', async () => {
    const bg = createBackgroundExecTool();
    const proc = createProcessTool();
    const start = JSON.parse(await bg.execute({ command: 'echo "hello world"', timeout_seconds: 60 }));
    let out = '';
    for (let i = 0; i < 50; i++) {
      const r = JSON.parse(await proc.execute({ action: 'poll', sessionId: start.sessionId, tail: 200 }));
      out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
      if (out.includes('hello world')) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    await proc.execute({ action: 'kill', sessionId: start.sessionId }).catch(() => {});
    expect(out).toContain('"hello world"');
  });
});
