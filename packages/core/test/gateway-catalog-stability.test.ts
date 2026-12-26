/**
 * D2（PR #600 review）— Business Tool Catalog 字节稳定守卫 + prompt↔CLI parity 关系。
 *
 * catalog 进 system prompt 的 STABLE 前缀（context-engine `## Business Tool Catalog`，
 * cache breakpoint 段）。逐回合从活注册表计算 → skill/MCP 激活、task-scoped tools、
 * per-turn allowedTools 任何一处变化都会重写整个前缀 —— 正是 CLU-only 工具面要消灭的机制。
 *
 * 结论（冻结）：catalog 是 **per-agent 冻结快照** —— 首次构建时从 agent 自身注册表
 * 取一次（只做静态过滤：native/retired 排除 + profile 白名单/黑名单），此后不再重算。
 * `markus tool list` 仍是 live 会话视图（权威）；两者不是同一集合，见 docs/architecture/
 * tool-system.md §1.4 Limits（parity 声明已按事实降级）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent, taskAsyncContext, type AgentToolHandler } from '../src/agent.js';
import { createSessionWorkspace, sessionWorkspaceStore } from '../src/session-workspace.js';
import { ContextEngine } from '../src/context-engine.js';
import type { LLMRouter } from '../src/llm/router.js';
import { createBuiltinTools } from '../src/tools/builtin.js';
import type { RoleTemplate } from '@markus/shared';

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
      handler('task_list'), handler('memory_search'), handler('file_read'),
    ],
    ...overrides,
  });
}

function makeRole(): RoleTemplate {
  return {
    id: 'test-role', name: 'Engineer', description: 'A test engineer', category: 'engineering',
    systemPrompt: 'You are a test engineer.', defaultSkills: [], heartbeatChecklist: '',
    defaultPolicies: [], builtIn: false,
  };
}

function makeMockMemory() {
  return {
    getMemoryPath: () => '/tmp/test-memory.md',
    readMemory: () => '',
    getLongTermMemory: () => '',
    getLongTermMemoryExcluding: () => '',
    getLongTermSection: () => '',
    addEntry: vi.fn(),
    getEntries: () => [],
    getEntriesByTag: () => [],
    search: () => [],
    listEntries: () => [],
    searchEntries: () => Promise.resolve([]),
    removeEntries: () => 0,
    replaceEntries: vi.fn(),
    removeEntriesByTag: () => 0,
    addLongTermMemory: vi.fn(),
    getSession: () => undefined,
    listSessions: () => [],
    getLatestSession: () => undefined,
    getLatestMainSession: () => undefined,
    createSession: () => ({ id: 'test-session', agentId: 'test', createdAt: new Date().toISOString() }),
    getOrCreateSession: () => ({ id: 'test-session', agentId: 'test', createdAt: new Date().toISOString() }),
    appendMessage: vi.fn(),
    getRecentMessages: () => [],
    getSessionMessages: () => [],
    compactSession: () => ({ summary: '', flushedCount: 0 }),
    summarizeAndTruncate: () => [],
    writeDailyLog: vi.fn(),
    getDailyLog: () => '',
    getRecentDailyLogs: () => '',
  };
}

beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), 'markus-catalog-stability-')); });
afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('D2 — Business Tool Catalog 字节稳定（冻结快照）', () => {
  it('注册表不变 ⇒ 提示词 stable 段与 catalog 字节不变（缓存守卫）', async () => {
    const agent = makeAgent();
    const engine = new ContextEngine();
    const build = () => engine.buildSystemPrompt({
      agentId: 'cli-transport-agent',
      agentName: 'CLI transport agent',
      role: makeRole(),
      memory: makeMockMemory() as never,
      scenario: 'chat',
      availableTools: agent.getGatewayToolCatalogForPrompt(),
    });

    const first = await build();
    const second = await build();

    // 整个 system 文本（stable 段的拼接）字节相同 = 前缀缓存 key 不变。
    expect(second.text).toBe(first.text);
    const stable = first.segments.filter((s) => s.cacheBreakpoint).map((s) => s.content).join('\n');
    expect(stable).toContain('## Business Tool Catalog');
    expect(stable).toContain('`task_list`');
    // 两次构建的 catalog 本身逐字节相同（同一快照对象）。
    expect(JSON.stringify(agent.getGatewayToolCatalogForPrompt())).toBe(
      JSON.stringify(agent.getGatewayToolCatalogForPrompt()),
    );
  });

  it('per-turn allowedTools / task-scoped tools 不改写 prompt catalog', () => {
    const agent = makeAgent();
    const before = JSON.stringify(agent.getGatewayToolCatalogForPrompt());

    const ws = createSessionWorkspace(1);
    ws.gatewayTurnAllowedTools = ['task_list'];
    ws.currentSessionId = 'sess-restricted';

    // 一个 per-turn allowedTools 受限回合 + 一套 task-scoped 工具（只含 1 个工具）
    const scopedTools = new Map<string, AgentToolHandler>([['task_list', handler('task_list')]]);
    const duringTurn = sessionWorkspaceStore.run(ws, () =>
      taskAsyncContext.run({ taskId: 'tsk_d2', tools: scopedTools }, () =>
        JSON.stringify(agent.getGatewayToolCatalogForPrompt()),
      ));

    // 提示词 catalog 冻结：不受 per-turn 闸门与任务级工具集影响。
    expect(duringTurn).toBe(before);
    // 同一时刻 CLI 的 live list 是窄的（per-turn allowedTools 生效）—— 两者本就不同集合（文档事实）。
    const cliNames = sessionWorkspaceStore.run(ws, () =>
      agent.getGatewayToolCatalog('sess-restricted').map((t) => t.name));
    expect(cliNames).toEqual(['task_list']);
  });

  it('首建后注册新工具（skill/MCP 迟到注册）不改写 prompt catalog，但 CLI list 立即可见', () => {
    const agent = makeAgent();
    const before = agent.getGatewayToolCatalogForPrompt();
    const beforeBytes = JSON.stringify(before);

    agent.registerTool(handler('late_mcp__search'));

    const after = agent.getGatewayToolCatalogForPrompt();
    expect(JSON.stringify(after)).toBe(beforeBytes);
    expect(after.map((t) => t.name)).not.toContain('late_mcp__search');
    // live 视图（markus tool list 的权威口径）立刻包含它
    expect(agent.getGatewayToolCatalog().map((t) => t.name)).toContain('late_mcp__search');
  });

  it('parity：普通任务回合（无 allowedTools / 无 task-scoped tools）prompt catalog 与 CLI list 集合一致', () => {
    const agent = makeAgent();
    const promptNames = agent.getGatewayToolCatalogForPrompt().map((t) => t.name).sort();
    const cliNames = taskAsyncContext.run({ taskId: 'tsk_parity' }, () =>
      agent.getGatewayToolCatalog('sess-parity').map((t) => t.name).sort());
    expect(cliNames).toEqual(promptNames);
  });

  it('文档事实：prompt 列出的工具仍可被 live 闸门拒绝（catalog 不是授权）', async () => {
    const agent = makeAgent();
    const ws = createSessionWorkspace(1);
    ws.gatewayTurnAllowedTools = ['task_list'];
    // prompt catalog 里列有 memory_search（冻结基线）
    expect(agent.getGatewayToolCatalogForPrompt().map((t) => t.name)).toContain('memory_search');
    const result = await sessionWorkspaceStore.run(ws, () =>
      agent.invokeGatewayTool('memory_search', { query: 'x' }, undefined));
    expect(JSON.parse(result).status).toBe('denied');
  });
});
