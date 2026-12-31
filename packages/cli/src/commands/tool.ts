/**
 * `markus tool ...` — the agent-facing tool gateway CLI.
 *
 * This namespace is NOT the human operator CLI. It talks to the local
 * APIServer gateway with an agent capability token. `shell_execute` injects
 * MARKUS_AGENT_ENDPOINT / MARKUS_AGENT_TOKEN for Markus agents, but the CLI is
 * a normal client: any process (including another agent runtime) can call it
 * with the same endpoint + bearer token in its environment. Human API
 * credentials are not used here.
 */
import type { Command } from 'commander';
import { readFileSync } from 'node:fs';

interface GatewayEnv {
  endpoint: string;
  token: string;
}

let rootProgram: Command | undefined;

/** Default deadline for read/control requests (list / describe / skill ...). */
const DEFAULT_READ_TIMEOUT_MS = 60_000;

/** `MARKUS_AGENT_TIMEOUT_MS` (0 disables). Undefined when unset or unparsable. */
function envTimeoutMs(): number | undefined {
  const raw = process.env['MARKUS_AGENT_TIMEOUT_MS']?.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function readTimeoutMs(): number {
  const fromEnv = envTimeoutMs();
  return fromEnv === undefined ? DEFAULT_READ_TIMEOUT_MS : fromEnv;
}

// The root `--server` option carries a commander default (`MARKUS_API_URL ||
// localhost`), so `optsWithGlobals().server` is ALWAYS set. Only treat it as
// authoritative when the user actually passed the flag; otherwise the
// MARKUS_API_URL branch below would be unreachable dead code.
function explicitServerFlag(): string | undefined {
  if (!rootProgram) return undefined;
  if (rootProgram.getOptionValueSource('server') !== 'cli') return undefined;
  const value = rootProgram.optsWithGlobals()['server'];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function resolveEndpoint(): string {
  const fromEnv = process.env['MARKUS_AGENT_ENDPOINT']?.trim();
  const fromCli = explicitServerFlag();
  const fromApiUrl = process.env['MARKUS_API_URL']?.trim();
  return (fromEnv || fromCli || fromApiUrl || 'http://localhost:8056').replace(/\/+$/, '');
}

class GatewayHttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'GatewayHttpError';
  }
}

class GatewayTimeoutError extends Error {
  constructor(public readonly timeoutMs: number) {
    super(
      `gateway request timed out after ${timeoutMs}ms — the request is aborted on this client only; ` +
      'the server is NOT cancelled and may still be executing the tool (orphan execution), ' +
      'whose result is lost to this caller',
    );
    this.name = 'GatewayTimeoutError';
  }
}

function gatewayEnv(): GatewayEnv | undefined {
  let token = process.env['MARKUS_AGENT_TOKEN']?.trim();
  if (!token) {
    const tokenFile = process.env['MARKUS_AGENT_TOKEN_FILE']?.trim();
    if (tokenFile) {
      try { token = readFileSync(tokenFile, 'utf8').trim(); } catch { /* treated as missing */ }
    }
  }
  if (!token) return undefined;
  return { endpoint: resolveEndpoint(), token };
}

function exitCodeForStatus(status: number): number {
  if (status === 400) return 2;
  if (status === 404) return 3;
  if (status === 401 || status === 403) return 4;
  return 1;
}

function fail(message: string, code = 1): void {
  console.error(`markus tool: ${message}`);
  process.exitCode = code;
}

async function request(
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
  timeoutMs = 0,
): Promise<unknown> {
  const env = gatewayEnv();
  if (!env) {
    fail('no agent token. Set MARKUS_AGENT_TOKEN (or MARKUS_AGENT_TOKEN_FILE) to a valid gateway token; the endpoint comes from MARKUS_AGENT_ENDPOINT / MARKUS_API_URL / --server (default http://localhost:8056).', 4);
    throw new Error('gateway env missing');
  }
  const controller = new AbortController();
  const timer = timeoutMs > 0
    ? setTimeout(() => controller.abort(new GatewayTimeoutError(timeoutMs)), timeoutMs)
    : undefined;
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${env.endpoint}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${env.token}`,
      },
      signal: controller.signal,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    text = await res.text();
  } catch (err) {
    if (controller.signal.aborted && controller.signal.reason instanceof GatewayTimeoutError) {
      // Client-side abort only: the handler awaiting `invokeGatewayTool` keeps
      // running on the server (orphan execution). Report it, do not retry.
      throw controller.signal.reason;
    }
    fail(`cannot reach the agent tool gateway: ${String(err)}`, 1);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
  let payload: unknown;
  try { payload = text ? JSON.parse(text) : {}; } catch { payload = { error: text }; }
  if (!res.ok) {
    const msg = (payload as { error?: string })?.error ?? `gateway HTTP ${res.status}`;
    throw new GatewayHttpError(res.status, String(msg));
  }
  return payload;
}

function printResult(value: unknown, pretty: boolean): void {
  process.stdout.write(JSON.stringify(value, null, pretty ? 2 : undefined) + '\n');
}

function handleError(err: unknown): void {
  if (err instanceof GatewayHttpError) {
    fail(err.message, exitCodeForStatus(err.status));
    return;
  }
  if (err instanceof GatewayTimeoutError) {
    fail(err.message, 1);
    return;
  }
  if (err instanceof Error && err.message === 'gateway env missing') return;
  fail(String(err instanceof Error ? err.message : err), 1);
}

function parseTimeoutFlag(raw: string): number {
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error('--timeout must be a positive integer (milliseconds)');
  }
  return parsed;
}

/** How long `--args-file -` waits for stdin before failing with a hint. */
export const STDIN_WAIT_TIMEOUT_MS = 10_000;

/**
 * Read JSON text from stdin for `--args-file -`.
 *
 * A non-TTY stdin (pipe) fails with a hint after 10 s instead of blocking
 * forever: inside a persistent agent shell the inherited stdin is an open pipe
 * that never closes, so a bare `markus tool call x --args-file -` hung until
 * the shell timed out (Windows probe 2026-12-30: 15 s — zero output, zero
 * error). A terminal keeps the old interactive behaviour — type the JSON, end
 * with Ctrl-D (no timer; a human is typing).
 */
export function readStdinText(
  opts: { input?: NodeJS.ReadableStream & { isTTY?: boolean }; timeoutMs?: number } = {},
): Promise<string> {
  const input = (opts.input ?? process.stdin) as NodeJS.ReadableStream & { isTTY?: boolean };
  const timeoutMs = opts.timeoutMs ?? STDIN_WAIT_TIMEOUT_MS;
  const hint =
    'no JSON on stdin for --args-file - — pipe it (`echo {...}| markus tool call <name> --args-file -`) '
    + 'or write a JSON file (file_write) and pass `--args-file <path>`';
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };
    if (!input.isTTY) {
      timer = setTimeout(() => {
        finish(() => {
          (input as unknown as { destroy?: () => void }).destroy?.();
          reject(new Error(`timed out after ${timeoutMs}ms waiting for stdin — ${hint}`));
        });
      }, timeoutMs);
    }
    input.on('data', (c: Buffer | string) => chunks.push(typeof c === 'string' ? Buffer.from(c) : c));
    input.on('end', () => {
      finish(() => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw.trim()) reject(new Error(`stdin was empty — ${hint}`));
        else resolve(raw);
      });
    });
    input.on('error', (err: Error) => finish(() => reject(err)));
  });
}

function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(raw); } catch (err) {
    throw new Error(`${label} is not valid JSON: ${String(err)}`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

export function registerToolCommands(program: Command): void {
  rootProgram = program;
  const tool = program
    .command('tool')
    .description('Agent-facing tool gateway (requires MARKUS_AGENT_TOKEN; works from any authenticated process)')
    .addHelpText('after', '\nEnvironment:\n  MARKUS_AGENT_ENDPOINT   gateway base URL (default: --server / MARKUS_API_URL / http://localhost:8056)\n  MARKUS_AGENT_TOKEN      per-agent bearer token\n  MARKUS_AGENT_TOKEN_FILE file containing the token (alternative to the env var)\n  MARKUS_AGENT_TIMEOUT_MS deadline for read/control requests, ms (default 60000, 0 disables)\n\nTimeout (and orphan execution):\n  list / describe / skill ... abort after 60s (MARKUS_AGENT_TIMEOUT_MS overrides).\n  `tool call` has NO default timeout: approval-gated tools block until a human decides, so a\n  client-side deadline would abort a legitimate approval wait. Opt in with `--timeout <ms>`.\n  A timeout aborts THIS CLIENT only: the server keeps running the tool (orphan execution) and\n  its result is lost. Do not assume the tool did not run; observe the effect instead.\n\nThe same CLI can be called by another agent runtime or script that has a valid token and endpoint.\n');

  tool
    .command('list')
    .description('List tools available to this agent through the gateway')
    .option('--query <text>', 'Filter by name or description')
    .option('--names-only', 'Only print tool names')
    .action(async (opts: { query?: string; namesOnly?: boolean }) => {
      try {
        const q = new URLSearchParams();
        if (opts.query) q.set('query', opts.query);
        if (opts.namesOnly) q.set('namesOnly', '1');
        const suffix = q.toString() ? `?${q.toString()}` : '';
        printResult(await request('GET', `/api/agent-tools/list${suffix}`, undefined, readTimeoutMs()), false);
      } catch (err) { handleError(err); }
    });

  tool
    .command('describe <name>')
    .description('Show the full JSON schema/description of one gateway tool')
    .action(async (name: string) => {
      try {
        printResult(await request('GET', `/api/agent-tools/describe?name=${encodeURIComponent(name)}`, undefined, readTimeoutMs()), false);
      } catch (err) { handleError(err); }
    });

  tool
    .command('call <name>')
    .description('Invoke a gateway tool with a JSON object of arguments')
    .option('--args <json>', 'JSON object (for small human/debug calls)')
    .option('--args-file <path>', 'Read the JSON object from a file, or - for stdin')
    .option('--pretty', 'Pretty-print the JSON result')
    .option('--timeout <ms>', 'Abort after this many ms (default: none — approval-gated tools block on a human; an aborted call is NOT cancelled server-side)')
    .action(async (name: string, opts: { args?: string; argsFile?: string; pretty?: boolean; timeout?: string }) => {
      try {
        if (opts.args !== undefined && opts.argsFile !== undefined) {
          throw new Error('use either --args or --args-file, not both');
        }
        const timeoutMs = opts.timeout === undefined ? 0 : parseTimeoutFlag(opts.timeout);
        let args: Record<string, unknown> = {};
        if (opts.argsFile !== undefined) {
          const raw = opts.argsFile === '-' ? await readStdinText() : readFileSync(opts.argsFile, 'utf8');
          args = parseJsonObject(raw, '--args-file');
        } else if (opts.args !== undefined) {
          args = parseJsonObject(opts.args, '--args');
        }
        const payload = await request('POST', '/api/agent-tools/call', { name, args }, timeoutMs) as {
          ok?: boolean; result?: unknown; error?: string;
        };
        if (payload.result !== undefined) printResult(payload.result, !!opts.pretty);
        else printResult(payload, !!opts.pretty);
        if (payload.ok === false) process.exitCode = 1;
      } catch (err) { handleError(err); }
    });

  const skill = tool.command('skill').description('Skill catalog + activation through the gateway');

  skill
    .command('list')
    .description('List skills visible to this agent')
    .action(async () => {
      try {
        printResult(await request('POST', '/api/agent-tools/skill', { mode: 'list_skills' }, readTimeoutMs()), false);
      } catch (err) { handleError(err); }
    });

  skill
    .command('describe <name>')
    .description('Show one skill description and whether it has instructions / MCP tools')
    .action(async (name: string) => {
      try {
        const payload = await request('POST', '/api/agent-tools/skill', { mode: 'list_skills' }, readTimeoutMs()) as {
          result?: { skills?: Array<Record<string, unknown>> };
        };
        const found = payload.result?.skills?.find((s) => s['name'] === name);
        if (!found) { fail(`skill '${name}' not found`, 3); return; }
        printResult(found, false);
      } catch (err) { handleError(err); }
    });

  skill
    .command('use <name>')
    .description('Activate a skill (load instructions and its MCP tools for this session)')
    .action(async (name: string) => {
      try {
        printResult(await request('POST', '/api/agent-tools/skill', { mode: 'activate', name: [name] }, readTimeoutMs()), false);
      } catch (err) { handleError(err); }
    });

  skill
    .command('search <query>')
    .description('Search remote skill registries')
    .action(async (query: string) => {
      try {
        printResult(await request('POST', '/api/agent-tools/skill', { mode: 'search_registry', query }, readTimeoutMs()), false);
      } catch (err) { handleError(err); }
    });

  skill
    .command('import <path>')
    .description('Import a local external skill package (directory or SKILL.md) and normalize it to Markus format')
    .option('--name <name>', 'Override the skill name')
    .option('--to <dir>', 'Target directory (default: ~/.markus/skills/<name>)')
    .option('--force', 'Overwrite an existing target directory')
    .addHelpText('after', '\nNote: <path> is resolved by the SERVER process (the cwd of the machine/process running\n`markus start`), NOT the caller\'s cwd. Pass an absolute path when in doubt.\n')
    .action(async (path: string, opts: { name?: string; to?: string; force?: boolean }) => {
      try {
        printResult(await request('POST', '/api/agent-tools/skill', {
          mode: 'import', path,
          ...(opts.name ? { name: opts.name } : {}),
          ...(opts.to ? { targetDir: opts.to } : {}),
          ...(opts.force ? { force: true } : {}),
        }, readTimeoutMs()), false);
      } catch (err) { handleError(err); }
    });

  skill
    .command('install <name>')
    .description('Install a skill from a registry')
    .option('--source <source>', 'Registry source (skillhub | skillssh)')
    .option('--slug <slug>', 'SkillHub slug')
    .option('--github-repo <repo>', 'GitHub repo (owner/repo)')
    .option('--github-skill-path <path>', 'Skill path within the GitHub repo')
    .action(async (name: string, opts: { source?: string; slug?: string; githubRepo?: string; githubSkillPath?: string }) => {
      try {
        printResult(await request('POST', '/api/agent-tools/skill', {
          mode: 'install', name: [name],
          ...(opts.source ? { source: opts.source } : {}),
          ...(opts.slug ? { slug: opts.slug } : {}),
          ...(opts.githubRepo ? { githubRepo: opts.githubRepo } : {}),
          ...(opts.githubSkillPath ? { githubSkillPath: opts.githubSkillPath } : {}),
        }, readTimeoutMs()), false);
      } catch (err) { handleError(err); }
    });
}
