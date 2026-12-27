import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  issueAgentToolToken,
  resolveAgentToolToken,
  revokeAgentToolTokens,
  clearAgentToolTokens,
  setAgentToolGatewayEndpoint,
  getAgentToolGatewayEndpoint,
  agentToolGatewayEnv,
  AGENT_TOOL_TOKEN_TTL_MS,
  AGENT_TOOL_TOKEN_TTL_MARGIN_MS,
} from '../src/tools/agent-tool-gateway.js';
import { SHELL_TIMEOUT_MAX_MS } from '@markus/shared';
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

describe('agent tool token sliding TTL (D5 — Owner 2026-12-26: token 只要在用就自动续期)', () => {
  it('renews expiresAt on every successful resolve while the token is in use', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T00:00:00Z'));
    const token = issueAgentToolToken('agt_1', 'sess_1', 1000);
    const first = resolveAgentToolToken(token);
    expect(first?.expiresAt).toBe(Date.now() + 1000);
    vi.setSystemTime(Date.now() + 800);
    const renewed = resolveAgentToolToken(token);
    expect(renewed?.expiresAt).toBe(Date.now() + 1000); // slid forward by a full TTL
    // 1600ms after issue (> TTL): a fixed-TTL token would be dead here.
    vi.setSystemTime(Date.now() + 800);
    expect(resolveAgentToolToken(token)?.agentId).toBe('agt_1');
  });

  it('expires exactly at the boundary after the LAST successful resolve', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T00:00:00Z'));
    const token = issueAgentToolToken('agt_1', 'sess_1', 1000);
    vi.setSystemTime(Date.now() + 600);
    expect(resolveAgentToolToken(token)).toBeDefined(); // slides to +1600
    vi.setSystemTime(Date.now() + 1000); // exactly the (slid) boundary
    expect(resolveAgentToolToken(token)).toBeUndefined();
  });

  it('an unused token does not renew itself', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T00:00:00Z'));
    const token = issueAgentToolToken('agt_1', 'sess_1', 1000);
    vi.setSystemTime(Date.now() + 1001);
    expect(resolveAgentToolToken(token)).toBeUndefined();
  });

  it('mint TTL outlives SHELL_TIMEOUT_MAX_MS so a full-length command\'s final call still resolves', () => {
    // D5: TTL == SHELL_TIMEOUT_MAX_MS meant a command that ran to its full
    // timeout and called `markus tool` at the very end got a 401 (expiry `<=`).
    expect(AGENT_TOOL_TOKEN_TTL_MS).toBeGreaterThan(SHELL_TIMEOUT_MAX_MS);
    expect(AGENT_TOOL_TOKEN_TTL_MS - SHELL_TIMEOUT_MAX_MS).toBeGreaterThanOrEqual(AGENT_TOOL_TOKEN_TTL_MARGIN_MS);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T00:00:00Z'));
    const token = issueAgentToolToken('agt_1', 'sess_1');
    vi.setSystemTime(Date.now() + SHELL_TIMEOUT_MAX_MS);
    expect(resolveAgentToolToken(token)?.agentId).toBe('agt_1');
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
