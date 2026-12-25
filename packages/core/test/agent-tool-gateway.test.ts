import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  issueAgentToolToken,
  resolveAgentToolToken,
  revokeAgentToolTokens,
  clearAgentToolTokens,
  setAgentToolGatewayEndpoint,
  getAgentToolGatewayEndpoint,
  agentToolGatewayEnv,
} from '../src/tools/agent-tool-gateway.js';
import {
  isAgentToolGatewayNativeName,
  AGENT_TOOL_GATEWAY_NATIVE_NAMES,
  AGENT_TOOL_GATEWAY_RETIRED_NAMES,
} from '../src/capability-packs.js';

afterEach(() => {
  clearAgentToolTokens();
  setAgentToolGatewayEndpoint(undefined);
  vi.useRealTimers();
});

describe('agent tool gateway token registry', () => {
  it('mints an opaque token bound to agent + session', () => {
    const token = issueAgentToolToken('agt_1', 'sess_1');
    expect(token).toMatch(/^mkt_/);
    const record = resolveAgentToolToken(token);
    expect(record).toMatchObject({ agentId: 'agt_1', sessionId: 'sess_1' });
  });

  it('returns undefined for unknown tokens and revoked agent tokens', () => {
    const token = issueAgentToolToken('agt_1', 'sess_1');
    expect(resolveAgentToolToken('nope')).toBeUndefined();
    expect(revokeAgentToolTokens('agt_1')).toBe(1);
    expect(resolveAgentToolToken(token)).toBeUndefined();
  });

  it('expires tokens and prunes them from the registry', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T00:00:00Z'));
    const token = issueAgentToolToken('agt_1', 'sess_1', 1000);
    expect(resolveAgentToolToken(token)?.agentId).toBe('agt_1');
    vi.setSystemTime(new Date('2026-12-24T00:00:02Z'));
    expect(resolveAgentToolToken(token)).toBeUndefined();
  });

  it('only builds the gateway env when an endpoint is configured', () => {
    // The endpoint falls back to MARKUS_AGENT_ENDPOINT, which an agent shell
    // injects into the vitest worker env — isolate the test from the process.
    const savedEndpoint = process.env['MARKUS_AGENT_ENDPOINT'];
    delete process.env['MARKUS_AGENT_ENDPOINT'];
    try {
      expect(agentToolGatewayEnv('agt_1', 'sess_1')).toBeUndefined();
      setAgentToolGatewayEndpoint('http://127.0.0.1:8056/');
      expect(getAgentToolGatewayEndpoint()).toBe('http://127.0.0.1:8056');
      const env = agentToolGatewayEnv('agt_1', 'sess_1');
      expect(env?.['MARKUS_AGENT_ENDPOINT']).toBe('http://127.0.0.1:8056');
      expect(resolveAgentToolToken(env?.['MARKUS_AGENT_TOKEN'])?.agentId).toBe('agt_1');
    } finally {
      if (savedEndpoint === undefined) delete process.env['MARKUS_AGENT_ENDPOINT'];
      else process.env['MARKUS_AGENT_ENDPOINT'] = savedEndpoint;
    }
  });
});

describe('agent tool gateway native classification', () => {
  it('keeps the control plane native and exposes business tools to the gateway', () => {
    for (const name of ['shell_execute', 'view_image', 'request_user_input', 'end_turn', 'rest', 'notify_user', 'schedule_wakeup', 'generate_image']) {
      expect(AGENT_TOOL_GATEWAY_NATIVE_NAMES.has(name), name).toBe(true);
      expect(isAgentToolGatewayNativeName(name), name).toBe(true);
    }
    expect(isAgentToolGatewayNativeName('terminal__exec_terminal')).toBe(true);
    expect(isAgentToolGatewayNativeName('task_list')).toBe(false);
    expect(AGENT_TOOL_GATEWAY_RETIRED_NAMES.has('discover_tools')).toBe(true);
  });
});
