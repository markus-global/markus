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

function resolveEndpoint(): string {
  const fromEnv = process.env['MARKUS_AGENT_ENDPOINT']?.trim();
  const fromGlobal = (rootProgram?.optsWithGlobals()['server'] as string | undefined)?.trim();
  const fromApiUrl = process.env['MARKUS_API_URL']?.trim();
  return (fromEnv || fromGlobal || fromApiUrl || 'http://localhost:8056').replace(/\/+$/, '');
}

class GatewayHttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'GatewayHttpError';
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
): Promise<unknown> {
  const env = gatewayEnv();
  if (!env) {
    fail('no agent token. Set MARKUS_AGENT_TOKEN (or MARKUS_AGENT_TOKEN_FILE) to a valid gateway token; the endpoint comes from MARKUS_AGENT_ENDPOINT / MARKUS_API_URL / --server (default http://localhost:8056).', 4);
    throw new Error('gateway env missing');
  }
  let res: Response;
  try {
    res = await fetch(`${env.endpoint}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${env.token}`,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (err) {
    fail(`cannot reach the agent tool gateway: ${String(err)}`, 1);
    throw err;
  }
  let payload: unknown;
  const text = await res.text();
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
  if (err instanceof Error && err.message === 'gateway env missing') return;
  fail(String(err instanceof Error ? err.message : err), 1);
}

function readStdin(): string {
  return readFileSync(0, 'utf8');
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
    .addHelpText('after', '\nEnvironment:\n  MARKUS_AGENT_ENDPOINT   gateway base URL (default: --server / MARKUS_API_URL / http://localhost:8056)\n  MARKUS_AGENT_TOKEN      per-agent bearer token\n  MARKUS_AGENT_TOKEN_FILE file containing the token (alternative to the env var)\n\nThe same CLI can be called by another agent runtime or script that has a valid token and endpoint.\n');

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
        printResult(await request('GET', `/api/agent-tools/list${suffix}`), false);
      } catch (err) { handleError(err); }
    });

  tool
    .command('describe <name>')
    .description('Show the full JSON schema/description of one gateway tool')
    .action(async (name: string) => {
      try {
        printResult(await request('GET', `/api/agent-tools/describe?name=${encodeURIComponent(name)}`), false);
      } catch (err) { handleError(err); }
    });

  tool
    .command('call <name>')
    .description('Invoke a gateway tool with a JSON object of arguments')
    .option('--args <json>', 'JSON object (for small human/debug calls)')
    .option('--args-file <path>', 'Read the JSON object from a file, or - for stdin')
    .option('--pretty', 'Pretty-print the JSON result')
    .action(async (name: string, opts: { args?: string; argsFile?: string; pretty?: boolean }) => {
      try {
        if (opts.args !== undefined && opts.argsFile !== undefined) {
          throw new Error('use either --args or --args-file, not both');
        }
        let args: Record<string, unknown> = {};
        if (opts.argsFile !== undefined) {
          const raw = opts.argsFile === '-' ? readStdin() : readFileSync(opts.argsFile, 'utf8');
          args = parseJsonObject(raw, '--args-file');
        } else if (opts.args !== undefined) {
          args = parseJsonObject(opts.args, '--args');
        }
        const payload = await request('POST', '/api/agent-tools/call', { name, args }) as {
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
        printResult(await request('POST', '/api/agent-tools/skill', { mode: 'list_skills' }), false);
      } catch (err) { handleError(err); }
    });

  skill
    .command('describe <name>')
    .description('Show one skill description and whether it has instructions / MCP tools')
    .action(async (name: string) => {
      try {
        const payload = await request('POST', '/api/agent-tools/skill', { mode: 'list_skills' }) as {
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
        printResult(await request('POST', '/api/agent-tools/skill', { mode: 'activate', name: [name] }), false);
      } catch (err) { handleError(err); }
    });

  skill
    .command('search <query>')
    .description('Search remote skill registries')
    .action(async (query: string) => {
      try {
        printResult(await request('POST', '/api/agent-tools/skill', { mode: 'search_registry', query }), false);
      } catch (err) { handleError(err); }
    });

  skill
    .command('import <path>')
    .description('Import a local external skill package (directory or SKILL.md) and normalize it to Markus format')
    .option('--name <name>', 'Override the skill name')
    .option('--to <dir>', 'Target directory (default: ~/.markus/skills/<name>)')
    .option('--force', 'Overwrite an existing target directory')
    .action(async (path: string, opts: { name?: string; to?: string; force?: boolean }) => {
      try {
        printResult(await request('POST', '/api/agent-tools/skill', {
          mode: 'import', path,
          ...(opts.name ? { name: opts.name } : {}),
          ...(opts.to ? { targetDir: opts.to } : {}),
          ...(opts.force ? { force: true } : {}),
        }), false);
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
        }), false);
      } catch (err) { handleError(err); }
    });
}
