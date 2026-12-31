/**
 * Persistent shell session manager.
 *
 * Instead of spawning a new `sh -c` per tool call (one-shot), this keeps a
 * long-running shell process alive. cd, env vars, and shell state persist
 * across commands within the same session.
 *
 * Command completion is detected via a unique sentinel line echoed after the
 * command finishes, carrying the exit code.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  SHELL_TIMEOUT_DEFAULT_MS,
  SHELL_TIMEOUT_MAX_MS,
  SHELL_MAX_SESSIONS_PER_AGENT,
  SHELL_SESSION_IDLE_TIMEOUT_MS,
  SHELL_SESSION_MAX_OUTPUT_BYTES,
} from '@markus/shared';
import { existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { killProcessTree } from './process-group.js';
import { createOutputDecoder, encodeShellInput } from './windows-codepage.js';

/**
 * Pick the shell used for persistent sessions.
 *
 * WHY NOT `$SHELL`
 * ----------------
 * `$SHELL` mirrors the *user's login shell*, which is frequently NOT a POSIX
 * shell: fish, csh/tcsh, nu, pwsh…  The session protocol below relies on POSIX
 * behaviour (piping a command in, sourcing a sentinel back out), so a
 * non-POSIX shell makes **every command fail instantly** with confusing errors
 * like `Unable to read input file: Is a directory` — the agent then reports
 * "commands don't work / hang", which is misdiagnosed as a timeout bug.
 *
 * We therefore prefer a known-good POSIX shell and only fall back to `$SHELL`
 * as a last resort.
 */
function resolvePosixShell(): string {
  for (const candidate of ['/bin/bash', '/bin/zsh', '/bin/sh']) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return process.env['SHELL'] || '/bin/sh';
}

export interface ShellSession {
  id: string;
  agentId: string;
  process: ChildProcess;
  cwd: string;
  createdAt: number;
  lastUsedAt: number;
  alive: boolean;
  /**
   * The shell leads its own POSIX process group, so killing the session also
   * reaps whatever the agent launched through it.
   */
  isolatedGroup: boolean;
}

interface PendingCommand {
  sentinel: string;
  output: string;
  /** Total chars the command has produced, including what was discarded. */
  seenChars: number;
  /** Full-output log on disk, once the output grew past the spool threshold. */
  spoolPath: string | null;
  resolve: (result: { stdout: string; exitCode: number }) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Spool to disk only past this much output — small commands stay in memory. */
const SHELL_SPOOL_THRESHOLD_CHARS = 64_000;
/** Head of the spooled log echoed back in-band: usually the interesting part. */
const SHELL_SPOOL_HEAD_CHARS = 4_000;

/**
 * Replace a silently shortened output with head + pointer + tail.
 *
 * The old behaviour kept the tail and dropped the head with a bare
 * `[... truncated ...]`, so the error message / diff header / first rows were
 * gone FOREVER and the only way to see them was re-running the command — the
 * most expensive thing an agent can do inside a tool loop. The pointer makes the
 * recovery cost one cheap read instead.
 */
export function withSpoolPointer(tail: string, spoolPath: string | null, totalChars: number): string {
  if (!spoolPath) return tail;
  let head = '';
  try {
    head = readFileSync(spoolPath, 'utf8').slice(0, SHELL_SPOOL_HEAD_CHARS);
  } catch {
    // The pointer is still useful even when the head cannot be re-read.
  }
  const omitted = Math.max(0, totalChars - head.length - tail.length);
  const pointer =
    `[... ${totalChars.toLocaleString()} chars total · ${omitted.toLocaleString()} chars omitted here · ` +
    `FULL LOG: ${spoolPath} — read that file (file_read, or \`sed -n '1,200p' ${spoolPath}\`) ` +
    `instead of re-running this command]`;
  return head ? `${head}\n${pointer}\n…(tail)…\n${tail}` : `${pointer}\n${tail}`;
}

/**
 * Single source of truth for the persistent-shell session key.
 *
 * Explicit name → `${agentId}:${name}`. Otherwise the DEFAULT session is keyed
 * by EXECUTION CONTEXT (conversation / task session), NOT by agent: a shell
 * process is a physical serial resource (one stdin/stdout, sentinel protocol),
 * so an agent-wide default turned every concurrent worker's commands into one
 * global queue — a `sleep 210` CI poll in one worker froze `git diff` in another
 * for 148s (2026-11-22 incident). Per-context defaults let workers run shells
 * in parallel while preserving cwd/env continuity WITHIN a conversation.
 *
 * Both the executor (shell.ts) and the write-lock derivation (agent.ts) MUST
 * use this one function — two formulas would lock a different session than the
 * one actually executed.
 */
export function shellSessionIdFor(agentId: string, explicitName?: string, contextId?: string): string {
  return `${agentId}:${explicitName ?? `ctx:${contextId ?? 'default'}`}`;
}

/** Raised when the per-agent session cap is hit; callers fall back to one-shot spawn. */
/**
 * Render the per-command environment prefix for a persistent shell.
 *
 * Pure and platform-parameterised so the Windows `set "K=V"` path is exercised
 * on every CI platform (the persistent-shell e2e test skips win32 — V3).
 * Values never enter argv on POSIX either: they are exported inside the
 * command line fed to the session's stdin.
 */
export function renderShellEnvPrefix(
  env: Record<string, string>,
  command: string,
  isWindows: boolean = process.platform === 'win32',
): string {
  const entries = Object.entries(env);
  if (entries.length === 0) return command;
  if (isWindows) {
    // cmd.exe: `set "K=V"` quotes the assignment; an embedded `"` is escaped by doubling.
    return entries.map(([k, v]) => `set "${k}=${String(v).replace(/"/g, '""')}"`).join(' & ') + ' & ' + command;
  }
  return entries.map(([k, v]) => `export ${k}=${JSON.stringify(v)}`).join('; ') + '; ' + command;
}

// ── Shell dialect ────────────────────────────────────────────────────────────
//
// A persistent session runs in the platform shell: POSIX sh/bash on
// macOS/Linux, cmd.exe (COMSPEC) on Windows. Everything the session protocol
// writes — the init line, the exit-code sentinel, the cwd switch, the matcher
// that reads the sentinel back — is dialect-specific. All four used to be
// POSIX-only while only the shell binary was platform-selected, so on Windows
// a session could never complete a single command: `cd … 2>/dev/null` fails
// (cmd reads it as a redirect to dev\null → "Failed to cd to …"), `$?` is not
// a cmd variable (echo prints it literally → the sentinel never matches → the
// command runs to the timeout), the init line is POSIX syntax, and cmd output
// is CRLF but the matcher only allowed \n.
//
// Keep the dialect in ONE place: a new protocol line must not be added
// POSIX-only again (same defect class — one invariant, several writers).

export type ShellDialect = 'posix' | 'cmd';

export function shellDialectFor(isWindows: boolean = process.platform === 'win32'): ShellDialect {
  return isWindows ? 'cmd' : 'posix';
}

/**
 * Session init line.
 *
 * cmd: nothing (`/Q` already turns echo off; the code-page handling lives in
 * windows-codepage.ts — `chcp 65001` does not affect piped I/O).
 * posix: neutralise job control + input echo (see ManagedSession notes).
 */
export function shellInitLine(dialect: ShellDialect): string {
  return dialect === 'cmd' ? '' : 'set +m 2>/dev/null; set +o emacs 2>/dev/null\n';
}

/**
 * Frame `command` so its exit code can be read back from the sentinel line.
 *
 * cmd: the sentinel echo rides the SAME line as the command (so a child that
 * reads stdin cannot swallow it) and goes through `call echo %^errorlevel%` —
 * the caret defers the expansion to the second parse `call` performs, i.e.
 * AFTER the command ran (cmd expands %VAR% when it parses a line).
 * `(call )` first: unlike POSIX `$?` (reset by every command — `echo` sets 0),
 * cmd's ERRORLEVEL persists until some command changes it, so `echo hi` after
 * a failing command would report the STALE code. `(call )` clears it to 0
 * (measured 2026-12-30, windows-latest CI).
 * `-?` because a crashed Windows process reports a negative exit code
 * (0xC0000005 → -1073741819).
 */
export function frameShellCommand(dialect: ShellDialect, command: string, sentinel: string): string {
  if (dialect === 'cmd') {
    // Sentinel on the SAME line as the command, deliberately. cmd reads a line
    // from its stdin before running it; a sentinel queued on the next line sat
    // in the pipe while the command ran, and a child that reads stdin (a bare
    // `markus tool call x --args-file -`) swallowed it → no sentinel → timeout
    // (Windows probe 2026-12-31). `%errorlevel%` must still expand AFTER the
    // command, so the echo goes through `call` (second parse) and a caret keeps
    // the first parse from expanding it early.
    return `(call )\r\n${command} & call echo ${sentinel}_%^errorlevel%_\r\n`;
  }
  // POSIX: the sentinel stays on its OWN line — a same-line `; echo …` would be
  // swallowed by a heredoc body or a trailing `# comment`, both everyday agent
  // shapes. What breaks there is a child that READS the session stdin: the
  // sentinel sits in the pipe right behind the command line, the child eats it,
  // the shell never echoes it, and the call waits out its timeout and resets
  // the session (measured 2026-12-31 on macOS rc.5: bare `markus tool call x
  // --args-file -` printed its own 10 s stdin hint, then shell_execute hung to
  // its 60 s timeout and the session was reset = env / shell state lost — the
  // same failure the cmd branch fixed the same day).
  // Braces, not a subshell: `cd`, `export` and functions stay in this shell.
  // The group's stdin is /dev/null, so an un-redirected child gets EOF instead
  // of the sentinel; heredocs inside still work (they are the child's own
  // redirection). The group's exit status is the last command's → `$?` below.
  return `{\n${command}\n} </dev/null\necho ${sentinel}_$?_\n`;
}

/**
 * What to write to the session's stdin at startup: the dialect init line plus
 * (optionally) the two startup-window markers, in ONE write.
 *
 * cmd: no init line; its banner ("Microsoft Windows [Version …]") is a
 * startup-emitted stream just like bash's, so it gets the same marker window.
 */
export function shellStartupPayload(
  dialect: ShellDialect,
  markers: { stdout: string; stderr: string } | null,
): string {
  const init = shellInitLine(dialect);
  if (!markers) return init;
  if (dialect === 'cmd') {
    return `${init}echo ${markers.stdout}\r\necho ${markers.stderr} 1>&2\r\n`;
  }
  return `${init}echo ${markers.stdout}\necho ${markers.stderr} >&2\n`;
}

/**
 * Command text that switches the session's working directory.
 *
 * cmd needs `/d` (otherwise changing drive fails) and a plain quoted path:
 * the POSIX `2>/dev/null` suffix is a file redirect there ("The system cannot
 * find the path specified" → exit 1 → `Failed to cd to …` on EVERY call).
 */
export function cdShellCommand(dialect: ShellDialect, cwd: string): string {
  if (dialect === 'cmd') return `cd /d "${cwd}"`;
  return `cd ${JSON.stringify(cwd)} 2>/dev/null`;
}

/** Matcher for the trailing sentinel line. cmd output is CRLF → allow the \r. */
export function sentinelTailPattern(dialect: ShellDialect, sentinel: string): RegExp {
  // cmd: find the sentinel ANYWHERE in the buffer. cmd writes prompt/newline
  // noise around the echo output, so the sentinel is not always the last thing
  // in the buffer when a chunk lands (measured 2026-12-30, windows-latest:
  // partial output ended `…_0_\r\n\r\n` → the end-anchored pattern missed and
  // the command waited for its timeout). The sentinel is a per-command random
  // nonce, so there is exactly one occurrence to find.
  if (dialect === 'cmd') return new RegExp(`${sentinel}_(-?\\d+)_`);
  return new RegExp(`${sentinel}_(\\d+)_\\r?\\n?$`);
}

/** Remove an in-flight sentinel fragment from streamed (partial) output. */
export function scrubStreamedSentinel(dialect: ShellDialect, sentinel: string, text: string): string {
  // POSIX shells echo the sentinel command line in `bash -i` (and the old
  // `set +o emacs` fallback); cmd /Q does not echo input, only the echo's
  // own output — so the fragment there starts at the sentinel itself.
  if (dialect === 'cmd') return text.replace(new RegExp(`${sentinel}[-\\d_]*\\r?\\n?`, 'g'), '');
  return text.replace(new RegExp(`echo ${sentinel}_\\$\\?_\\n?`), '');
}

/**
 * Windows: copy `env` with `binDir` FIRST on PATH and a single PATH-like key.
 *
 * Node copies env entries with their original casing (`Path`), so a bare
 * `env['PATH'] = …` can leave BOTH `Path` and `PATH` in the block and Windows
 * resolves the old `Path`. Observed on a Windows box (2026-12-31): the Desktop
 * prepends `~\.markus\bin` at startup, yet the agent shell still resolved
 * `markus` to `Programs\Markus\Markus.exe` (GUI, prints nothing). Normalise
 * here so every session sees the bundled shim first, whatever PATH carried.
 */
export function withBinDirFirstOnPath(env: NodeJS.ProcessEnv, binDir: string, sep = ';'): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  let current: string | undefined;
  let keyName = 'PATH';
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === 'path') {
      if (current === undefined) { current = v ?? ''; keyName = k; }
      continue; // drop every casing variant; one key goes back below
    }
    out[k] = v;
  }
  const want = binDir.toLowerCase();
  const entries = (current ?? '').split(sep).filter(e => e.length > 0 && e.toLowerCase() !== want);
  out[keyName] = [binDir, ...entries].join(sep);
  return out;
}

export class ShellSessionLimitError extends Error {
  constructor(readonly agentId: string) {
    super(`Shell session limit reached for agent ${agentId}`);
    this.name = 'ShellSessionLimitError';
  }
}

const SENTINEL_PREFIX = '__MARKUS_DONE_';

/**
 * cmd prints its PROMPT before every line it reads, straight into the output
 * pipe. An EMPTY PROMPT is treated by cmd as "not defined" → it falls back to
 * the default `$P$G` (`D:\a\markus\markus>` — measured 2026-12-30 on
 * windows-latest). The prompt is a single BEL character: one char (cannot be
 * split across read chunks, so stripping it is deterministic) and — unlike the
 * ESC `$E` prompt used until 2026-12-30 — it does not collide with the ANSI
 * colour sequences programs write (stripping ESC turned `\x1b[36m` into the
 * visible text `[36m`).
 */
const CMD_PROMPT_ENV = '\x07';
export const CMD_PROMPT_TOKEN = '\x07';

/** Remove cmd's prompt marker from a chunk of output (BEL only — ANSI ESC stays). */
export function scrubCmdPrompt(text: string): string {
  return text.replaceAll(CMD_PROMPT_TOKEN, '');
}

function makeSentinel(): string {
  return SENTINEL_PREFIX + randomBytes(8).toString('hex');
}

/**
 * Startup markers, one per stream.
 *
 * `echo <marker>` is written to the shell's stdin right after the init line; from
 * then on each pipe carries its marker at the end of its startup noise. The
 * nonce keeps a marker from ever colliding with command output.
 */
const INIT_MARKER_PREFIX = '__MARKUS_INIT_';

function makeInitMarkers(): { stdout: string; stderr: string } {
  const nonce = randomBytes(8).toString('hex');
  return {
    stdout: `${INIT_MARKER_PREFIX}OUT_${nonce}_`,
    stderr: `${INIT_MARKER_PREFIX}ERR_${nonce}_`,
  };
}

/**
 * Startup window ceiling. A shell that emits this much without ever running the
 * init line is broken; the window is then abandoned so the session still works
 * (visible noise beats a session that answers every command with nothing).
 */
const INIT_WINDOW_MAX_CHARS = 64 * 1024;

/**
 * Wraps a long-lived shell process, routing commands through it and detecting
 * completion via sentinel lines.
 */
class ManagedSession {
  readonly id: string;
  readonly agentId: string;
  readonly process: ChildProcess;
  readonly isolatedGroup: boolean;
  readonly createdAt = Date.now();
  lastUsedAt = Date.now();
  alive = true;
  /** Why this session was force-terminated (diagnostics only). */
  terminationReason: string | null = null;

  private pending: PendingCommand | null = null;
  private dataBuffer = '';
  /**
   * Per-stream startup window. Non-null ⇒ that stream is still emitting startup
   * noise and everything up to (and including) its own marker is discarded.
   * Closed by the marker, never by "is a command pending?". See
   * `admitStartupData()`.
   */
  private startupWindow: Record<
    'stdout' | 'stderr',
    { marker: string; buffer: string; seen: number } | null
  > = { stdout: null, stderr: null };
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    id: string,
    agentId: string,
    proc: ChildProcess,
    isolatedGroup = false,
    private readonly dialect: ShellDialect = shellDialectFor(),
  ) {
    this.id = id;
    this.agentId = agentId;
    this.process = proc;
    this.isolatedGroup = isolatedGroup;

    // Windows: the shell writes the OEM code page (CP936 / CP437 …) while Node
    // strings are UTF-8 → decode with a streaming decoder per stream.
    const outDecoder = createOutputDecoder();
    const errDecoder = createOutputDecoder();
    proc.stdout?.on('data', (chunk: Buffer) => this.onData(outDecoder.write(chunk), 'stdout'));
    proc.stderr?.on('data', (chunk: Buffer) => this.onData(errDecoder.write(chunk), 'stderr'));
    proc.stdin?.on('error', () => { /* suppress EPIPE when shell exits before write */ });

    proc.on('exit', () => {
      this.alive = false;
      this.rejectPending('Shell session exited unexpectedly');
    });
    proc.on('error', () => {
      this.alive = false;
      this.rejectPending('Shell session error');
    });

    this.resetIdleTimer();
  }

  /**
   * Open the startup window on both streams and write the init sequence that
   * closes it.
   *
   * WHY THIS EXISTS (2026-12-12, CI run 48771400532)
   * -----------------------------------------------
   * `bash -i` on Linux without a tty writes startup banners to **stderr**
   * ("cannot set terminal process group", "no job control in this shell") and,
   * before `set +o emacs` takes effect, echoes the init line itself. The previous
   * code discarded that noise by assuming it always arrived *before* the first
   * command existed (`onData` returned early when nothing was pending). That is a
   * timing assumption, and it is false: stdout and stderr are two independent
   * pipes, so a banner written before a command's sentinel on one pipe can be
   * DELIVERED to Node after that sentinel resolved on the other pipe — landing in
   * the next command's window and being returned to the agent as its output.
   *
   * So the window is closed by a marker written **on the same pipe**: a pipe is
   * FIFO, therefore everything written before its marker is delivered before it.
   * Noise is dropped structurally; no ordering bet, no pending-command test.
   */
  openStartupWindow(markers: { stdout: string; stderr: string } | null) {
    if (markers) {
      this.startupWindow = {
        stdout: { marker: markers.stdout, buffer: '', seen: 0 },
        stderr: { marker: markers.stderr, buffer: '', seen: 0 },
      };
    }

    // Two interactive-mode behaviours must be neutralised at session start.
    //
    // 1. Job control (`set +m`). `bash -i` turns on monitor mode (`set -m`),
    //    which puts every command — including `cmd &` — in its OWN process
    //    group. The session group then no longer contains the real work, so
    //    `kill(-pgid)` reaps only the shell and the actual command keeps running
    //    (observed: `sleep` grandchildren alive minutes after a timeout fired).
    //    `set +m` keeps every descendant inside the session's group.
    //
    // 2. Input echo (`set +o emacs`). GNU bash 5 — the version on Linux/CI —
    //    ECHOES every command it reads back to **stderr** when interactive with
    //    a non-tty stdin (bash 3.2 on macOS does not). ManagedSession merges
    //    stderr into the sentinel-parsing buffer (see the stderr handler in the
    //    constructor), so the echoed command leaked into the result `stdout` —
    //    e.g. `echo $X` came back as "echo $X\n<value>\n" instead of "<value>".
    //    `set +o emacs` does NOT stop that echo (measured 2026-12-12, bash
    //    5.2.21: the init line itself is echoed before the flag takes effect).
    //    The echo class is removed by NOT using `-i`; this init line below is
    //    kept only as an explicit fallback if interactive mode ever returns.
    // ONE write: init line + both markers, so nothing can be interleaved between
    // the neutralisation and the windows that follow it.
    const payload = shellStartupPayload(this.dialect, markers);
    if (!payload) return;
    try {
      this.process.stdin?.write(encodeShellInput(payload));
    } catch {
      /* best effort: worst case we fall back to the per-process kill */
    }
  }

  /**
   * Drop everything a stream emitted before its own startup marker.
   *
   * Returns the part of `data` that belongs to real command output. A pipe is
   * FIFO, so "before the marker" is a structural fact about that stream, not a
   * guess about scheduling or about what the caller happened to be waiting for.
   */
  private admitStartupData(stream: 'stdout' | 'stderr', data: string): string {
    const win = this.startupWindow[stream];
    if (!win) return data;

    win.seen += data.length;
    const buf = win.buffer + data;
    const at = buf.indexOf(win.marker);
    if (at < 0) {
      // No marker yet ⇒ everything so far is startup noise. Keep only enough of
      // the tail to recognise a marker split across chunk boundaries.
      win.buffer = buf.slice(-(win.marker.length - 1));
      if (win.seen > INIT_WINDOW_MAX_CHARS) this.startupWindow[stream] = null;
      return '';
    }

    // Marker found ⇒ drop through the end of its line.
    const rest = buf.slice(at + win.marker.length);
    const nl = rest.indexOf('\n');
    this.startupWindow[stream] = null;
    return nl < 0 ? '' : rest.slice(nl + 1);
  }

  /** Command write point (was an inline `stdin.write` in execute()). */
  private writeCommand(payload: string) {
    try {
      // Encode with the Windows OEM code page (UTF-8 elsewhere) — see windows-codepage.ts.
      this.process.stdin?.write(encodeShellInput(payload));
    } catch {
      /* EPIPE: shell already exited; the 'exit' handler will resolve */
    }
  }

  private onData(raw: string, stream: 'stdout' | 'stderr') {
    let data = this.admitStartupData(stream, raw);
    if (!data) return;
    // cmd prints its prompt before every line it reads — including right
    // AFTER the sentinel line, where it would break the end-anchored sentinel
    // match (measured 2026-12-30, windows-latest: the "set … / echo %VAR%"
    // session test timed out because the prompt followed the sentinel).
    // PROMPT is `$E` → a single ESC char, which cannot split across chunks.
    if (this.dialect === 'cmd') data = scrubCmdPrompt(data);
    if (!this.pending) return;

    const p = this.pending;
    p.seenChars += data.length;

    // ── Spool to disk so truncation never destroys information ──────────────
    // The in-memory buffer keeps only a tail to protect the process, but the HEAD
    // is usually the interesting part. Once the output is big enough to be
    // truncated, mirror it to a log file so the agent can READ the full output
    // rather than re-running the command.
    if (p.seenChars > SHELL_SPOOL_THRESHOLD_CHARS) {
      if (!p.spoolPath) p.spoolPath = this.startSpool(p.output);
      if (p.spoolPath) {
        try {
          appendFileSync(p.spoolPath, data);
        } catch {
          // Best-effort: a read-only tmpdir must not break the shell.
          p.spoolPath = null;
        }
      }
    }

    p.output += data;
    // Cap buffer to prevent memory issues
    if (p.output.length > SHELL_SESSION_MAX_OUTPUT_BYTES) {
      const keep = SHELL_SESSION_MAX_OUTPUT_BYTES - 1000;
      p.output = p.output.slice(-keep);
    }

    const sentinelRe = sentinelTailPattern(this.dialect, this.pending.sentinel);
    const match = this.pending.output.match(sentinelRe);
    if (match) {
      const exitCode = parseInt(match[1]!, 10);
      const output = this.pending.output
        .slice(0, match.index)
        .replace(/^\r?\n/, '');
      const spoolPath = this.pending.spoolPath;
      const totalChars = this.pending.seenChars;
      clearTimeout(this.pending.timer);
      const p = this.pending;
      this.pending = null;
      this.resetIdleTimer();
      p.resolve({ stdout: withSpoolPointer(output, spoolPath, totalChars), exitCode });
    }
  }

  private rejectPending(reason: string) {
    if (this.pending) {
      clearTimeout(this.pending.timer);
      const p = this.pending;
      this.pending = null;
      p.resolve({ stdout: p.output + `\n[${reason}]`, exitCode: -1 });
    }
  }

  private resetIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.kill(), SHELL_SESSION_IDLE_TIMEOUT_MS);
  }

  /** Create the full-output log for this command. Returns null when unwritable. */
  private startSpool(soFar: string): string | null {
    try {
      const dir = join(tmpdir(), 'markus-tool-output');
      mkdirSync(dir, { recursive: true });
      const file = join(
        dir,
        `${this.agentId}-${this.id}-${Date.now()}-${randomBytes(4).toString('hex')}.log`,
      );
      writeFileSync(file, soFar);
      return file;
    } catch {
      return null;
    }
  }

  /**
   * Execute a command in this session.  Returns when the sentinel is detected
   * or the timeout fires.
   */
  execute(
    command: string,
    timeoutMs: number,
    onOutput?: (chunk: string) => void,
  ): Promise<{ stdout: string; exitCode: number }> {
    if (!this.alive) {
      return Promise.resolve({
        stdout: '[Session is no longer alive]',
        exitCode: -1,
      });
    }

    if (this.pending) {
      return Promise.resolve({
        stdout: '[Session is busy with another command]',
        exitCode: -1,
      });
    }

    this.lastUsedAt = Date.now();
    if (this.idleTimer) clearTimeout(this.idleTimer);

    const sentinel = makeSentinel();

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const partial = this.pending?.output ?? '';
        this.pending = null;
        // A timeout MUST terminate the command, not just give up on waiting.
        // The previous implementation only resolved the promise: the command
        // (and everything it had spawned) kept running, and the shell stayed
        // busy forever, so every later command in this session queued behind
        // the runaway process and "timed out" as well — the session was wedged
        // (owner report 2026-10-01: a 120s limit never actually stopped
        // anything).  Terminating the session is the only deterministic way to
        // stop an arbitrary subtree from a persistent shell; the manager
        // transparently recreates a clean session (same cwd) on next use.
        this.terminate('timed out');
        resolve({
          stdout:
            partial +
            `\n[Command timed out after ${timeoutMs}ms — command and its child processes were killed; the shell session was reset.]`,
          exitCode: -1,
        });
      }, timeoutMs);

      this.pending = { sentinel, output: '', seenChars: 0, spoolPath: null, resolve, timer };

      if (onOutput) {
        const origOnData = this.onData.bind(this);
        const origPendingRef = this.pending;
        let lastLen = 0;
        const outputPoll = setInterval(() => {
          if (this.pending !== origPendingRef) {
            clearInterval(outputPoll);
            return;
          }
          const newContent = this.pending.output.slice(lastLen);
          if (newContent) {
            // Strip sentinel from streamed output
            const cleaned = scrubStreamedSentinel(this.dialect, sentinel, newContent);
            if (cleaned) onOutput(cleaned);
            lastLen = this.pending.output.length;
          }
        }, 200);

        const origResolve = this.pending.resolve;
        this.pending.resolve = (result) => {
          clearInterval(outputPoll);
          origResolve(result);
        };
      }

      const script = frameShellCommand(this.dialect, command, sentinel);
      try {
        this.writeCommand(script);
      } catch {
        /* EPIPE: shell already exited; the 'exit' handler will resolve */
      }
    });
  }

  kill() {
    this.terminate('killed');
  }

  /**
   * Force-terminate this session and everything it spawned.
   *
   * SIGTERM → SIGKILL over the whole process group: anything the agent started
   * through this session (dev servers, watchers, test runners) must die with
   * it, otherwise it is reparented to PID 1 and leaks forever.  Used both by
   * kill() and by the command-timeout path.
   */
  terminate(reason: string) {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.terminationReason = reason;
    this.alive = false;
    this.rejectPending(`Session terminated: ${reason}`);
    killProcessTree(this.process, this.process.pid ?? 0, this.isolatedGroup);
  }

  toInfo(): ShellSession {
    return {
      id: this.id,
      agentId: this.agentId,
      process: this.process,
      cwd: '',
      createdAt: this.createdAt,
      lastUsedAt: this.lastUsedAt,
      alive: this.alive,
      isolatedGroup: this.isolatedGroup,
    };
  }
}

/**
 * Manages persistent shell sessions for agents.
 * Each agent can have up to SHELL_MAX_SESSIONS_PER_AGENT concurrent sessions.
 */
export class ShellSessionManager {
  private sessions = new Map<string, ManagedSession>();
  private agentSessions = new Map<string, Set<string>>();
  /** Last known cwd per session id — survives session recreation (e.g. after a timeout). */
  private sessionCwd = new Map<string, string>();
  /** The shell dialect this manager's sessions speak (cmd on Windows, posix elsewhere). */
  private readonly dialect: ShellDialect = shellDialectFor();

  /**
   * Get or create the default session for an execution context (see
   * `shellSessionIdFor` — the default is per-conversation, NOT per-agent).
   * Throws `ShellSessionLimitError` at the cap; callers fall back to one-shot.
   */
  getOrCreateDefault(agentId: string, cwd?: string, contextId?: string): ManagedSession {
    const defaultId = shellSessionIdFor(agentId, undefined, contextId);
    const existing = this.sessions.get(defaultId);
    if (existing?.alive) return existing;

    if (existing && !existing.alive) {
      this.removeSession(defaultId);
    }

    const agentSet = this.agentSessions.get(agentId) ?? new Set();
    if (agentSet.size >= SHELL_MAX_SESSIONS_PER_AGENT) {
      throw new ShellSessionLimitError(agentId);
    }
    return this.createSession(
      defaultId,
      agentId,
      cwd ?? this.sessionCwd.get(defaultId),
    );
  }

  /**
   * Create a named session for an agent.
   */
  create(agentId: string, sessionName: string, cwd?: string): ManagedSession | null {
    const sessionId = `${agentId}:${sessionName}`;
    if (this.sessions.has(sessionId)) {
      const s = this.sessions.get(sessionId)!;
      if (s.alive) return s;
      this.removeSession(sessionId);
    }

    const agentSet = this.agentSessions.get(agentId) ?? new Set();
    if (agentSet.size >= SHELL_MAX_SESSIONS_PER_AGENT) {
      return null;
    }

    return this.createSession(sessionId, agentId, cwd);
  }

  get(sessionId: string): ManagedSession | undefined {
    const s = this.sessions.get(sessionId);
    if (s && !s.alive) {
      this.removeSession(sessionId);
      return undefined;
    }
    return s;
  }

  /**
   * Execute a command in the given session, or the execution context's default
   * (per-conversation — see `shellSessionIdFor`). An explicit `sessionId` must
   * already exist; the default is lazily created.
   */
  async execute(
    agentId: string,
    command: string,
    options?: {
      sessionId?: string;
      contextId?: string;
      cwd?: string;
      timeoutMs?: number;
      onOutput?: (chunk: string) => void;
      /** Extra environment for this command only (agent tool-gateway credentials). */
      env?: Record<string, string>;
    },
  ): Promise<{ stdout: string; exitCode: number }> {
    const timeoutMs = Math.min(
      options?.timeoutMs ?? SHELL_TIMEOUT_DEFAULT_MS,
      SHELL_TIMEOUT_MAX_MS,
    );

    let session: ManagedSession | undefined;
    let sessionId: string;
    if (options?.sessionId) {
      sessionId = options.sessionId;
      session = this.get(sessionId);
      if (!session) {
        return { stdout: `[Session ${sessionId} not found]`, exitCode: -1 };
      }
    } else {
      sessionId = shellSessionIdFor(agentId, undefined, options?.contextId);
      session = this.getOrCreateDefault(agentId, options?.cwd, options?.contextId);
    }

    // Remember the working directory so a session that has to be recreated
    // (timeout termination, unexpected exit) resumes in the same place.
    const effectiveCwd = options?.cwd ?? this.sessionCwd.get(sessionId);
    if (options?.cwd) this.sessionCwd.set(sessionId, options.cwd);

    // If cwd is specified and differs, cd to it first
    if (options?.cwd) {
      const cdResult = await session.execute(
        cdShellCommand(this.dialect, options.cwd),
        5000,
      );
      if (cdResult.exitCode !== 0) {
        return { stdout: `[Failed to cd to ${options.cwd}]`, exitCode: -1 };
      }
    }

    // Per-command env (e.g. the short-lived agent-tool-gateway token). The
    // persistent shell cannot be re-spawned with a new env block, so export the
    // values at the top of this command. They persist in the session and are
    // refreshed on the next call; no secret ever enters argv or a log line.
    const commandWithEnv = options?.env
      ? renderShellEnvPrefix(options.env, command)
      : command;
    const result = await session.execute(commandWithEnv, timeoutMs, options?.onOutput);

    // A timed-out command terminates its session (see ManagedSession.execute):
    // the shell is gone, so drop it from the registry.  The next call lazily
    // starts a clean session in the remembered cwd — the agent never inherits a
    // wedged shell that would make every subsequent command time out too.
    if (!session.alive) {
      if (effectiveCwd) this.sessionCwd.set(sessionId, effectiveCwd);
      this.removeSession(sessionId);
    }

    return result;
  }

  listForAgent(agentId: string): ShellSession[] {
    const ids = this.agentSessions.get(agentId);
    if (!ids) return [];
    const result: ShellSession[] = [];
    for (const id of ids) {
      const s = this.sessions.get(id);
      if (s?.alive) result.push(s.toInfo());
    }
    return result;
  }

  killSession(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    s.kill();
    this.removeSession(sessionId);
    return true;
  }

  killAllForAgent(agentId: string): void {
    const ids = this.agentSessions.get(agentId);
    if (!ids) return;
    for (const id of [...ids]) {
      this.killSession(id);
    }
  }

  destroyAll(): void {
    for (const [id, s] of this.sessions) {
      s.kill();
    }
    this.sessions.clear();
    this.agentSessions.clear();
  }

  private createSession(sessionId: string, agentId: string, cwd?: string): ManagedSession {
    const isWin = process.platform === 'win32';
    const shell = isWin
      ? (process.env['COMSPEC'] || 'cmd.exe')
      : resolvePosixShell();
    const isBashLike = !isWin && /\b(bash|zsh)\b/.test(shell);
    // NOT `-i`: interactive mode is the root cause of this whole noise class.
    // With a pipe stdin + no tty, `bash -i` prints startup banners
    // ("cannot set terminal process group", "no job control in this shell") AND
    // echoes **every input line** back to stderr (measured 2026-12-12 on bash
    // 5.2.21: `set +o emacs` does NOT stop that echo). Since stderr is merged
    // into the result buffer, both leaked into command output — and because the
    // two pipes deliver independently, the leak also *jumped windows* (CI run
    // 48771400532). State (cd/env) persists identically without `-i`, and job
    // control is off by default, so the `set +m` below stays a no-op fallback.
    const args = isWin ? ['/Q'] : (isBashLike ? ['--norc', '--noprofile'] : []);
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(isWin
        // cmd prints its PROMPT before every command line it reads — see
        // CMD_PROMPT_TOKEN: a single BEL instead of the default `D:\…>`.
        ? { PROMPT: CMD_PROMPT_ENV }
        : { PS1: '', PS2: '', PROMPT_COMMAND: '', TERM: 'dumb', ENV: '' }),
    };
    // Windows: the bundled shim (~/.markus/bin/markus.cmd) must win over a
    // stale `markus` on PATH (e.g. the GUI Markus.exe in Programs\Markus).
    const binDir = join(homedir(), '.markus', 'bin');
    const sessionEnv = isWin && existsSync(join(binDir, 'markus.cmd'))
      ? withBinDirFirstOnPath(baseEnv, binDir)
      : baseEnv;
    const child = spawn(shell, args, {
      cwd: cwd ?? process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: sessionEnv,
      windowsHide: true,
      // Own process group (setsid) → killSession() can reap descendants too.
      detached: !isWin,
    });

    // Two interactive-mode behaviours must be neutralised at session start.
    //
    // 1. Job control (`set +m`). `bash -i` turns on monitor mode (`set -m`),
    //    which puts every command — including `cmd &` — in its OWN process
    //    group. The session group then no longer contains the real work, so
    //    `kill(-pgid)` reaps only the shell and the actual command keeps running
    //    (observed: `sleep` grandchildren alive minutes after a timeout fired).
    //    `set +m` keeps every descendant inside the session's group.
    //
    // 2. Input echo (`set +o emacs`). GNU bash 5 — the version on Linux/CI —
    //    ECHOES every command it reads back to **stderr** when interactive with
    //    a non-tty stdin (bash 3.2 on macOS does not). ManagedSession merges
    //    stderr into the sentinel-parsing buffer (see the stderr handler in the
    //    constructor), so the echoed command leaked into the result `stdout` —
    //    e.g. `echo $X` came back as "echo $X\n<value>\n" instead of "<value>".
    //    `set +o emacs` does NOT stop that echo (measured 2026-12-12, bash
    //    5.2.21: the init line itself is echoed before the flag takes effect).
    //    The echo class is removed by NOT using `-i`; this init line below is
    //    kept only as an explicit fallback if interactive mode ever returns.
    //
    // Both are written before any user command. Their own echo and bash's
    // startup banners are NOT assumed to arrive before the first `pending`
    // command exists — that was a timing bet across two independent pipes and
    // it failed in CI (run 48771400532). Instead the init write also carries a
    // marker per stream, and each pipe's startup window stays closed until its
    // own marker shows up (see ManagedSession.openStartupWindow).
    // cmd's banner ("Microsoft Windows [Version …]") is startup noise too —
    // same marker window as bash's banners.
    const startupMarkers = makeInitMarkers();

    const session = new ManagedSession(
      sessionId,
      agentId,
      child,
      // Trust the spawn contract (`detached: !isWin` ⇒ POSIX setsid ⇒ pgid === pid).
      // Do NOT re-derive this with a `ps` probe: that reports the process's CURRENT
      // state, not the spawn contract. Measured failure (2026-10-01): 0/25 wrong
      // while the wrapper is alive, but 100% wrong once the wrapper has exited
      // (self-daemonizing commands) → the kill path degrades to "kill the wrapper
      // only" and every descendant leaks. See process-group.ts for the full note.
      !isWin,
      this.dialect,
    );
    // Handlers are attached by the constructor, so the init write (and the two
    // startup markers it carries) can never be missed. Both dialects open a
    // window: bash's banners and cmd's "Microsoft Windows [Version …]" banner
    // are the same class of startup-emitted stream noise.
    session.openStartupWindow(startupMarkers);
    this.sessions.set(sessionId, session);

    const agentSet = this.agentSessions.get(agentId) ?? new Set();
    agentSet.add(sessionId);
    this.agentSessions.set(agentId, agentSet);

    return session;
  }

  private removeSession(sessionId: string) {
    const s = this.sessions.get(sessionId);
    if (s) {
      const agentSet = this.agentSessions.get(s.agentId);
      agentSet?.delete(sessionId);
      if (agentSet?.size === 0) this.agentSessions.delete(s.agentId);
    }
    this.sessions.delete(sessionId);
  }
}

/** Singleton instance shared across the process. */
let _defaultManager: ShellSessionManager | undefined;

export function getShellSessionManager(): ShellSessionManager {
  if (!_defaultManager) {
    _defaultManager = new ShellSessionManager();
  }
  return _defaultManager;
}
