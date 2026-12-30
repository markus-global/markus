import { spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { platform } from 'node:os';
import type { AgentToolHandler } from '../agent.js';
import type { ShellAgentMeta } from './shell.js';
import {
  agentToolGatewayEnv,
  AGENT_TOOL_TOKEN_TTL_MS,
  AGENT_TOOL_TOKEN_TTL_MARGIN_MS,
} from './agent-tool-gateway.js';
import { pendingCallbackRegistry } from '../pending-callback.js';
import { createOutputDecoder } from './windows-codepage.js';
import {
  KILL_GRACE_MS,
  isProcessGroupAlive,
  killProcessTree,
  type SignalDelivery,
} from './process-group.js';

interface BackgroundSession {
  id: string;
  pid: number;
  command: string;
  startedAt: number;
  exitCode: number | null;
  stdout: string[];
  stderr: string[];
  process: ChildProcess;
  /** Whether the completion has been consumed via drainCompletedNotifications */
  notified: boolean;
  /**
   * The wrapper leads its own POSIX process group (spawned `detached`), so
   * `kill(-pid)` reaches every descendant instead of only the shell.
   */
  isolatedGroup: boolean;
  /** How the last termination signal was delivered (for diagnostics). */
  killDelivery?: SignalDelivery;
}

/** Wrapper already exited, yet members of its process group are still alive. */
function hasLeakedDescendants(s: BackgroundSession): boolean {
  return s.exitCode !== null && s.isolatedGroup && isProcessGroupAlive(s.pid);
}

const sessions = new Map<string, BackgroundSession>();
let sessionCounter = 0;

/**
 * Results already delivered IN-TURN (injectTurnDelta) or read via `process
 * poll`/`log` on a finished session. A completion whose result the launching
 * turn already consumed must NOT spawn another attention cycle — that turn
 * would burn a full context re-injection re-deriving what the agent already
 * knows (measured: ~53k tokens / 0 tools / HEARTBEAT_OK per redundant callback).
 *
 * Kept separate from `sessions` so `process clear` cannot erase the dedupe
 * evidence while a queued callback item is still waiting. TTL-bounded.
 */
const consumedResults = new Map<string, number>();
const CONSUMED_TTL_MS = 60 * 60 * 1000;
const CONSUMED_MAX = 1000;

/**
 * Mark a background session's final result consumed, by id. SINGLE writer of
 * `consumedResults`. Called by in-turn delivery (injectTurnDelta) and by
 * `process poll`/`log` (via markResultConsumed). Resolving the registry entry
 * means "nothing left to deliver"; if the completion bus already fired, the
 * queued mailbox item is skipped via wasBackgroundResultConsumed — both
 * orderings are covered by the same consumption fact.
 */
export function markBackgroundResultConsumed(sessionId: string): void {
  const session = sessions.get(sessionId);
  if (session && session.exitCode !== null) session.notified = true;
  consumedResults.set(sessionId, Date.now());
  pendingCallbackRegistry.resolve(sessionId);
  if (consumedResults.size > CONSUMED_MAX) {
    const now = Date.now();
    for (const [id, at] of consumedResults) {
      if (now - at > CONSUMED_TTL_MS) consumedResults.delete(id);
    }
    while (consumedResults.size > CONSUMED_MAX) {
      const oldest = consumedResults.keys().next().value;
      if (oldest === undefined) break;
      consumedResults.delete(oldest);
    }
  }
}

function markResultConsumed(session: BackgroundSession): void {
  if (session.exitCode === null) return;
  markBackgroundResultConsumed(session.id);
}

/** True when this session's final result was already returned to a turn. */
export function wasBackgroundResultConsumed(sessionId: string): boolean {
  const at = consumedResults.get(sessionId);
  if (at === undefined) return false;
  if (Date.now() - at > CONSUMED_TTL_MS) {
    consumedResults.delete(sessionId);
    return false;
  }
  return true;
}

export type CompletionCallback = (notification: {
  sessionId: string;
  command: string;
  exitCode: number;
  durationMs: number;
  stderrTail: string;
  stdoutTail: string;
}) => void;

const completionListeners: CompletionCallback[] = [];

/**
 * Register a listener that fires when any background session completes.
 * Used by the agent to inject completion notifications into conversations.
 */
export function onBackgroundCompletion(cb: CompletionCallback): () => void {
  completionListeners.push(cb);
  return () => {
    const idx = completionListeners.indexOf(cb);
    if (idx >= 0) completionListeners.splice(idx, 1);
  };
}

/**
 * Drain all sessions that completed since the last drain but haven't been
 * notified yet. Returns summaries suitable for injecting into agent context.
 */
export function drainCompletedNotifications(): Array<{
  sessionId: string;
  command: string;
  exitCode: number;
  durationMs: number;
  stderrTail: string;
  stdoutTail: string;
}> {
  const results: Array<{
    sessionId: string;
    command: string;
    exitCode: number;
    durationMs: number;
    stderrTail: string;
    stdoutTail: string;
  }> = [];
  for (const s of sessions.values()) {
    if (s.exitCode !== null && !s.notified) {
      s.notified = true;
      results.push({
        sessionId: s.id,
        command: s.command.slice(0, 200),
        exitCode: s.exitCode,
        durationMs: Date.now() - s.startedAt,
        stderrTail: s.stderr.slice(-10).join('\n'),
        stdoutTail: s.stdout.slice(-10).join('\n'),
      });
    }
  }
  return results;
}

function notifyCompletion(session: BackgroundSession): void {
  if (completionListeners.length === 0) return;
  const notification = {
    sessionId: session.id,
    command: session.command.slice(0, 200),
    exitCode: session.exitCode ?? -1,
    durationMs: Date.now() - session.startedAt,
    stderrTail: session.stderr.slice(-10).join('\n'),
    stdoutTail: session.stdout.slice(-10).join('\n'),
  };
  for (const cb of completionListeners) {
    try { cb(notification); } catch { /* listener errors should not crash the manager */ }
  }
}

/**
 * TTL for a background session's gateway credential.
 *
 * The default sliding TTL already outlives any single shell command; a
 * background session can outlive it ad hoc via `timeout_seconds`, so cover the
 * session's own auto-kill window plus a margin (capped at 24h — the token is
 * still revoked on agent stop and slides on every resolve).
 */
function backgroundGatewayTtlMs(timeoutSec: number): number {
  const DAY_MS = 24 * 60 * 60_000;
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) return AGENT_TOOL_TOKEN_TTL_MS;
  return Math.min(DAY_MS, Math.max(AGENT_TOOL_TOKEN_TTL_MS, timeoutSec * 1000 + AGENT_TOOL_TOKEN_TTL_MARGIN_MS));
}

export function createBackgroundExecTool(workspacePath?: string, agentMeta?: ShellAgentMeta): AgentToolHandler {
  return {
    name: 'background_exec',
    description: 'Run a shell command in the background. Returns immediately with a session ID. When the command finishes, its full result is delivered back into THIS conversation: if your turn is still running it is injected before your next step; otherwise a continuation turn brings it to you. Use the "process" tool to poll, view logs, or kill. Ideal for long-running commands like dev servers, test suites, or builds.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run in background' },
        cwd: { type: 'string', description: 'Working directory (optional, defaults to workspace)' },
        timeout_seconds: { type: 'number', description: 'Auto-kill after N seconds (default: 300)' },
      },
      required: ['command'],
    },

    async execute(args: Record<string, unknown>): Promise<string> {
      const command = args['command'] as string;
      const cwd = args['cwd'] as string | undefined;
      const timeoutSec = (args['timeout_seconds'] as number) ?? 300;

      const basePath = workspacePath ?? process.cwd();
      const effectiveCwd = cwd ? resolve(basePath, cwd) : basePath;

      if (workspacePath && !effectiveCwd.startsWith(resolve(workspacePath))) {
        return JSON.stringify({ status: 'denied', error: 'Working directory must be within workspace' });
      }

      const id = `bg_${++sessionCounter}_${Date.now()}`;

      // D1: the background child used to inherit the SERVER's process.env,
      // which never carries MARKUS_AGENT_TOKEN (it is minted per shell call) —
      // so `markus tool ...` inside a background command always died exit 4.
      // Mint the same per-call credential `shell_execute` injects, bound to the
      // same context id (`_shellContextId`, injected at the tool boundary), so
      // the gateway callback re-enters this session's captured context.
      const contextId = typeof args['_shellContextId'] === 'string' ? args['_shellContextId'] as string : undefined;
      const gatewayEnv = agentMeta?.agentId
        ? agentToolGatewayEnv(agentMeta.agentId, contextId, backgroundGatewayTtlMs(timeoutSec))
        : undefined;

      const isWin = platform() === 'win32';
      const child = spawn(
        isWin ? process.env['COMSPEC'] || 'cmd.exe' : 'sh',
        // Same as shell_execute's one-shot: cmd gets the command verbatim
        // inside one quote pair (`/s` strips it) — Node's default argv
        // escaping would turn embedded `"` into `\"`, which cmd cannot read.
        isWin ? ['/d', '/s', '/c', `"${command}"`] : ['-c', command],
        {
          cwd: effectiveCwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          windowsVerbatimArguments: isWin,
          // POSIX: give the wrapper its own process group (setsid) so that a
          // timeout/kill can reach the grandchildren too. Without this the
          // wrapper shares Markus' group and `kill(-pid)` would be unsafe.
          detached: !isWin,
          // Same shape as shell_execute's one-shot fallback: inherit the
          // server env, overlay the gateway credential when one was minted.
          env: { ...process.env, ...(gatewayEnv ?? {}) },
        },
      );

      const session: BackgroundSession = {
        id,
        pid: child.pid ?? 0,
        command,
        startedAt: Date.now(),
        exitCode: null,
        stdout: [],
        stderr: [],
        process: child,
        notified: false,
        // Trust the spawn contract: we passed `detached: !isWin`, so on POSIX
        // this child IS the leader of its own process group. Probing with `ps`
        // here is wrong — once the wrapper exits (self-daemonizing commands
        // such as `foo & exit`), `ps -p <pid>` returns nothing and the probe
        // reports "not isolated". The kill path then degrades to signalling the
        // (already dead) wrapper and every descendant leaks. Measured: 100%
        // leak for `sh -c 'sleep N & exit 0'` when the probe gated the kill.
        isolatedGroup: !isWin,
      };

      const bgOutDecoder = createOutputDecoder();
      const bgErrDecoder = createOutputDecoder();
      child.stdout?.on('data', (chunk: Buffer) => {
        const lines = bgOutDecoder.write(chunk).split('\n');
        session.stdout.push(...lines);
        if (session.stdout.length > 2000) {
          session.stdout = session.stdout.slice(-1500);
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        const lines = bgErrDecoder.write(chunk).split('\n');
        session.stderr.push(...lines);
        if (session.stderr.length > 2000) {
          session.stderr = session.stderr.slice(-1500);
        }
      });

      let autoKillTimer: ReturnType<typeof setTimeout> | null = null;
      let cancelEscalation: (() => void) | null = null;
      const releaseTimers = () => {
        if (autoKillTimer) {
          clearTimeout(autoKillTimer);
          autoKillTimer = null;
        }
        cancelEscalation?.();
        cancelEscalation = null;
      };

      child.on('close', (code) => {
        releaseTimers();
        session.exitCode = code ?? -1;
        notifyCompletion(session);
      });
      child.on('exit', (code) => {
        if (session.exitCode === null) {
          session.exitCode = code ?? -1;
          notifyCompletion(session);
        }
      });

      // Auto-kill timeout. Kills the WHOLE process tree: signalling only the
      // wrapper used to leave grandchildren (`vitest` fork workers, `tsx`
      // watchers, …) alive and reparented to PID 1, where nothing could ever
      // reach them again.
      if (timeoutSec > 0) {
        autoKillTimer = setTimeout(() => {
          if (session.exitCode !== null) return;
          const handle = killProcessTree(child, session.pid, session.isolatedGroup, () => {
            // SIGTERM was ignored, SIGKILL has now been sent.
            if (session.exitCode === null) {
              session.exitCode = -1;
              notifyCompletion(session);
            }
          });
          session.killDelivery = handle.delivered;
          cancelEscalation = handle.cancelEscalation;
          if (session.exitCode === null) {
            session.exitCode = -1;
            notifyCompletion(session);
          }
        }, timeoutSec * 1000);
      }

      sessions.set(id, session);

      return JSON.stringify({
        status: 'running',
        sessionId: id,
        pid: child.pid,
        command,
        killsProcessTree: session.isolatedGroup,
      });
    },
  };
}

export function createProcessTool(): AgentToolHandler {
  return {
    name: 'process',
    description: 'Manage background exec sessions. Actions: list (show all sessions), poll (check status + new output), log (view output), kill (terminate), clear (remove finished sessions). Reading a FINISHED session\'s result via poll/log consumes it: the separate completion notification turn is suppressed (you already have the answer).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'poll', 'log', 'kill', 'clear'],
          description: 'Action to perform',
        },
        sessionId: { type: 'string', description: 'Session ID (required for poll/log/kill)' },
        tail: { type: 'number', description: 'Number of lines from end (for log action, default: 50)' },
      },
      required: ['action'],
    },

    async execute(args: Record<string, unknown>): Promise<string> {
      const action = args['action'] as string;
      const sessionId = args['sessionId'] as string | undefined;
      const tail = (args['tail'] as number) ?? 50;

      switch (action) {
        case 'list': {
          const list = [...sessions.values()].map(s => ({
            id: s.id,
            pid: s.pid,
            command: s.command.slice(0, 100),
            running: s.exitCode === null,
            exitCode: s.exitCode,
            uptime: s.exitCode === null ? Date.now() - s.startedAt : undefined,
            outputLines: s.stdout.length + s.stderr.length,
            // Wrapper gone but descendants still burning CPU → use
            // `process kill` on this session to reap them.
            orphanedDescendants: hasLeakedDescendants(s) || undefined,
          }));
          return JSON.stringify({ status: 'success', sessions: list });
        }

        case 'poll': {
          if (!sessionId) return JSON.stringify({ status: 'error', error: 'sessionId required' });
          const s = sessions.get(sessionId);
          if (!s) return JSON.stringify({ status: 'error', error: `Session not found: ${sessionId}` });

          const recentStdout = s.stdout.slice(-tail).join('\n');
          const recentStderr = s.stderr.slice(-tail).join('\n');
          if (s.exitCode !== null) markResultConsumed(s);

          return JSON.stringify({
            status: 'success',
            running: s.exitCode === null,
            exitCode: s.exitCode,
            uptimeMs: Date.now() - s.startedAt,
            orphanedDescendants: hasLeakedDescendants(s) || undefined,
            stdout: recentStdout,
            stderr: recentStderr || undefined,
          });
        }

        case 'log': {
          if (!sessionId) return JSON.stringify({ status: 'error', error: 'sessionId required' });
          const s = sessions.get(sessionId);
          if (!s) return JSON.stringify({ status: 'error', error: `Session not found: ${sessionId}` });
          if (s.exitCode !== null) markResultConsumed(s);

          return JSON.stringify({
            status: 'success',
            totalLines: s.stdout.length + s.stderr.length,
            stdout: s.stdout.slice(-tail).join('\n'),
            stderr: s.stderr.slice(-tail).join('\n') || undefined,
          });
        }

        case 'kill': {
          if (!sessionId) return JSON.stringify({ status: 'error', error: 'sessionId required' });
          const s = sessions.get(sessionId);
          if (!s) return JSON.stringify({ status: 'error', error: `Session not found: ${sessionId}` });
          if (s.exitCode !== null) {
            if (!hasLeakedDescendants(s)) {
              return JSON.stringify({ status: 'success', message: 'Process already exited', exitCode: s.exitCode });
            }
            // The wrapper is gone but its descendants survived; the signal is
            // still delivered to the (possibly leaderless) group.
            const reap = killProcessTree(s.process, s.pid, s.isolatedGroup);
            s.killDelivery = reap.delivered;
            return JSON.stringify({
              status: 'success',
              message: `Process already exited (exitCode ${s.exitCode}), but its descendants were still alive — SIGTERM sent to the process group of PID ${s.pid}; SIGKILL follows in ${KILL_GRACE_MS}ms if anything survives`,
              reaped: true,
            });
          }
          const kill = killProcessTree(s.process, s.pid, s.isolatedGroup, () => {
            if (s.exitCode === null) {
              s.exitCode = -1;
              notifyCompletion(s);
            }
          });
          s.killDelivery = kill.delivered;
          return JSON.stringify({
            status: 'success',
            message: `SIGTERM sent to ${kill.delivered === 'group' ? `the process group of PID ${s.pid} (wrapper + all descendants)` : `PID ${s.pid}`}; SIGKILL follows in ${KILL_GRACE_MS}ms if anything survives`,
          });
        }

        case 'clear': {
          const removed: string[] = [];
          const keptOrphaned: string[] = [];
          for (const [id, s] of sessions) {
            if (s.exitCode === null) continue;
            if (hasLeakedDescendants(s)) {
              // Dropping the entry would throw away the only handle able to
              // kill those descendants — keep it and tell the caller why.
              keptOrphaned.push(id);
              continue;
            }
            sessions.delete(id);
            removed.push(id);
          }
          return JSON.stringify({
            status: 'success',
            cleared: removed.length,
            sessionIds: removed,
            ...(keptOrphaned.length > 0
              ? {
                  keptOrphaned,
                  hint: 'These sessions finished but their descendants are still running. Call process kill on them to reap the process group.',
                }
              : {}),
          });
        }

        default:
          return JSON.stringify({ status: 'error', error: `Unknown action: ${action}` });
      }
    },
  };
}
