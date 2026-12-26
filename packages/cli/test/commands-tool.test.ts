import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { Command } from 'commander';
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
