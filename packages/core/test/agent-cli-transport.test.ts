import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent, type AgentToolHandler } from '../src/agent.js';
import type { LLMRouter } from '../src/llm/router.js';
import { createBuiltinTools } from '../src/tools/builtin.js';
import { getAgentToolTransport } from '../src/capability-packs.js';

let tempDir: string;
const OLD_TRANSPORT = process.env['MARKUS_AGENT_TOOL_TRANSPORT'];

function handler(name: string): AgentToolHandler {
  return {
    name,
    description: `${name} test tool`,
    inputSchema: { type: 'object', properties: {} },
    execute: async () => JSON.stringify({ status: 'success' }),
  };
}

function mockRouter(): LLMRouter {
  return {
    chat: vi.fn(),
    chatStream: vi.fn(),
    getActiveModelContextWindow: () => 200000,
    getActiveModelName: () => 'test-model',
    getActiveModelMaxOutput: () => 8000,
    getModelContextWindow: () => 200000,
    getModelMaxOutput: () => 8000,
    getModelCost: () => undefined,
    isCompactionSupported: () => true,
    modelSupportsVision: () => true,
    listProviders: () => ['test'],
    getProvider: () => undefined,
    getDefaultProvider: () => 'test',
    defaultProviderName: 'test',
    resolveModalityCandidates: vi.fn(() => []),
  } as unknown as LLMRouter;
}

function makeAgent() {
  return new Agent({
    config: {
      id: 'cli-transport-agent', name: 'CLI transport agent', roleId: 'worker',
      llmConfig: { modelMode: 'custom', primary: 'test' }, createdAt: new Date().toISOString(),
    } as never,
    role: { id: 'test-role', name: 'Test Role', description: '', category: 'engineering', systemPrompt: '', defaultSkills: [], heartbeatChecklist: '', defaultPolicies: [], builtIn: false } as never,
    llmRouter: mockRouter(), dataDir: tempDir,
    tools: [
      ...createBuiltinTools(),
      handler('task_list'), handler('view_image'), handler('generate_image'),
      handler('terminal__exec_terminal'),
    ],
  });
}

function face(agent: Agent): string[] {
  return ((agent as unknown as { buildToolDefinitions: (o: unknown) => Array<{ name: string }> }).buildToolDefinitions({
    scenario: 'chat', isChat: true, humanFacing: true, userMessage: 'hello',
  })).map((t) => t.name);
}

beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), 'markus-cli-transport-')); });
afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
  if (OLD_TRANSPORT === undefined) delete process.env['MARKUS_AGENT_TOOL_TRANSPORT'];
  else process.env['MARKUS_AGENT_TOOL_TRANSPORT'] = OLD_TRANSPORT;
});

describe('agent CLI tool transport', () => {
  it('defaults to the native face', () => {
    delete process.env['MARKUS_AGENT_TOOL_TRANSPORT'];
    expect(getAgentToolTransport()).toBe('native');
    const names = face(makeAgent());
    expect(names).toContain('task_list');
    expect(names).toContain('discover_tools');
  });

  it('keeps only native control tools and adds deferred native tools in cli mode', () => {
    process.env['MARKUS_AGENT_TOOL_TRANSPORT'] = 'cli';
    expect(getAgentToolTransport()).toBe('cli');
    const names = face(makeAgent());
    expect(names).toContain('shell_execute');
    expect(names).toContain('request_user_input');
    expect(names).toContain('notify_user');
    expect(names).toContain('view_image');
    expect(names).toContain('generate_image');
    expect(names).toContain('terminal__exec_terminal');
    expect(names).not.toContain('task_list');
    expect(names).not.toContain('file_read');
    expect(names).not.toContain('discover_tools');
  });

  it('gateway catalog exposes business tools only and denies native control tools', async () => {
    process.env['MARKUS_AGENT_TOOL_TRANSPORT'] = 'cli';
    const agent = makeAgent();
    (agent as unknown as { activeScenario: string }).activeScenario = 'chat';
    const names = agent.getGatewayToolCatalog().map((t) => t.name);
    expect(names).toContain('task_list');
    expect(names).toContain('file_read');
    expect(names).not.toContain('shell_execute');
    expect(names).not.toContain('view_image');
    expect(names).not.toContain('discover_tools');
    const denied = JSON.parse(await agent.invokeGatewayTool('shell_execute', { command: 'echo nope' }));
    expect(denied.status).toBe('denied');
  });
});
