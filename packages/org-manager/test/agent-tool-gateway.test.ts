import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { issueAgentToolToken, clearAgentToolTokens } from '@markus/core';
import { createTestServer, request, AGENT_A, AGENT_B } from './api-server-test-helpers.js';

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

const OLD_TRANSPORT = process.env['MARKUS_AGENT_TOOL_TRANSPORT'];
beforeEach(() => { process.env['MARKUS_AGENT_TOOL_TRANSPORT'] = 'cli'; });
afterEach(() => {
  clearAgentToolTokens();
  if (OLD_TRANSPORT === undefined) delete process.env['MARKUS_AGENT_TOOL_TRANSPORT'];
  else process.env['MARKUS_AGENT_TOOL_TRANSPORT'] = OLD_TRANSPORT;
});

describe('agent tool gateway', () => {
  it('requires a per-agent capability token (not the human cookie)', async () => {
    const { server } = createTestServer();
    const res = await request(server, 'GET', '/api/agent-tools/list');
    expect(res.status).toBe(401);
  });

  it('lists the catalog through the token → agent → session binding', async () => {
    const { server, agentManager } = createTestServer();
    const agent = agentManager.getAgent(AGENT_A) as unknown as Record<string, unknown>;
    agent['getGatewayToolCatalog'] = vi.fn(() => [
      { name: 'task_list', description: 'List tasks\nmore detail', inputSchema: { type: 'object', properties: {} } },
      { name: 'memory_search', description: 'Search memory', inputSchema: { type: 'object', properties: {} } },
    ]);
    const token = issueAgentToolToken(AGENT_A, 'sess-1');
    const res = await request(server, 'GET', '/api/agent-tools/list', undefined, bearer(token));
    expect(res.status).toBe(200);
    expect(res.json['count']).toBe(2);
    expect((res.json['tools'] as Array<Record<string, unknown>>)[0]!['description']).toBe('List tasks');
    expect(agent['getGatewayToolCatalog']).toHaveBeenCalledWith('sess-1');
  });

  it('describe returns the full description and schema, or 404 for a non-gateway tool', async () => {
    const { server, agentManager } = createTestServer();
    const agent = agentManager.getAgent(AGENT_A) as unknown as Record<string, unknown>;
    agent['getGatewayToolCatalog'] = vi.fn(() => [
      { name: 'task_list', description: 'line1\nline2', inputSchema: { type: 'object', required: ['x'] } },
    ]);
    const token = issueAgentToolToken(AGENT_A);
    const ok = await request(server, 'GET', '/api/agent-tools/describe?name=task_list', undefined, bearer(token));
    expect(ok.status).toBe(200);
    expect(ok.json['description']).toBe('line1\nline2');
    expect(ok.json['inputSchema']).toEqual({ type: 'object', required: ['x'] });
    const missing = await request(server, 'GET', '/api/agent-tools/describe?name=shell_execute', undefined, bearer(token));
    expect(missing.status).toBe(404);
  });

  it('call invokes the agent gateway path with args and reports tool-level errors as ok:false', async () => {
    const { server, agentManager } = createTestServer();
    const agent = agentManager.getAgent(AGENT_A) as unknown as Record<string, unknown>;
    agent['invokeGatewayTool'] = vi.fn(async () => JSON.stringify({ status: 'error', error: 'bad args' }));
    const token = issueAgentToolToken(AGENT_A, 'sess-9');
    const res = await request(server, 'POST', '/api/agent-tools/call', {
      name: 'task_list', args: { status: 'open' },
    }, bearer(token));
    expect(res.status).toBe(200);
    expect(res.json['ok']).toBe(false);
    expect((res.json['result'] as Record<string, unknown>)['error']).toBe('bad args');
    expect(agent['invokeGatewayTool']).toHaveBeenCalledWith('task_list', { status: 'open' }, 'sess-9');
  });

  it('call rejects non-object args before touching the agent', async () => {
    const { server, agentManager } = createTestServer();
    const agent = agentManager.getAgent(AGENT_A) as unknown as Record<string, unknown>;
    const spy = vi.fn();
    agent['invokeGatewayTool'] = spy;
    const token = issueAgentToolToken(AGENT_A);
    const res = await request(server, 'POST', '/api/agent-tools/call', { name: 'task_list', args: [1, 2] }, bearer(token));
    expect(res.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it('a token for an agent that does not exist is a 404', async () => {
    const { server } = createTestServer();
    const token = issueAgentToolToken(AGENT_B + '-missing');
    const res = await request(server, 'GET', '/api/agent-tools/list', undefined, bearer(token));
    expect(res.status).toBe(404);
  });

  it('skill operation forwards the mode/name and resolves through the agent', async () => {
    const { server, agentManager } = createTestServer();
    const agent = agentManager.getAgent(AGENT_A) as unknown as Record<string, unknown>;
    agent['invokeGatewaySkill'] = vi.fn(async () => JSON.stringify({ status: 'ok', activated: ['foo (instructions loaded)'] }));
    const token = issueAgentToolToken(AGENT_A, 'sess-skill');
    const res = await request(server, 'POST', '/api/agent-tools/skill', { mode: 'activate', name: ['foo'] }, bearer(token));
    expect(res.status).toBe(200);
    expect(res.json['ok']).toBe(true);
    expect(agent['invokeGatewaySkill']).toHaveBeenCalledWith({ mode: 'activate', name: ['foo'] }, 'sess-skill');
  });

  it('is disabled (404) while CLI transport is not enabled', async () => {
    const { server } = createTestServer();
    delete process.env['MARKUS_AGENT_TOOL_TRANSPORT'];
    const token = issueAgentToolToken(AGENT_A);
    const res = await request(server, 'GET', '/api/agent-tools/list', undefined, bearer(token));
    expect(res.status).toBe(404);
  });
});
