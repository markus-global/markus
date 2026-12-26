import { describe, it, expect, afterEach } from 'vitest';
import { createShellTool } from '../src/tools/shell.js';
import { getShellSessionManager, renderShellEnvPrefix } from '../src/tools/shell-session.js';
import { createBackgroundExecTool, createProcessTool } from '../src/tools/process-manager.js';
import {
  setAgentToolGatewayEndpoint, clearAgentToolTokens, resolveAgentToolToken,
} from '../src/tools/agent-tool-gateway.js';

afterEach(() => {
  getShellSessionManager().destroyAll();
  clearAgentToolTokens();
  setAgentToolGatewayEndpoint(undefined);
});

// V3: the win32 branch of the per-command env prefix never ran on CI (the e2e
// below early-returns on win32). Pin the pure rendering on EVERY platform.
describe('shell-session per-command env prefix rendering (V3)', () => {
  it('win32: renders `set "K=V" &` commands (cmd.exe) and doubles embedded quotes', () => {
    expect(renderShellEnvPrefix(
      { MARKUS_AGENT_TOKEN: 'mkt_abc', MARKUS_AGENT_ENDPOINT: 'http://127.0.0.1:8056' },
      'markus tool list',
      true,
    )).toBe('set "MARKUS_AGENT_TOKEN=mkt_abc" & set "MARKUS_AGENT_ENDPOINT=http://127.0.0.1:8056" & markus tool list');
    expect(renderShellEnvPrefix({ K: 'a"b' }, 'echo ok', true)).toBe('set "K=a""b" & echo ok');
  });

  it('posix: renders `export K="V";` prefixes with JSON-quoted values', () => {
    expect(renderShellEnvPrefix({ A: 'x y', B: 'q"z' }, 'cmd', false))
      .toBe('export A="x y"; export B="q\\"z"; cmd');
  });

  it('returns the command unchanged when there is no per-command env', () => {
    expect(renderShellEnvPrefix({}, 'cmd', true)).toBe('cmd');
    expect(renderShellEnvPrefix({}, 'cmd', false)).toBe('cmd');
  });
});

describe('shell_execute agent gateway environment', () => {
  it('injects MARKUS_AGENT_TOKEN/ENDPOINT bound to the shell context and lets the token resolve', async () => {
    if (process.platform === 'win32') return;
    setAgentToolGatewayEndpoint('http://127.0.0.1:8056');
    const tool = createShellTool(undefined, undefined, { agentId: 'agt_gw', agentName: 'Gateway Test' });
    const result = JSON.parse(await tool.execute({
      command: 'printf "%s|%s" "$MARKUS_AGENT_TOKEN" "$MARKUS_AGENT_ENDPOINT"',
      _shellContextId: 'sess-gw',
    }));
    expect(result.status).toBe('success');
    const [token, endpoint] = String(result.stdout).split('|');
    expect(endpoint).toBe('http://127.0.0.1:8056');
    expect(token).toMatch(/^mkt_/);
    expect(resolveAgentToolToken(token)).toMatchObject({ agentId: 'agt_gw', sessionId: 'sess-gw' });
  });

  it('does not create a token when no gateway endpoint is configured', async () => {
    if (process.platform === 'win32') return;
    // The gateway endpoint falls back to MARKUS_AGENT_ENDPOINT, which an agent
    // shell injects into the vitest worker env — isolate the test from it.
    // The persistent shell spawns with {...process.env}, so the child must not
    // see the variable either (the per-command export only overrides when a
    // gateway env was actually minted).
    const savedEndpoint = process.env['MARKUS_AGENT_ENDPOINT'];
    const savedToken = process.env['MARKUS_AGENT_TOKEN'];
    delete process.env['MARKUS_AGENT_ENDPOINT'];
    delete process.env['MARKUS_AGENT_TOKEN'];
    try {
      const tool = createShellTool(undefined, undefined, { agentId: 'agt_gw2', agentName: 'Gateway Test' });
      const result = JSON.parse(await tool.execute({
        command: 'printf "%s" "${MARKUS_AGENT_TOKEN:-unset}"',
        _shellContextId: 'sess-gw2',
      }));
      expect(result.status).toBe('success');
      expect(result.stdout).toBe('unset');
    } finally {
      if (savedEndpoint === undefined) delete process.env['MARKUS_AGENT_ENDPOINT'];
      else process.env['MARKUS_AGENT_ENDPOINT'] = savedEndpoint;
      if (savedToken === undefined) delete process.env['MARKUS_AGENT_TOKEN'];
      else process.env['MARKUS_AGENT_TOKEN'] = savedToken;
    }
  });
});

/** Poll a background session through the real `process` tool until it exits. */
async function waitForBackgroundExit(sessionId: string, timeoutMs = 15_000): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const proc = createProcessTool();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = JSON.parse(await proc.execute({ action: 'poll', sessionId })) as {
      exitCode: number | null; stdout?: string; stderr?: string;
    };
    if (res.exitCode !== null) {
      return { exitCode: res.exitCode, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`background session ${sessionId} did not exit within ${timeoutMs}ms`);
}

describe('background_exec agent gateway environment (D1)', () => {
  afterEach(async () => {
    await createProcessTool().execute({ action: 'clear' });
  });

  it('spawns the background command with MARKUS_AGENT_TOKEN/ENDPOINT bound to the shell context', async () => {
    if (process.platform === 'win32') return;
    setAgentToolGatewayEndpoint('http://127.0.0.1:8056');
    const bg = createBackgroundExecTool(undefined, { agentId: 'agt_bg', agentName: 'BG Test' });
    const started = JSON.parse(await bg.execute({
      command: 'printf "%s|%s" "$MARKUS_AGENT_TOKEN" "$MARKUS_AGENT_ENDPOINT"',
      _shellContextId: 'sess-bg',
    }));
    expect(started.status).toBe('running');
    const out = await waitForBackgroundExit(started.sessionId);
    expect(out.exitCode).toBe(0);
    const [token, endpoint] = out.stdout.trim().split('|');
    expect(endpoint).toBe('http://127.0.0.1:8056');
    expect(token).toMatch(/^mkt_/);
    expect(resolveAgentToolToken(token)).toMatchObject({ agentId: 'agt_bg', sessionId: 'sess-bg' });
  });

  it('does not mint a token when no gateway endpoint is configured', async () => {
    if (process.platform === 'win32') return;
    const savedEndpoint = process.env['MARKUS_AGENT_ENDPOINT'];
    const savedToken = process.env['MARKUS_AGENT_TOKEN'];
    delete process.env['MARKUS_AGENT_ENDPOINT'];
    delete process.env['MARKUS_AGENT_TOKEN'];
    try {
      const bg = createBackgroundExecTool(undefined, { agentId: 'agt_bg2', agentName: 'BG Test' });
      const started = JSON.parse(await bg.execute({
        command: 'printf "%s" "${MARKUS_AGENT_TOKEN:-unset}"',
        _shellContextId: 'sess-bg2',
      }));
      const out = await waitForBackgroundExit(started.sessionId);
      expect(out.exitCode).toBe(0);
      expect(out.stdout.trim()).toBe('unset');
    } finally {
      if (savedEndpoint === undefined) delete process.env['MARKUS_AGENT_ENDPOINT'];
      else process.env['MARKUS_AGENT_ENDPOINT'] = savedEndpoint;
      if (savedToken === undefined) delete process.env['MARKUS_AGENT_TOKEN'];
      else process.env['MARKUS_AGENT_TOKEN'] = savedToken;
    }
  });

  it('mint TTL covers the background session timeout_seconds window', async () => {
    if (process.platform === 'win32') return;
    setAgentToolGatewayEndpoint('http://127.0.0.1:8056');
    const bg = createBackgroundExecTool(undefined, { agentId: 'agt_bg3', agentName: 'BG Test' });
    const started = JSON.parse(await bg.execute({
      command: 'printf "%s" "$MARKUS_AGENT_TOKEN"',
      timeout_seconds: 7200, // 2h — outlives the default 35-min TTL
      _shellContextId: 'sess-bg3',
    }));
    const out = await waitForBackgroundExit(started.sessionId);
    expect(out.exitCode).toBe(0);
    const record = resolveAgentToolToken(out.stdout.trim());
    expect(record).toMatchObject({ agentId: 'agt_bg3', sessionId: 'sess-bg3' });
    expect(record!.expiresAt).toBeGreaterThan(Date.now() + 7200_000);
  });

  it('no agentMeta → no gateway env (backwards compatible: plain background spawn)', async () => {
    if (process.platform === 'win32') return;
    const bg = createBackgroundExecTool();
    const started = JSON.parse(await bg.execute({ command: 'echo bg-plain-ok' }));
    const out = await waitForBackgroundExit(started.sessionId);
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toContain('bg-plain-ok');
  });
});
