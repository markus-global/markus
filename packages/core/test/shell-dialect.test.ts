/**
 * The persistent session protocol is shell-dialect-specific.
 *
 * Regression for the Windows breakage (2026-12-30): the session spawned
 * cmd.exe on Windows (b1052ec97) but every protocol string stayed POSIX —
 * `cd … 2>/dev/null` (cmd treats that as a file redirect → "Failed to cd to"),
 * `echo <sentinel>_$?_` ($? is not a cmd variable → sentinel never matches →
 * every command hits the timeout), a POSIX init line, and a sentinel regex
 * that did not allow the CR of cmd's CRLF output. Every shell_execute on
 * Windows failed with exitCode -1.
 *
 * These are pure string tests so they run (and pin the contract) on every
 * platform. The real cmd.exe path is exercised in shell-windows-session.test.ts
 * (win32 only).
 */
import { describe, it, expect } from 'vitest';
import {
  shellDialectFor,
  shellInitLine,
  frameShellCommand,
  shellStartupPayload,
  cdShellCommand,
  sentinelTailPattern,
  scrubStreamedSentinel,
  scrubCmdPrompt,
  CMD_PROMPT_TOKEN,
} from '../src/tools/shell-session.js';

const SENTINEL = '__MARKUS_DONE_abc123def456';

describe('shell dialect — cmd.exe (Windows)', () => {
  it('selects cmd on win32, posix elsewhere', () => {
    expect(shellDialectFor(true)).toBe('cmd');
    expect(shellDialectFor(false)).toBe('posix');
  });

  it('frame: reads %errorlevel% on its own line, CRLF-terminated — never $?', () => {
    const frame = frameShellCommand('cmd', 'echo hi', SENTINEL);
    expect(frame).toBe(`(call )\r\necho hi\r\necho ${SENTINEL}_%errorlevel%_\r\n`);
    expect(frame).not.toContain('$?');
  });

  it('frame: resets ERRORLEVEL first — cmd keeps a stale code where POSIX resets $?', () => {
    // `echo hi` after a failing command: cmd leaves ERRORLEVEL at the old value
    // (echo does not touch it) → the sentinel would report a stale code.
    // `(call )` clears it to 0 before the command runs.
    const frame = frameShellCommand('cmd', 'echo hi', SENTINEL);
    expect(frame.split('\r\n')[0]).toBe('(call )');
  });

  it('frame: a failing command line is followed by the sentinel, not chained onto it', () => {
    // The sentinel line must be its OWN line: cmd expands %VAR% when it parses
    // the line, and a line is parsed only after the previous one ran.
    const frame = frameShellCommand('cmd', 'cmd /c exit 3', SENTINEL);
    const lines = frame.split('\r\n');
    expect(lines[0]).toBe('(call )');
    expect(lines[1]).toBe('cmd /c exit 3');
    expect(lines[2]).toBe(`echo ${SENTINEL}_%errorlevel%_`);
  });

  it('startup payload: cmd writes both stream markers (no POSIX init, no >&2)', () => {
    const payload = shellStartupPayload('cmd', {
      stdout: '__MARKUS_INIT_OUT_ab_',
      stderr: '__MARKUS_INIT_ERR_ab_',
    });
    expect(payload).toBe('echo __MARKUS_INIT_OUT_ab_\r\necho __MARKUS_INIT_ERR_ab_ 1>&2\r\n');
    expect(payload).not.toContain('set +m');
    expect(payload).not.toContain('2>/dev/null');
  });

  it('sentinel matcher accepts CRLF output and negative exit codes', () => {
    const re = sentinelTailPattern('cmd', SENTINEL);
    const zero = `some output\r\n${SENTINEL}_0_\r\n`.match(re);
    expect(zero?.[1]).toBe('0');
    // A crashed Windows process reports a negative code (0xC0000005 → -1073741819).
    const crashed = `\r\n${SENTINEL}_-1073741819_\r\n`.match(re);
    expect(crashed?.[1]).toBe('-1073741819');
  });

  it('sentinel matcher does not match a sentinel with no exit code (still running)', () => {
    const re = sentinelTailPattern('cmd', SENTINEL);
    expect(`${SENTINEL}_%errorlevel%_\r\n`.match(re)).toBeNull();
  });

  it('sentinel matcher tolerates trailing newlines after the sentinel (cmd prompt noise)', () => {
    // Measured 2026-12-30: `…_0_\r\n\r\n` — the end-anchored pattern missed it
    // and the command sat until its timeout. The cmd pattern is unanchored.
    const re = sentinelTailPattern('cmd', SENTINEL);
    expect(`clean-output\r\n\r\n${SENTINEL}_0_\r\n\r\n`.match(re)?.[1]).toBe('0');
  });

  it('cd: cmd switches drive + dir with a plain quoted path — no POSIX redirect', () => {
    expect(cdShellCommand('cmd', 'C:\\Users\\Jason\\.markus\\workspace')).toBe(
      'cd /d "C:\\Users\\Jason\\.markus\\workspace"',
    );
    expect(cdShellCommand('cmd', 'C:\\temp dir\\ws')).not.toContain('2>/dev/null');
    expect(cdShellCommand('cmd', 'C:\\temp dir\\ws')).toBe('cd /d "C:\\temp dir\\ws"');
  });

  it('init: cmd has no POSIX init line (/Q already turns echo off)', () => {
    expect(shellInitLine('cmd')).toBe('');
  });

  it('stream scrub removes the cmd sentinel fragment (cmd /Q does not echo the input line)', () => {
    const text = `partial output\r\n${SENTINEL}_0_\r\n`;
    const scrubbed = scrubStreamedSentinel('cmd', SENTINEL, text);
    expect(scrubbed).not.toContain(SENTINEL);
    expect(scrubbed).toContain('partial output');
  });
});

describe('shell dialect — posix (contract unchanged)', () => {
  it('frame: $? sentinel on its own line, LF-terminated', () => {
    expect(frameShellCommand('posix', 'echo hi', SENTINEL)).toBe(
      `echo hi\necho ${SENTINEL}_$?_\n`,
    );
  });

  it('sentinel matcher captures the exit code and tolerates a trailing CR', () => {
    const re = sentinelTailPattern('posix', SENTINEL);
    expect(`out\n${SENTINEL}_7_\n`.match(re)?.[1]).toBe('7');
    expect(`${SENTINEL}_0_\r\n`.match(re)?.[1]).toBe('0');
  });

  it('cd: keeps the POSIX redirect that swallows a missing-dir error message', () => {
    expect(cdShellCommand('posix', '/tmp/ws')).toBe('cd "/tmp/ws" 2>/dev/null');
  });

  it('init: keeps the job-control / echo neutralisation', () => {
    expect(shellInitLine('posix')).toBe('set +m 2>/dev/null; set +o emacs 2>/dev/null\n');
  });

  it('startup payload: init line + both stream markers, LF-terminated', () => {
    const payload = shellStartupPayload('posix', {
      stdout: '__MARKUS_INIT_OUT_ab_',
      stderr: '__MARKUS_INIT_ERR_ab_',
    });
    expect(payload).toBe(
      'set +m 2>/dev/null; set +o emacs 2>/dev/null\n'
        + 'echo __MARKUS_INIT_OUT_ab_\n'
        + 'echo __MARKUS_INIT_ERR_ab_ >&2\n',
    );
  });

  it('stream scrub removes the echoed POSIX sentinel command', () => {
    const cleaned = scrubStreamedSentinel('posix', SENTINEL, `out\necho ${SENTINEL}_$?_\n`);
    expect(cleaned).not.toContain(SENTINEL);
    expect(cleaned).toContain('out');
  });
});

describe('windows codepage helper — off-Windows fallback', () => {
  it.skipIf(process.platform === 'win32')('is plain UTF-8 when not on Windows', async () => {
    const { windowsOemEncoding, encodeShellInput, createOutputDecoder } = await import(
      '../src/tools/windows-codepage.js'
    );
    expect(windowsOemEncoding()).toBeNull();
    expect(encodeShellInput('你好').toString('utf8')).toBe('你好');
    expect(createOutputDecoder().write(Buffer.from('你好', 'utf8'))).toBe('你好');
  });
});


describe('cmd prompt scrub — must not eat ANSI (2026-12-30 Windows probe)', () => {
  it('does not use ESC as the prompt token (ESC is what colour output uses)', () => {
    expect(CMD_PROMPT_TOKEN).not.toBe('\x1b');
  });

  it('strips the prompt marker but keeps ANSI colour escapes from child programs', () => {
    const raw = `\x07\x1b[1m\x1b[36mMarkus Doctor\x1b[0m\x07`;
    const cleaned = scrubCmdPrompt(raw);
    expect(cleaned).toBe('\x1b[1m\x1b[36mMarkus Doctor\x1b[0m');
  });
});

