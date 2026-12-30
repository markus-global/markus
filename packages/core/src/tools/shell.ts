import { spawn } from 'node:child_process';
import { resolve, normalize, sep } from 'node:path';
import { platform } from 'node:os';
import { SHELL_TIMEOUT_DEFAULT_MS, SHELL_TIMEOUT_MAX_MS, sanitizeForLLM, isToolDisabledInMAS, getMASToolBlockedMessage, type PathAccessPolicy } from '@markus/shared';
import type { AgentToolHandler, ToolOutputCallback } from '../agent.js';
import { defaultSecurityGuard, type SecurityGuard } from '../security.js';
import { getShellSessionManager, shellSessionIdFor, ShellSessionLimitError, cmdUtf8Command } from './shell-session.js';
import { signalTree } from './process-group.js';
import { agentToolGatewayEnv } from './agent-tool-gateway.js';
import { assertShellWriteAllowed } from '../write-guard.js';

export interface ShellAgentMeta {
  agentId: string;
  agentName: string;
  teamName?: string;
  orgId?: string;
  currentTaskId?: string;
  currentTaskTitle?: string;
}

function injectGitCommitMeta(command: string, meta?: ShellAgentMeta): string {
  if (!meta) return command;
  const gitCommitRe = /git\s+commit\s/;
  if (!gitCommitRe.test(command)) return command;

  const trailerLines = [
    `Agent-Id: ${meta.agentId}`,
    `Agent-Name: ${meta.agentName}`,
  ];
  if (meta.teamName) trailerLines.push(`Team: ${meta.teamName}`);
  if (meta.orgId) trailerLines.push(`Org-Id: ${meta.orgId}`);
  if (meta.currentTaskId) trailerLines.push(`Task-Id: ${meta.currentTaskId}`);
  if (meta.currentTaskTitle) trailerLines.push(`Task-Title: ${meta.currentTaskTitle}`);

  const authorFlag = ` --author="${meta.agentName} <${meta.agentId}@markus.agent>"`;
  const trailerFlags = trailerLines.map(t => ` --trailer "${t}"`).join('');
  return command + authorFlag + trailerFlags;
}

const GIT_ALWAYS_DENY: Array<{ pattern: RegExp; label: string }> = [
];

const GIT_NEEDS_APPROVAL: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\bgit\s+push\s+--force/, label: 'force push (--force)' },
  { pattern: /\bgit\s+push\s+-f\b/, label: 'force push (-f)' },
  { pattern: /\bgit\s+push\s+.*\b(main|master)\b/, label: 'push to protected branch' },
  { pattern: /\bgit\s+merge\s+(?!--abort)/, label: 'merge branches' },
  { pattern: /\bgit\s+rebase\b/, label: 'rebase' },
  { pattern: /\bgit\s+checkout\s+(?!-b\b)(?!--\s)(\S+)/, label: 'switch to existing branch' },
  { pattern: /\bgit\s+switch\s+(?!-c\b)(?!--create\b)(\S+)/, label: 'switch to existing branch' },
];

export type CommandApprovalCallback = (command: string, reason: string) => Promise<{ approved: boolean; comment?: string }>;

/**
 * Check whether `dir` is equal to or a subdirectory of `workspace`.
 * Both paths are normalised so trailing-slash differences are harmless.
 */
function isWithinAgentWorkspace(dir: string | undefined, workspace: string | undefined): boolean {
  if (!dir || !workspace) return false;
  const nd = normalize(resolve(dir)) + sep;
  const nw = normalize(resolve(workspace)) + sep;
  return nd === nw || nd.startsWith(nw);
}

function validateGitBranchSafety(command: string): { allowed: boolean; needsApproval?: boolean; reason?: string } {
  for (const { pattern, label } of GIT_ALWAYS_DENY) {
    if (pattern.test(command)) {
      return {
        allowed: false,
        reason: `Git operation always denied: ${label}. Command: "${command.trim().slice(0, 80)}"`,
      };
    }
  }
  for (const { pattern, label } of GIT_NEEDS_APPROVAL) {
    if (pattern.test(command)) {
      return {
        allowed: true,
        needsApproval: true,
        reason: `Git operation requires approval: ${label}. Command: "${command.trim().slice(0, 80)}"`,
      };
    }
  }
  return { allowed: true };
}

export function createShellTool(security?: SecurityGuard, workspacePath?: string, agentMeta?: ShellAgentMeta, policy?: PathAccessPolicy, onCommandApproval?: CommandApprovalCallback): AgentToolHandler {
  const guard = security ?? defaultSecurityGuard;

  /** Shell commands can run from any directory — read access is unrestricted */
  function isCwdAllowed(_resolved: string): boolean {
    return true;
  }

  return {
    name: 'shell_execute',
    description: workspacePath
      ? `Execute a shell command within workspace ${workspacePath}. Commands run in this directory by default.`
      : 'Execute a shell command and return its output. Use this for running CLI tools, scripts, git operations, etc.',
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'The shell command to execute',
        },
        cwd: {
          type: 'string',
          description: 'Working directory for the command (optional)',
        },
        timeout_ms: {
          type: 'number',
          description: `Timeout in milliseconds (default: ${SHELL_TIMEOUT_DEFAULT_MS}, max: ${SHELL_TIMEOUT_MAX_MS})`,
        },
        session_id: {
          type: 'string',
          description: 'Reuse a persistent shell session by name. State (cwd, env vars, shell variables) persists across calls with the same session_id. Omit to use this conversation\'s default session (isolated per conversation, so concurrent sessions do not queue behind each other).',
        },
        max_output_chars: {
          type: 'number',
          description: 'Cap on how many characters of output you want back (e.g. 2000–4000). When output is longer, the FULL output is saved to a file and only this preview is shown (nothing is lost; use file_read if needed). This preview is replayed on every later step, so keep it small. Omit for the default. Values above the 8000 ceiling are clamped; under context pressure the preview is capped lower.',
        },
      },
      required: ['command'],
    },

    async execute(args: Record<string, unknown>, onOutput?: ToolOutputCallback): Promise<string> {
      if (isToolDisabledInMAS('shell_execute')) {
        return getMASToolBlockedMessage('shell_execute');
      }

      const command = args['command'] as string;
      const requestedCwd = args['cwd'] as string | undefined;
      const timeoutMs = Math.min(
        (args['timeout_ms'] as number) ?? SHELL_TIMEOUT_DEFAULT_MS,
        SHELL_TIMEOUT_MAX_MS,
      );

      let effectiveCwd = workspacePath;
      if (requestedCwd) {
        const base = workspacePath ?? process.cwd();
        const resolved = resolve(base, requestedCwd);
        if (!isCwdAllowed(resolved)) {
          return JSON.stringify({ status: 'denied', error: `Working directory must be within an accessible workspace zone` });
        }
        effectiveCwd = resolved;
      }

      const check = guard.validateShellCommand(command);
      if (!check.allowed) {
        return JSON.stringify({ status: 'denied', error: check.reason });
      }
      if (check.needsApproval) {
        if (onCommandApproval) {
          const result = await onCommandApproval(command, 'Command matches security approval policy');
          if (!result.approved) {
            const reason = result.comment ? `: ${result.comment}` : '';
            return JSON.stringify({ status: 'denied', error: `Command denied by human reviewer${reason}` });
          }
        } else {
          return JSON.stringify({
            status: 'needs_approval',
            message: 'This command requires human approval before execution, but no approval handler is available',
            command,
          });
        }
      }

      // ── 写门禁（审计 P0-2 / 机制点 G1）─────────────────────────────────
      // 静态解析 `>` `>>` `tee` `sed -i` `dd of=` 等写目标，命中 denyWritePaths
      // （其他 agent 工作区）或敏感文件即拒绝——堵住「用 shell 绕过 file 工具写门禁」
      // 的路径。只在目标确实被 deny 时拒绝，不影响正常写入。
      const writeCheck = assertShellWriteAllowed(command, {
        cwd: effectiveCwd,
        workspacePath,
        policy,
      });
      if (!writeCheck.allowed) {
        return JSON.stringify({ status: 'denied', error: writeCheck.reason });
      }

      const gitCheck = validateGitBranchSafety(command);
      if (!gitCheck.allowed) {
        return JSON.stringify({ status: 'denied', error: gitCheck.reason });
      }
      const inOwnWorkspace = isWithinAgentWorkspace(effectiveCwd, workspacePath);
      if (gitCheck.needsApproval && !inOwnWorkspace) {
        if (onCommandApproval) {
          const result = await onCommandApproval(command, gitCheck.reason!);
          if (!result.approved) {
            const reason = result.comment ? `: ${result.comment}` : '';
            return JSON.stringify({ status: 'denied', error: `Git operation denied by human${reason}` });
          }
        } else {
          return JSON.stringify({
            status: 'denied',
            error: `${gitCheck.reason} No approval handler available — cannot proceed.`,
          });
        }
      }

      const finalCommand = injectGitCommitMeta(command, agentMeta);
      const sessionId = args['session_id'] as string | undefined;
      // Execution-context identity injected at the Agent tool boundary (same
      // pattern as _browserSessionId / _terminalSessionId). The default shell
      // is keyed by it so concurrent conversations run separate shell processes.
      const contextId = typeof args['_shellContextId'] === 'string' ? args['_shellContextId'] as string : undefined;
      // Short-lived agent/session credential for the `markus tool` CLI gateway.
      // Only minted when the server has configured its gateway endpoint; absent in
      // unit tests / embedding contexts that do not expose the gateway. The token
      // is bound to the same context id used for the shell session.
      const gatewayEnv = agentMeta?.agentId
        ? agentToolGatewayEnv(agentMeta.agentId, contextId ?? undefined)
        : undefined;

      // ── Persistent session path ──────────────────────────────────────
      // When an agentId is available, route through the session manager.
      // This keeps shell state (cwd, env) across calls.
      if (agentMeta?.agentId) {
        try {
          const mgr = getShellSessionManager();
          // Named sessions are get-or-created here (execute only consumes
          // existing ids). Cap exhaustion throws → one-shot fallback below.
          if (sessionId && !mgr.create(agentMeta.agentId, sessionId, effectiveCwd ?? undefined)) {
            throw new ShellSessionLimitError(agentMeta.agentId);
          }
          const result = await mgr.execute(agentMeta.agentId, finalCommand, {
            sessionId: sessionId ? shellSessionIdFor(agentMeta.agentId, sessionId) : undefined,
            contextId,
            cwd: effectiveCwd ?? undefined,
            timeoutMs,
            onOutput: onOutput ? (chunk) => onOutput(sanitizeForLLM(chunk)) : undefined,
            env: gatewayEnv,
          });

          const stdout = sanitizeForLLM(result.stdout);
          if (result.exitCode !== 0) {
            return JSON.stringify({
              status: 'error',
              error: `Process exited with code ${result.exitCode}`,
              exitCode: result.exitCode,
              stdout: stdout.slice(0, 4000),
            });
          }
          return JSON.stringify({
            status: 'success',
            stdout: stdout.trim() || undefined,
          });
        } catch {
          // Fall through to one-shot spawn if session manager fails
        }
      }

      // ── One-shot spawn fallback ──────────────────────────────────────
      return new Promise<string>((resolve) => {
        let settled = false;
        const settle = (result: string) => {
          if (settled) return;
          settled = true;
          resolve(result);
        };

        const isWin = platform() === 'win32';
        // cmd.exe otherwise decodes/encodes with the OEM code page (CP936 on a
        // Chinese Windows) while our pipes are UTF-8 → non-ASCII commands and
        // output would be mojibake. Same switch the persistent session gets.
        const oneShotCommand = isWin ? cmdUtf8Command(finalCommand) : finalCommand;
        const child = spawn(
          isWin ? process.env['COMSPEC'] || 'cmd.exe' : 'sh',
          // Windows: pass the line VERBATIM and let cmd's own `/s /c` strip
          // the outer quotes. Node's default (MSVCRT) argv escaping turns an
          // embedded `"` into `\"` — which cmd does not understand (`echo
          // "hello world"` prints `\"hello world\"`).
          isWin ? ['/d', '/s', '/c', `"${oneShotCommand}"`] : ['-c', finalCommand],
          {
            cwd: effectiveCwd ?? undefined,
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: !isWin,
            env: { ...process.env, ...(gatewayEnv ?? {}) },
            windowsHide: true,
            windowsVerbatimArguments: isWin,
          },
        );
        if (!isWin) child.unref();

        let stdout = '';
        let stderr = '';
        let killed = false;
        const maxBuffer = 10 * 1024 * 1024;

        const timeout = setTimeout(() => {
          killed = true;
          try {
            if (isWin) {
              // Windows: child.kill() only ends the cmd.exe wrapper and leaves
              // what it spawned running (no SIGTERM, no process groups) —
              // taskkill /T /F walks the tree instead. Same leak class as the
              // POSIX wrapper-only kill that detached:true fixed.
              signalTree(child, child.pid ?? 0, 'SIGKILL', false);
            } else { process.kill(-child.pid!, 'SIGTERM'); }
          } catch { /* already dead */ }
          setTimeout(() => {
            try {
              if (isWin) { child.kill('SIGKILL'); } else { process.kill(-child.pid!, 'SIGKILL'); }
            } catch { /* already dead */ }
            // Force-destroy stdio streams so the `close` event fires even when
            // grandchild processes still hold inherited pipe file descriptors.
            child.stdout?.destroy();
            child.stderr?.destroy();
            // Guarantee the promise settles even if `close` never fires.
            settle(JSON.stringify({
              status: 'error',
              error: `Command timed out after ${timeoutMs}ms`,
              exitCode: null,
              stdout: sanitizeForLLM(stdout).slice(0, 4000),
              stderr: sanitizeForLLM(stderr).slice(0, 4000),
            }));
          }, 2000);
        }, timeoutMs);

        // Throttle streaming output to avoid flooding the SSE connection
        let outputBuffer = '';
        let flushTimer: ReturnType<typeof setTimeout> | null = null;
        const FLUSH_INTERVAL = 200;

        const flushOutput = () => {
          if (outputBuffer && onOutput) {
            onOutput(outputBuffer);
            outputBuffer = '';
          }
          flushTimer = null;
        };

        const bufferOutput = (chunk: string) => {
          if (!onOutput) return;
          outputBuffer += chunk;
          if (!flushTimer) {
            flushTimer = setTimeout(flushOutput, FLUSH_INTERVAL);
          }
        };

        child.stdout.on('data', (data: Buffer) => {
          const chunk = data.toString();
          if (stdout.length < maxBuffer) stdout += chunk;
          bufferOutput(chunk);
        });

        child.stderr.on('data', (data: Buffer) => {
          const chunk = data.toString();
          if (stderr.length < maxBuffer) stderr += chunk;
          bufferOutput(chunk);
        });

        child.on('close', (code) => {
          clearTimeout(timeout);
          if (flushTimer) { clearTimeout(flushTimer); flushOutput(); }

          const cleanOut = sanitizeForLLM(stdout);
          const cleanErr = sanitizeForLLM(stderr);

          if (killed) {
            settle(JSON.stringify({
              status: 'error',
              error: `Command timed out after ${timeoutMs}ms`,
              exitCode: code,
              stdout: cleanOut.slice(0, 4000),
              stderr: cleanErr.slice(0, 4000),
            }));
          } else if (code !== 0) {
            settle(JSON.stringify({
              status: 'error',
              error: cleanErr.trim() || `Process exited with code ${code}`,
              exitCode: code,
              stdout: cleanOut.slice(0, 4000),
              stderr: cleanErr.slice(0, 4000),
            }));
          } else {
            settle(JSON.stringify({
              status: 'success',
              stdout: cleanOut.trim() || undefined,
              stderr: cleanErr.trim() || undefined,
            }));
          }
        });

        child.on('error', (err) => {
          clearTimeout(timeout);
          if (flushTimer) { clearTimeout(flushTimer); flushOutput(); }
          settle(JSON.stringify({
            status: 'error',
            error: err.message,
            stdout: sanitizeForLLM(stdout).slice(0, 4000),
            stderr: sanitizeForLLM(stderr).slice(0, 4000),
          }));
        });
      });
    },
  };
}

// Default export for backward compatibility
export const ShellTool = createShellTool();
