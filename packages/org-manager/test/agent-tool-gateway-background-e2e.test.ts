/**
 * D1 / V5 端到端用例：经**真实 HTTP 网关**调 `background_exec`，后台命令里再调
 * **真实 `markus tool call`** 成功。
 *
 * 事故（PR #600 review issuecomment-8092064586 · D1）：`createBackgroundExecTool`
 * 的 spawn 不带 env，继承的是 server 的 process.env —— 里面从来没有
 * MARKUS_AGENT_TOKEN（它由 shell_execute 每次现铸）。于是网关调 background_exec 成功，
 * 但后台命令里任何 `markus tool ...` 必挂 exit 4（no agent token）。
 *
 * 判据：链路必须真跑通 ——
 *   真实 HTTP 端口 → handleRequest → handleAgentToolGateway → token → Agent →
 *   background_exec → spawn（带 per-call gateway env）→ 子进程 node <cli> tool call
 *   → 同一个 HTTP 端点 → 网关 → 工具结果 → 子进程 stdout。
 * 不搭桩、不 mock `markus`：CLI 走 `packages/cli/dist/index.js`（tsc -b 产物，
 * CI quality job 的 `pnpm typecheck` 先于测试构建它）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Agent, createBuiltinTools, issueAgentToolToken, clearAgentToolTokens, setAgentToolGatewayEndpoint } from '@markus/core';
import type { LLMRouter } from '@markus/core';
import type { RoleTemplate } from '@markus/shared';
import { createTestServer, AGENT_A, type TestContext } from './api-server-test-helpers.js';

const CLI_ENTRY = fileURLToPath(new URL('../../cli/dist/index.js', import.meta.url));

const MOCK_ROLE: RoleTemplate = {
  id: 'gw-bg-e2e-role',
  name: 'Gateway BG E2E Role',
  description: 'D1 regression: background_exec inherits the per-call gateway credential',
  category: 'engineering',
  systemPrompt: 'You are a D1 regression test agent.',
  defaultSkills: [],
  heartbeatChecklist: '- Check inbox',
  defaultPolicies: [],
  builtIn: false,
};

let tempDir: string;

function mockRouter(): LLMRouter {
  return {
    chat: vi.fn(async () => ({ content: 'ok', finishReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } })),
    chatStream: vi.fn(async () => ({ content: 'ok', finishReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } })),
    getActiveModelContextWindow: () => 200000,
    getActiveModelName: () => 'test-model',
    getActiveModelMaxOutput: () => 8000,
    getModelContextWindow: () => 200000,
    getModelMaxOutput: () => 8000,
    getModelCost: () => undefined,
    isCompactionSupported: () => true,
    modelSupportsVision: () => false,
    listProviders: () => ['test'],
    getProvider: () => undefined,
    getDefaultProvider: () => 'test',
    defaultProviderName: 'test',
    resolveModalityCandidates: vi.fn(() => []),
  } as unknown as LLMRouter;
}

function makeRealAgent(): Agent {
  const agentMeta = { agentId: AGENT_A, agentName: 'Gateway BG Agent', orgId: 'default' };
  const agent = new Agent({
    config: {
      id: AGENT_A,
      name: 'Gateway BG Agent',
      roleId: 'worker',
      llmConfig: { modelMode: 'custom', primary: 'test' },
      createdAt: new Date().toISOString(),
    } as never,
    role: MOCK_ROLE,
    llmRouter: mockRouter(),
    dataDir: tempDir,
    tools: createBuiltinTools({ agentId: AGENT_A, agentMeta, workspacePath: tempDir }),
    shellAgentMeta: agentMeta,
  });
  agent.registerTool({
    name: 'probe_pong',
    description: 'E2E probe: echoes the nonce back',
    inputSchema: { type: 'object', properties: { nonce: { type: 'string' } } },
    execute: async (args) => JSON.stringify({ status: 'success', nonce: args['nonce'] }),
  });
  return agent;
}

interface GatewayCallResult {
  ok: boolean;
  result: Record<string, unknown>;
}

describe('D1 — background_exec through the real HTTP gateway inherits the gateway credential', () => {
  let ctx: TestContext;
  let httpServer: ReturnType<typeof createServer>;
  let port: number;
  let token: string;
  let agent: Agent;
  let savedEnv: { endpoint: string | undefined; token: string | undefined };

  /** One real HTTP round-trip to /api/agent-tools/call. */
  async function gatewayCall(name: string, args: Record<string, unknown>): Promise<GatewayCallResult> {
    const res = await fetch(`http://127.0.0.1:${port}/api/agent-tools/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ name, args }),
    });
    expect(res.status).toBe(200);
    return await res.json() as GatewayCallResult;
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'markus-gw-bg-e2e-'));
    // Isolate from the ambient agent-shell env: when the suite runs inside an
    // agent shell, MARKUS_AGENT_TOKEN/ENDPOINT are already set and would mask
    // whether the BACKGROUND spawn itself received a credential.
    savedEnv = {
      endpoint: process.env['MARKUS_AGENT_ENDPOINT'],
      token: process.env['MARKUS_AGENT_TOKEN'],
    };
    delete process.env['MARKUS_AGENT_ENDPOINT'];
    delete process.env['MARKUS_AGENT_TOKEN'];
    clearAgentToolTokens();
    ctx = createTestServer();
    agent = makeRealAgent();
    const originalGetAgent = ctx.agentManager.getAgent;
    (ctx.agentManager.getAgent as unknown as { mockImplementation: (fn: (id: string) => unknown) => void })
      .mockImplementation((id: string) => (id === AGENT_A ? agent : (originalGetAgent as (id: string) => unknown)(id)));

    // A real listening socket over the real request handler (no start(): that
    // would also arm the conservator interval and routing warm-up).
    httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      (ctx.server as unknown as { handleRequest: (r: IncomingMessage, s: ServerResponse) => void })
        .handleRequest(req, res);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    port = (httpServer.address() as AddressInfo).port;
    // APIServer.start() does this in production; here we bind the endpoint to
    // our listening socket by hand (see the start()-free note above).
    setAgentToolGatewayEndpoint(`http://127.0.0.1:${port}`);

    // Same token the gateway mints for a shell call: bound to agent + session.
    token = issueAgentToolToken(AGENT_A, 'e2e-bg-session');
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    setAgentToolGatewayEndpoint(undefined);
    clearAgentToolTokens();
    if (savedEnv.endpoint === undefined) delete process.env['MARKUS_AGENT_ENDPOINT'];
    else process.env['MARKUS_AGENT_ENDPOINT'] = savedEnv.endpoint;
    if (savedEnv.token === undefined) delete process.env['MARKUS_AGENT_TOKEN'];
    else process.env['MARKUS_AGENT_TOKEN'] = savedEnv.token;
    try { await agent.stop(); } catch { /* best effort */ }
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('a background command that calls `markus tool call` succeeds (exit 0 + tool result in stdout)', async () => {
    if (process.platform === 'win32') return; // POSIX command string
    const command = [
      JSON.stringify(process.execPath),
      JSON.stringify(CLI_ENTRY),
      'tool call probe_pong --args',
      `'${JSON.stringify({ nonce: 'e2e-bg' })}'`,
    ].join(' ');
    const started = await gatewayCall('background_exec', { command });
    expect(started.ok, JSON.stringify(started.result)).toBe(true);
    expect(started.result['status']).toBe('running');
    const sessionId = String(started.result['sessionId']);

    // Poll the same background session through the gateway until it exits.
    const deadline = Date.now() + 30_000;
    let final: Record<string, unknown> = {};
    while (Date.now() < deadline) {
      const polled = await gatewayCall('process', { action: 'poll', sessionId });
      if (polled.result['exitCode'] !== null && polled.result['exitCode'] !== undefined) {
        final = polled.result;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(final, 'background session never exited').not.toEqual({});
    expect(final['exitCode'], `stdout=${String(final['stdout'])} stderr=${String(final['stderr'])}`).toBe(0);
    const stdout = String(final['stdout'] ?? '');
    const stderr = String(final['stderr'] ?? '');
    expect(stdout).toContain('"nonce":"e2e-bg"');
    expect(stderr).not.toContain('no agent token');
  }, 40_000);

  it('control: a background command with the gateway env stripped still fails exit 4 (the D1 symptom)', async () => {
    if (process.platform === 'win32') return; // POSIX `env -u`
    // Negative control: run the same CLI call with MARKUS_AGENT_TOKEN explicitly
    // unset inside the command — proves the assertion above is produced by the
    // injected credential and not by an ambient env var.
    const command = [
      'env -u MARKUS_AGENT_TOKEN',
      JSON.stringify(process.execPath),
      JSON.stringify(CLI_ENTRY),
      'tool call probe_pong --args',
      `'${JSON.stringify({ nonce: 'no-token' })}'`,
    ].join(' ');
    const started = await gatewayCall('background_exec', { command });
    expect(started.ok).toBe(true);
    const sessionId = String(started.result['sessionId']);

    const deadline = Date.now() + 30_000;
    let final: Record<string, unknown> = {};
    while (Date.now() < deadline) {
      const polled = await gatewayCall('process', { action: 'poll', sessionId });
      if (polled.result['exitCode'] !== null && polled.result['exitCode'] !== undefined) {
        final = polled.result;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(final['exitCode']).toBe(4);
    expect(String(final['stderr'] ?? '')).toContain('no agent token');
  }, 40_000);
});
