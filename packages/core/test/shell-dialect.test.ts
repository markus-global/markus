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
  cdShellCommand,
  sentinelTailPattern,
  scrubStreamedSentinel,
} from '../src/tools/shell-session.js';

const SENTINEL = '__MARKUS_DONE_abc123def456';

describe('shell dialect — cmd.exe (Windows)', () => {
  it('selects cmd on win32, posix elsewhere', () => {
    expect(shellDialectFor(true)).toBe('cmd');
    expect(shellDialectFor(false)).toBe('posix');
  });

  it('frame: reads %errorlevel% on its own line, CRLF-terminated — never $?', () => {
    const frame = frameShellCommand('cmd', 'echo hi', SENTINEL);
    expect(frame).toBe(`echo hi\r\necho ${SENTINEL}_%errorlevel%_\r\n`);
    expect(frame).not.toContain('$?');
  });

  it('frame: a failing command line is followed by the sentinel, not chained onto it', () => {
    // The sentinel line must be its OWN line: cmd expands %VAR% when it parses
    // the line, and a line is parsed only after the previous one ran.
    const frame = frameShellCommand('cmd', 'exit /b 3', SENTINEL);
    const lines = frame.split('\r\n');
    expect(lines[0]).toBe('exit /b 3');
    expect(lines[1]).toBe(`echo ${SENTINEL}_%errorlevel%_`);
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

  it('stream scrub removes the echoed POSIX sentinel command', () => {
    const cleaned = scrubStreamedSentinel('posix', SENTINEL, `out\necho ${SENTINEL}_$?_\n`);
    expect(cleaned).not.toContain(SENTINEL);
    expect(cleaned).toContain('out');
  });
});
