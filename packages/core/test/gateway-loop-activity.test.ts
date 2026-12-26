/**
 * D3 / D4（PR #600 review）
 *
 * D3 — loopDetector 与 maxToolIterations 只看 native 调用；业务工具在 shell_execute
 * 内部 → 同一 `markus tool call` 可无限重复而不触发任何循环信号。修法：每次网关调用
 * 以 `gateway:<tool>` 记入 loopDetector 并立即判定；in-turn（被捕获回合上下文）时把
 * `[SYSTEM] Loop detected` 注入会话（模型下一轮可见），critical 置位交由工具循环的
 * 唯一检查点 `checkToolLoopGuard` 打断。
 *
 * D4 — tool_start/tool_end 只在 native 层发射，内层网关调用在台账不可见。修法：
 * 每次 in-turn 网关调用在当前活动里留一对轻量 tool_start / tool_end（工具名 +
 * durationMs，metadata.via='gateway'）。活动外的外部调用不伪造归属。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent, type AgentToolHandler } from '../src/agent.js';
import { createSessionWorkspace, sessionWorkspaceStore } from '../src/session-workspace.js';
import type { LLMRouter } from '../src/llm/router.js';
import { createBuiltinTools } from '../src/tools/builtin.js';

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

function makeAgent() {
  return new Agent({
    config: {
      id: 'cli-transport-agent', name: 'CLI transport agent', roleId: 'worker',
      llmConfig: { modelMode: 'custom', primary: 'test' }, createdAt: new Date().toISOString(),
    } as never,
    role: { id: 'test-role', name: 'Test Role', description: '', category: 'engineering', systemPrompt: '', defaultSkills: [], heartbeatChecklist: '', defaultPolicies: [], builtIn: false } as never,
    llmRouter: mockRouter(), dataDir: tempDir,
    tools: [...createBuiltinTools(), handler('task_list')],
  });
}

type InternalAgent = {
  memory: { createSession: (agentId: string, dbSessionId?: string) => { id: string }; getRecentMessages: (sessionId: string, limit: number) => Array<{ role: string; content: string }> };
  loopDetector: { record: (name: string, args: Record<string, unknown>, result: string) => void; getHistory: () => Array<{ name: string }> };
  executeToolInternal: (call: { id: string; name: string; arguments: Record<string, unknown> }, onOutput: undefined, sessionId: string) => Promise<string>;
  gatewayLoopCritical?: boolean;
  checkToolLoopGuard: (sessionId?: string) => boolean;
};

/** Run `fn` inside a simulated turn: a workspace + a live activity, captured via executeToolInternal. */
async function inTurn(agent: Agent, sessionId: string, fn: () => Promise<void>): Promise<void> {
  const a = agent as unknown as InternalAgent;
  const ws = createSessionWorkspace(1);
  ws.currentSessionId = sessionId;
  ws.currentActivity = {
    id: `act-${sessionId}`, type: 'task', label: 'turn', startedAt: new Date().toISOString(),
  } as never;
  const bridge: AgentToolHandler = {
    name: 'gw_bridge',
    description: 'bridge',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => {
      await fn();
      return JSON.stringify({ status: 'success' });
    },
  };
  agent.registerTool(bridge);
  await sessionWorkspaceStore.run(ws, () =>
    a.executeToolInternal({ id: 'bridge', name: 'gw_bridge', arguments: {} }, undefined, sessionId));
}

beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), 'markus-gateway-loop-')); });
afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('D3 — loop 守卫覆盖网关业务调用', () => {
  it('每次网关调用都以 gateway:<tool> 记入 loopDetector（不冒充 native 工具名）', async () => {
    const agent = makeAgent();
    await agent.invokeGatewayTool('task_list', { status: 'open' }, 'sess-x');
    const history = (agent as unknown as InternalAgent).loopDetector.getHistory();
    expect(history.map((h) => h.name)).toContain('gateway:task_list');
    expect(history.map((h) => h.name)).not.toContain('task_list');
  });

  it('同一网关调用重复 5 次：in-turn 会话注入一条 Loop detected 警告（去重）', async () => {
    const agent = makeAgent();
    const a = agent as unknown as InternalAgent;
    a.memory.createSession('cli-transport-agent', 'sess-loop');
    for (let i = 0; i < 5; i++) {
      await inTurn(agent, 'sess-loop', async () => {
        await agent.invokeGatewayTool('task_list', { status: 'open' }, 'sess-loop');
      });
    }
    const warnings = a.memory.getRecentMessages('sess-loop', 100)
      .filter((m) => m.role === 'user' && m.content.includes('[SYSTEM] Loop detected'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.content).toContain('gateway:task_list');
  });

  it('第 10 次重复触发 critical：置位交由工具循环检查点打断（并只消费一次）', async () => {
    const agent = makeAgent();
    const a = agent as unknown as InternalAgent;
    a.memory.createSession('cli-transport-agent', 'sess-crit');
    // 先捕获回合上下文，再重复同一调用 10 次
    await inTurn(agent, 'sess-crit', async () => {});
    for (let i = 0; i < 10; i++) {
      await agent.invokeGatewayTool('task_list', { status: 'open' }, 'sess-crit');
    }
    const warnings = a.memory.getRecentMessages('sess-crit', 100)
      .filter((m) => m.role === 'user' && m.content.includes('[SYSTEM] Loop detected'));
    // warning 一条 + critical 一条（severity 变化才再注入，不刷屏）
    expect(warnings).toHaveLength(2);
    expect(a.gatewayLoopCritical).toBe(true);

    // 模拟真实顺序：native 工具结果随后被记入 loopDetector（last = shell_execute，不重复）
    a.loopDetector.record('shell_execute', { command: 'markus tool call task_list' }, '{"ok":true}');
    expect(a.checkToolLoopGuard('sess-crit')).toBe(true);
    // 已消费：下一次同一不重复的 native 调用不再打断
    expect(a.checkToolLoopGuard('sess-crit')).toBe(false);
  });

  it('活动外的外部网关调用不注入会话告警（不属于任何回合）', async () => {
    const agent = makeAgent();
    const a = agent as unknown as InternalAgent;
    a.memory.createSession('cli-transport-agent', 'sess-ext');
    for (let i = 0; i < 6; i++) {
      await agent.invokeGatewayTool('task_list', { status: 'open' }, 'sess-ext');
    }
    const warnings = a.memory.getRecentMessages('sess-ext', 100)
      .filter((m) => m.content.includes('[SYSTEM] Loop detected'));
    expect(warnings).toHaveLength(0);
    expect(a.gatewayLoopCritical).toBe(false);
  });
});

describe('D4 — 网关调用的 activity 可见性', () => {
  it('in-turn 网关调用在所属活动里留一对 tool_start / tool_end（工具名 + durationMs）', async () => {
    const agent = makeAgent();
    agent.registerTool({
      ...handler('slow_tool'),
      execute: async () => {
        await new Promise((r) => setTimeout(r, 15));
        return JSON.stringify({ status: 'success' });
      },
    });
    const ws = createSessionWorkspace(1);
    ws.currentSessionId = 'sess-act';
    ws.currentActivity = {
      id: 'act-gw', type: 'task', label: 'turn', startedAt: new Date().toISOString(),
    } as never;
    const a = agent as unknown as InternalAgent;
    const bridge: AgentToolHandler = {
      name: 'gw_bridge', description: 'bridge', inputSchema: { type: 'object', properties: {} },
      execute: async () => agent.invokeGatewayTool('slow_tool', { x: 1 }, 'sess-act'),
    };
    agent.registerTool(bridge);
    await sessionWorkspaceStore.run(ws, () =>
      a.executeToolInternal({ id: 'b', name: 'gw_bridge', arguments: {} }, undefined, 'sess-act'));

    const logs = agent.getActivityLogs('act-gw');
    const start = logs.find((l) => l.type === 'tool_start' && l.content === 'slow_tool');
    const end = logs.find((l) => l.type === 'tool_end' && l.content === 'slow_tool');
    expect(start).toBeDefined();
    expect(end).toBeDefined();
    expect(start!.metadata).toMatchObject({ via: 'gateway', arguments: { x: 1 } });
    expect(end!.metadata).toMatchObject({ via: 'gateway', success: true });
    expect(Number(end!.metadata!['durationMs'])).toBeGreaterThanOrEqual(10);
  });

  it('无活动归属的外部调用不发 activity 条目', async () => {
    const agent = makeAgent();
    const spy = vi.spyOn(agent as unknown as { emitActivityLog: (...args: unknown[]) => void }, 'emitActivityLog');
    await agent.invokeGatewayTool('task_list', { status: 'open' }, 'external-only-session');
    const toolAware = spy.mock.calls.filter((c) => c[1] === 'tool_start' || c[1] === 'tool_end');
    expect(toolAware).toHaveLength(0);
  });
});
