import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent, taskAsyncContext, type AgentToolHandler } from '../src/agent.js';
import { sessionWorkspaceStore } from '../src/session-workspace.js';
import type { LLMRouter } from '../src/llm/router.js';
import { createBuiltinTools } from '../src/tools/builtin.js';
import { InMemorySkillRegistry } from '../src/skills/registry.js';
import {
  issueAgentToolToken,
  resolveAgentToolToken,
  clearAgentToolTokens,
} from '../src/tools/agent-tool-gateway.js';

let tempDir: string;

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

function makeAgent(overrides: Record<string, unknown> = {}) {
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
    ...overrides,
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
});

describe('agent CLI tool transport', () => {
  it('keeps only native control tools and adds deferred native tools', () => {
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

  it('gateway lists work-context tools without an active task turn (explicit args + token)', () => {
    const agent = makeAgent();
    (agent as unknown as { activeScenario: string }).activeScenario = 'chat';
    agent.registerTool(handler('task_submit_review'));
    agent.registerTool(handler('task_note'));
    const names = agent.getGatewayToolCatalog().map((t) => t.name);
    expect(names).toContain('task_submit_review');
    expect(names).toContain('task_note');
  });

  it('invokes a task tool with an explicit arg and no captured turn context (external caller path)', async () => {
    const agent = makeAgent();
    (agent as unknown as { activeScenario: string }).activeScenario = 'chat';
    agent.registerTool(handler('task_note'));
    const result = JSON.parse(await agent.invokeGatewayTool('task_note', { task_id: 'tsk_explicit', note: 'from CLI' }, 'external-session'));
    expect(result.status).toBe('success');
  });

  it('gateway callbacks inherit task/session ALS context and task-scoped tools', async () => {
    const agent = makeAgent();
    const workspace = (agent as unknown as { workspace: () => { activeScenario: string; currentSessionId?: string } }).workspace();
    workspace.activeScenario = 'chat';
    workspace.currentSessionId = 'gw-session';

    const seen: Record<string, unknown> = {};
    const submission = { submitted: false };
    const inspect: AgentToolHandler = {
      ...handler('inspect_context'),
      execute: async (args) => {
        seen.injectedArgs = args;
        seen.taskId = agent.getCurrentTaskId();
        seen.requirementId = (agent as unknown as { getCurrentRequirementId: () => string | undefined }).getCurrentRequirementId();
        seen.workUnitRef = agent.turnWorkUnitRef();
        seen.sessionId = agent.getCurrentSessionId();
        taskAsyncContext.getStore()!.submission!.submitted = true;
        return JSON.stringify({ status: 'success' });
      },
    };
    const bridge: AgentToolHandler = {
      ...handler('bridge_context'),
      execute: async () => agent.invokeGatewayTool('inspect_context', {}, 'gw-session'),
    };
    const scopedTools = new Map<string, AgentToolHandler>([
      ['bridge_context', bridge],
      ['inspect_context', inspect],
    ]);

    await sessionWorkspaceStore.run(workspace, () => taskAsyncContext.run({
      taskId: 'tsk_ctx', requirementId: 'req_ctx', workUnitRef: 'task_tsk_ctx_r1', submission, tools: scopedTools,
    }, async () => {
      const out = await (agent as unknown as {
        executeToolInternal: (call: { id: string; name: string; arguments: Record<string, unknown> }, onOutput: undefined, sessionId: string) => Promise<string>;
      }).executeToolInternal({ id: 'bridge', name: 'bridge_context', arguments: {} }, undefined, 'gw-session');
      expect(JSON.parse(out).status).toBe('success');
    }));

    expect(seen).toMatchObject({
      taskId: 'tsk_ctx', requirementId: 'req_ctx', workUnitRef: 'task_tsk_ctx_r1', sessionId: 'gw-session',
    });
    expect(seen.injectedArgs).toMatchObject({
      _shellContextId: 'gw-session', _browserSessionId: 'gw-session', _terminalSessionId: 'gw-session',
    });
    expect(submission.submitted).toBe(true);
    expect(taskAsyncContext.getStore()).toBeUndefined();
  });

  it('gateway catalog and calls respect the per-agent profile tool allowlist', async () => {
    const agent = makeAgent();
    (agent.config as unknown as { profile: { toolWhitelist: string[] } }).profile = { toolWhitelist: ['task_list'] };
    const names = agent.getGatewayToolCatalog().map((t) => t.name);
    expect(names).toContain('task_list');
    expect(names).not.toContain('file_read');
    const denied = JSON.parse(await agent.invokeGatewayTool('file_read', { path: 'x' }, 'profile-session'));
    expect(denied.status).toBe('denied');
  });

  it('gateway skill use registers MCP tools and makes them callable via the CLI catalog', async () => {
    const registry = new InMemorySkillRegistry();
    registry.register({
      manifest: {
        name: 'demo-mcp-skill', version: '1.0.0', description: 'Demo MCP skill', author: 'test',
        category: 'productivity', instructions: 'Use the demo MCP tool.',
        mcpServers: { 'demo-mcp': { command: 'echo', args: ['demo'] } },
      },
    });
    const agent = makeAgent({ skillRegistry: registry });
    const mcpTool: AgentToolHandler = {
      ...handler('demo-mcp__search'),
      execute: async () => JSON.stringify({ results: [] }),
    };
    agent.setSkillMcpActivator(async () => [mcpTool]);

    expect(agent.getGatewayToolCatalog().map((t) => t.name)).not.toContain('demo-mcp__search');
    const used = JSON.parse(await agent.invokeGatewaySkill({ mode: 'activate', name: ['demo-mcp-skill'] }, 'mcp-session'));
    expect(used.available_tools).toContain('demo-mcp__search');
    expect(agent.getGatewayToolCatalog().map((t) => t.name)).toContain('demo-mcp__search');
    const described = agent.getGatewayToolCatalog().find((t) => t.name === 'demo-mcp__search');
    expect(described?.inputSchema).toBeDefined();
    const called = JSON.parse(await agent.invokeGatewayTool('demo-mcp__search', { q: 'x' }, 'mcp-session'));
    expect(called).toEqual({ results: [] });
  });

  it('gateway callbacks inherit the held-lock context of the calling tool turn', async () => {
    const agent = makeAgent();
    const workspace = (agent as unknown as { workspace: () => { activeScenario: string; currentSessionId?: string } }).workspace();
    workspace.activeScenario = 'chat';
    workspace.currentSessionId = 'gw-lock-session';

    let sawInspect = false;
    const inspect: AgentToolHandler = {
      ...handler('lock_inspect'),
      execute: async () => {
        sawInspect = true;
        return JSON.stringify({ status: 'success' });
      },
    };
    const bridge: AgentToolHandler = {
      ...handler('lock_bridge'),
      execute: async () => agent.invokeGatewayTool('lock_inspect', {}, 'gw-lock-session'),
    };
    agent.registerTool(inspect);
    agent.registerTool(bridge);

    const locks = (agent as unknown as {
      resourceLocks: { withLock: (req: { domain: string; sub: string }, fn: () => Promise<void>) => Promise<void> };
    }).resourceLocks;
    await sessionWorkspaceStore.run(workspace, () => locks.withLock({ domain: 'tool', sub: 'lock_inspect' }, async () => {
      const out = await (agent as unknown as {
        executeToolInternal: (call: { id: string; name: string; arguments: Record<string, unknown> }, onOutput: undefined, sessionId: string) => Promise<string>;
      }).executeToolInternal({ id: 'lock-bridge', name: 'lock_bridge', arguments: {} }, undefined, 'gw-lock-session');
      expect(JSON.parse(out).status).toBe('success');
    }));
    expect(sawInspect).toBe(true);
  });

  it('gateway catalog exposes business tools only and denies native control tools', async () => {
    const agent = makeAgent();
    (agent as unknown as { activeScenario: string }).activeScenario = 'chat';
    agent.registerTool(handler('mcp__demo'));
    const names = agent.getGatewayToolCatalog().map((t) => t.name);
    expect(names).toContain('task_list');
    expect(names).toContain('file_read');
    expect(names).toContain('mcp__demo');
    expect(names).not.toContain('shell_execute');
    expect(names).not.toContain('view_image');
    expect(names).not.toContain('discover_tools');
    const denied = JSON.parse(await agent.invokeGatewayTool('shell_execute', { command: 'echo nope' }));
    expect(denied.status).toBe('denied');
  });
});

describe('approval-gated tool through the gateway (V5)', () => {
  function approvalAgent() {
    const agent = makeAgent();
    (agent.config as unknown as { profile: { requireApprovalFor: string[] } }).profile = { requireApprovalFor: ['risky_tool'] };
    let executed = 0;
    agent.registerTool({
      ...handler('risky_tool'),
      execute: async (args) => {
        executed++;
        return JSON.stringify({ status: 'success', echo: args['x'] });
      },
    });
    return { agent, executed: () => executed };
  }

  it('blocks on the approval callback and runs the tool only after approval', async () => {
    const { agent, executed } = approvalAgent();
    const seen: Array<Record<string, unknown>> = [];
    let release!: (v: { approved: boolean; comment?: string }) => void;
    agent.setApprovalCallback(async (req) => {
      seen.push(req as unknown as Record<string, unknown>);
      return await new Promise((resolve) => { release = resolve; });
    });

    const pending = agent.invokeGatewayTool('risky_tool', { x: 1 }, 'gw-approval-session');
    await new Promise((r) => setTimeout(r, 20));
    // Blocked on the human: nothing executed yet, and the approval request
    // carries the gateway caller's session (routeable to the right chat).
    expect(executed()).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ toolName: 'risky_tool', toolArgs: { x: 1 }, sessionId: 'gw-approval-session' });

    release({ approved: true });
    const result = JSON.parse(await pending);
    expect(result).toMatchObject({ status: 'success', echo: 1 });
    expect(executed()).toBe(1);
  });

  it('a denied approval blocks execution entirely', async () => {
    const { agent, executed } = approvalAgent();
    agent.setApprovalCallback(async () => ({ approved: false, comment: 'not now' }));
    const result = JSON.parse(await agent.invokeGatewayTool('risky_tool', { x: 1 }, 'gw-approval-denied'));
    expect(result.status).toBe('denied');
    expect(String(result.error)).toContain('not now');
    expect(executed()).toBe(0);
  });

  it('a client that gave up does NOT cancel the server-side execution (orphaned result)', async () => {
    // Interaction with the CLI fetch timeout (T2, packages/cli): the timeout
    // only abandons the HTTP request — the gateway handler keeps awaiting the
    // approval callback, then executes the tool and discards the result (no
    // async approval-id resume protocol, docs/architecture/tool-system.md §1.4
    // Limits). Pin that the server side really does run to completion.
    const { agent, executed } = approvalAgent();
    let release!: (v: { approved: boolean; comment?: string }) => void;
    agent.setApprovalCallback(async () => await new Promise((resolve) => { release = resolve; }));

    const pending = agent.invokeGatewayTool('risky_tool', { x: 2 }, 'gw-timeout-session');
    await new Promise((r) => setTimeout(r, 20)); // "client timed out here" — the promise is untouched
    expect(executed()).toBe(0);
    release({ approved: true });
    const result = JSON.parse(await pending); // server still completes the call
    expect(result).toMatchObject({ status: 'success', echo: 2 });
    expect(executed()).toBe(1);
  });
});

describe('agent lifecycle revokes gateway tokens (D7)', () => {
  it('Agent.stop() revokes outstanding mkt_* tokens of that agent only', async () => {
    clearAgentToolTokens();
    try {
      const t1 = issueAgentToolToken('cli-transport-agent', 'sess-a');
      const t2 = issueAgentToolToken('cli-transport-agent');
      const other = issueAgentToolToken('someone-else', 'sess-c');
      const agent = makeAgent();
      await agent.stop();
      expect(resolveAgentToolToken(t1)).toBeUndefined();
      expect(resolveAgentToolToken(t2)).toBeUndefined();
      expect(resolveAgentToolToken(other)).toBeDefined();
    } finally {
      clearAgentToolTokens();
    }
  });
});
