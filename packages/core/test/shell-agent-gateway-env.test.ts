import { describe, it, expect, afterEach } from 'vitest';
import { createShellTool } from '../src/tools/shell.js';
import { getShellSessionManager } from '../src/tools/shell-session.js';
import {
  setAgentToolGatewayEndpoint, clearAgentToolTokens, resolveAgentToolToken,
} from '../src/tools/agent-tool-gateway.js';

const OLD_TRANSPORT = process.env['MARKUS_AGENT_TOOL_TRANSPORT'];

afterEach(() => {
  getShellSessionManager().destroyAll();
  if (OLD_TRANSPORT === undefined) delete process.env['MARKUS_AGENT_TOOL_TRANSPORT'];
  else process.env['MARKUS_AGENT_TOOL_TRANSPORT'] = OLD_TRANSPORT;
  clearAgentToolTokens();
  setAgentToolGatewayEndpoint(undefined);
});

describe('shell_execute agent gateway environment', () => {
  it('injects MARKUS_AGENT_TOKEN/ENDPOINT bound to the shell context and lets the token resolve', async () => {
    if (process.platform === 'win32') return;
    process.env['MARKUS_AGENT_TOOL_TRANSPORT'] = 'cli';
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
    process.env['MARKUS_AGENT_TOOL_TRANSPORT'] = 'cli';
    const tool = createShellTool(undefined, undefined, { agentId: 'agt_gw2', agentName: 'Gateway Test' });
    const result = JSON.parse(await tool.execute({
      command: 'printf "%s" "${MARKUS_AGENT_TOKEN:-unset}"',
      _shellContextId: 'sess-gw2',
    }));
    expect(result.status).toBe('success');
    expect(result.stdout).toBe('unset');
  });
});
