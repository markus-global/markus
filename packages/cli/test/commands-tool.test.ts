import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { Command, Option } from 'commander';
import { registerToolCommands } from '../src/commands/tool.js';

function makeProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerToolCommands(program);
  return program;
}

let logSpy: ReturnType<typeof vi.spyOn>;
let outSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;
const oldEnv = { endpoint: process.env['MARKUS_AGENT_ENDPOINT'], token: process.env['MARKUS_AGENT_TOKEN'], exitCode: process.exitCode };

beforeEach(() => {
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  delete process.env['MARKUS_AGENT_ENDPOINT'];
  delete process.env['MARKUS_AGENT_TOKEN'];
  process.exitCode = undefined;
});
afterEach(() => {
  logSpy.mockRestore();
  outSpy.mockRestore();
  errSpy.mockRestore();
  if (oldEnv.endpoint === undefined) delete process.env['MARKUS_AGENT_ENDPOINT']; else process.env['MARKUS_AGENT_ENDPOINT'] = oldEnv.endpoint;
  if (oldEnv.token === undefined) delete process.env['MARKUS_AGENT_TOKEN']; else process.env['MARKUS_AGENT_TOKEN'] = oldEnv.token;
  process.exitCode = oldEnv.exitCode;
  vi.unstubAllGlobals();
});

describe('markus tool commands', () => {
  it('never calls the gateway without MARKUS_AGENT_TOKEN', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await makeProgram().parseAsync(['node', 'markus', 'tool', 'list']);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(4);
    expect(errSpy.mock.calls.flat().join(' ')).toContain('MARKUS_AGENT_ENDPOINT');
  });

  it('works with just a token and defaults to localhost:8056 (external-caller usage)', async () => {
    process.env['MARKUS_AGENT_TOKEN'] = 'mkt_external';
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ tools: [], count: 0 }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    await makeProgram().parseAsync(['node', 'markus', 'tool', 'list']);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url] = fetchSpy.mock.calls[0] as [string];
    expect(url).toBe('http://localhost:8056/api/agent-tools/list');
  });

  it('sends a Bearer token and prints the gateway list JSON', async () => {
    process.env['MARKUS_AGENT_ENDPOINT'] = 'http://127.0.0.1:8056';
    process.env['MARKUS_AGENT_TOKEN'] = 'mkt_test';
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ tools: [{ name: 'task_list' }], count: 1 }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchSpy);
    await makeProgram().parseAsync(['node', 'markus', 'tool', 'list', '--query', 'task']);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8056/api/agent-tools/list?query=task');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer mkt_test');
    expect(JSON.parse(String(outSpy.mock.calls.map(c => String(c[0])).join('')))).toMatchObject({ count: 1 });
  });

  it('call posts the parsed JSON object and exits 1 for a tool-level error', async () => {
    process.env['MARKUS_AGENT_ENDPOINT'] = 'http://127.0.0.1:8056';
    process.env['MARKUS_AGENT_TOKEN'] = 'mkt_test';
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: false, result: { status: 'error', error: 'nope' } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    await makeProgram().parseAsync(['node', 'markus', 'tool', 'call', 'task_list', '--args', '{"status":"open"}']);
    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ name: 'task_list', args: { status: 'open' } });
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(outSpy.mock.calls.map(c => String(c[0])).join('')))).toEqual({ status: 'error', error: 'nope' });
  });

  it('skill import posts mode=import with the path and optional flags', async () => {
    process.env['MARKUS_AGENT_ENDPOINT'] = 'http://127.0.0.1:8056';
    process.env['MARKUS_AGENT_TOKEN'] = 'mkt_test';
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true, result: { status: 'ok', imported: 'probe-mcp' } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    await makeProgram().parseAsync(['node', 'markus', 'tool', 'skill', 'import', '/tmp/skills/probe-mcp', '--name', 'probe-mcp', '--force']);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8056/api/agent-tools/skill');
    expect(JSON.parse(String(init.body))).toEqual({
      mode: 'import', path: '/tmp/skills/probe-mcp', name: 'probe-mcp', force: true,
    });
  });

  it('maps a gateway 401 to exit code 4', async () => {
    process.env['MARKUS_AGENT_ENDPOINT'] = 'http://127.0.0.1:8056';
    process.env['MARKUS_AGENT_TOKEN'] = 'mkt_test';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Invalid or expired agent tool token' }), { status: 401 })));
    await makeProgram().parseAsync(['node', 'markus', 'tool', 'describe', 'task_list']);
    expect(process.exitCode).toBe(4);
    expect(errSpy.mock.calls.flat().join(' ')).toContain('Invalid or expired');
  });
});

describe('markus tool — endpoint resolution (no dead MARKUS_API_URL branch)', () => {
  function makeProgramWithServerOption(): Command {
    const program = new Command();
    program.exitOverride();
    // Mirrors index.ts: the root option carries a commander default, so
    // optsWithGlobals().server is ALWAYS set — the CLI must only trust it when
    // the user actually passed --server.
    program.addOption(new Option('-s, --server <url>', 'API server URL').default('http://localhost:8056').hideHelp());
    registerToolCommands(program);
    return program;
  }
  const prevApiUrl = process.env['MARKUS_API_URL'];
  beforeEach(() => { delete process.env['MARKUS_API_URL']; });
  afterEach(() => {
    if (prevApiUrl === undefined) delete process.env['MARKUS_API_URL']; else process.env['MARKUS_API_URL'] = prevApiUrl;
  });

  it('uses MARKUS_API_URL when --server was not passed (branch reachable despite the option default)', async () => {
    process.env['MARKUS_AGENT_TOKEN'] = 'mkt_test';
    process.env['MARKUS_API_URL'] = 'http://api.url:9000';
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ tools: [], count: 0 }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    await makeProgramWithServerOption().parseAsync(['node', 'markus', 'tool', 'list']);
    expect((fetchSpy.mock.calls[0] as [string])[0]).toBe('http://api.url:9000/api/agent-tools/list');
  });

  it('prefers an explicit --server over MARKUS_API_URL', async () => {
    process.env['MARKUS_AGENT_TOKEN'] = 'mkt_test';
    process.env['MARKUS_API_URL'] = 'http://api.url:9000';
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ tools: [], count: 0 }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    await makeProgramWithServerOption().parseAsync(['node', 'markus', '--server', 'http://cli.flag:7000', 'tool', 'list']);
    expect((fetchSpy.mock.calls[0] as [string])[0]).toBe('http://cli.flag:7000/api/agent-tools/list');
  });

  it('falls back to localhost:8056 when neither is set (option default is not an explicit --server)', async () => {
    process.env['MARKUS_AGENT_TOKEN'] = 'mkt_test';
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ tools: [], count: 0 }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    await makeProgramWithServerOption().parseAsync(['node', 'markus', 'tool', 'list']);
    expect((fetchSpy.mock.calls[0] as [string])[0]).toBe('http://localhost:8056/api/agent-tools/list');
  });
});

describe('markus tool — fetch timeout', () => {
  const prevTimeout = process.env['MARKUS_AGENT_TIMEOUT_MS'];
  const hangingFetch = () => vi.fn((_url: string, init?: RequestInit) => new Promise<never>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason ?? new Error('aborted')));
  }));
  beforeEach(() => {
    process.env['MARKUS_AGENT_ENDPOINT'] = 'http://127.0.0.1:8056';
    process.env['MARKUS_AGENT_TOKEN'] = 'mkt_test';
  });
  afterEach(() => {
    if (prevTimeout === undefined) delete process.env['MARKUS_AGENT_TIMEOUT_MS']; else process.env['MARKUS_AGENT_TIMEOUT_MS'] = prevTimeout;
  });

  it('aborts a read command after MARKUS_AGENT_TIMEOUT_MS and says the server is not cancelled', async () => {
    process.env['MARKUS_AGENT_TIMEOUT_MS'] = '20';
    vi.stubGlobal('fetch', hangingFetch());
    await makeProgram().parseAsync(['node', 'markus', 'tool', 'list']);
    expect(process.exitCode).toBe(1);
    const err = errSpy.mock.calls.flat().join(' ');
    expect(err).toContain('timed out after 20ms');
    expect(err).toContain('NOT cancelled');
  });

  it('exempts `tool call` from the default timeout (approval-gated tools block on a human)', async () => {
    process.env['MARKUS_AGENT_TIMEOUT_MS'] = '15';
    const fetchSpy = hangingFetch();
    vi.stubGlobal('fetch', fetchSpy);
    void makeProgram().parseAsync(['node', 'markus', 'tool', 'call', 'task_list']);
    await new Promise((r) => setTimeout(r, 40));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
    expect(errSpy.mock.calls.flat().join(' ')).not.toContain('timed out');
  });

  it('honours an explicit --timeout on `tool call`', async () => {
    vi.stubGlobal('fetch', hangingFetch());
    await makeProgram().parseAsync(['node', 'markus', 'tool', 'call', 'task_list', '--timeout', '20']);
    expect(process.exitCode).toBe(1);
    expect(errSpy.mock.calls.flat().join(' ')).toContain('timed out after 20ms');
  });
});

describe('markus tool — help text documents the contract', () => {
  async function captureHelp(argv: string[]): Promise<string> {
    // exitOverride makes commander throw a CommanderError after printing help.
    try { await makeProgram().parseAsync(argv); } catch { /* help printed */ }
    return outSpy.mock.calls.map((c) => String(c[0])).join('');
  }

  it('documents timeout, orphan execution and approval exemption in `tool --help`', async () => {
    const help = await captureHelp(['node', 'markus', 'tool', '--help']);
    expect(help).toContain('MARKUS_AGENT_TIMEOUT_MS');
    expect(help).toContain('--timeout');
    expect(help).toContain('orphan');
  });

  it('documents that skill import resolves <path> on the server cwd', async () => {
    const help = await captureHelp(['node', 'markus', 'tool', 'skill', 'import', '--help']);
    expect(help).toContain('SERVER process');
    expect(help).toContain('absolute path');
  });
});
