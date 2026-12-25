import { describe, it, expect, afterEach } from 'vitest';
import { createShellTool } from '../src/tools/shell.js';
import { getShellSessionManager } from '../src/tools/shell-session.js';
import {
  setAgentToolGatewayEndpoint, clearAgentToolTokens, resolveAgentToolToken,
} from '../src/tools/agent-tool-gateway.js';

afterEach(() => {
  getShellSessionManager().destroyAll();
  clearAgentToolTokens();
  setAgentToolGatewayEndpoint(undefined);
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
