/**
 * D6 回归守卫：`gatewayContextsBySession` 必须按 LRU 驱逐，而不是插入序 FIFO。
 *
 * 事故（PR #600 review issuecomment-8092064586 · D6）：原实现是
 *   `while (size > 128) delete firstKey` —— 插入序 FIFO。一个长期存活、此刻正热的
 *   会话只要比 128 个后来者老，就会被一次冷插入挤掉它捕获的 workspace / task /
 *   mailbox / heldLocks 上下文，网关回调随即失去上下文。
 *
 * 判据（现在）：读（网关调用 `runInGatewaySessionContext`）与写（`executeToolInternal`
 * 登记）都把该会话移动到「最近使用」端；容量上限 128 不变，被驱逐的必须是**最久未用**的。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent, type AgentToolHandler } from '../src/agent.js';
import type { LLMRouter } from '../src/llm/router.js';

let tempDir: string;
const CAP = 128;

function mockRouter(): LLMRouter {
  return {
    chat: vi.fn(), chatStream: vi.fn(),
    getActiveModelContextWindow: () => 200000, getActiveModelName: () => 'test-model',
    getActiveModelMaxOutput: () => 8000, getModelContextWindow: () => 200000,
    getModelMaxOutput: () => 8000, getModelCost: () => undefined,
    isCompactionSupported: () => true, modelSupportsVision: () => false,
    listProviders: () => ['test'], getProvider: () => undefined,
    getDefaultProvider: () => 'test', defaultProviderName: 'test',
    resolveModalityCandidates: vi.fn(() => []),
  } as unknown as LLMRouter;
}

function handler(name: string): AgentToolHandler {
  return {
    name,
    description: `${name} test tool`,
    inputSchema: { type: 'object', properties: {} },
    execute: async () => JSON.stringify({ status: 'success' }),
  };
}

function makeAgent(): Agent {
  const agent = new Agent({
    config: {
      id: 'gw-lru-agent', name: 'Gateway LRU Agent', roleId: 'worker',
      llmConfig: { modelMode: 'custom', primary: 'test' }, createdAt: new Date().toISOString(),
    } as never,
    role: { id: 'test-role', name: 'Test Role', description: '', category: 'engineering', systemPrompt: '', defaultSkills: [], heartbeatChecklist: '', defaultPolicies: [], builtIn: false } as never,
    llmRouter: mockRouter(), dataDir: tempDir, tools: [handler('noop')],
  });
  const ws = (agent as unknown as { workspace: () => { activeScenario: string; currentSessionId?: string } }).workspace();
  ws.activeScenario = 'chat';
  ws.currentSessionId = 'gw-lru-agent';
  return agent;
}

/** One native tool call for `sessionId` — the write path that registers the gateway context. */
async function register(agent: Agent, sessionId: string): Promise<void> {
  await (agent as unknown as {
    executeToolInternal: (call: { id: string; name: string; arguments: Record<string, unknown> }, onOutput: undefined, sessionId: string) => Promise<string>;
  }).executeToolInternal({ id: `t-${sessionId}`, name: 'noop', arguments: {} }, undefined, sessionId);
}

function contexts(agent: Agent): Map<string, unknown> {
  return (agent as unknown as { gatewayContextsBySession: Map<string, unknown> }).gatewayContextsBySession;
}

beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), 'markus-gw-lru-')); });
afterEach(() => { rmSync(tempDir, { recursive: true, force: true }); });

describe('gatewayContextsBySession LRU eviction (D6)', () => {
  it('fills to the 128 cap and evicts the oldest inserted session when nothing is touched', async () => {
    const agent = makeAgent();
    for (let i = 0; i < CAP; i++) await register(agent, `sess_${i}`);
    expect(contexts(agent).size).toBe(CAP);
    await register(agent, 'sess_new');
    expect(contexts(agent).size).toBe(CAP);
    expect(contexts(agent).has('sess_0')).toBe(false);
    expect(contexts(agent).has('sess_new')).toBe(true);
  });

  it('a hot session touched by a gateway call (read) is NOT evicted by a cold insertion', async () => {
    const agent = makeAgent();
    for (let i = 0; i < CAP; i++) await register(agent, `sess_${i}`);
    // sess_0 is the oldest-inserted, but a live gateway call just used it.
    const out = JSON.parse(await agent.invokeGatewayTool('noop', {}, 'sess_0'));
    expect(out.status).toBe('success');
    await register(agent, 'sess_new');
    // FIFO would have evicted sess_0 here; LRU evicts sess_1 (least recently used).
    expect(contexts(agent).has('sess_0')).toBe(true);
    expect(contexts(agent).has('sess_1')).toBe(false);
    expect(contexts(agent).size).toBe(CAP);
  });

  it('a re-used session is touched on write (executeToolInternal) and survives eviction', async () => {
    const agent = makeAgent();
    for (let i = 0; i < CAP; i++) await register(agent, `sess_${i}`);
    await register(agent, 'sess_0'); // write-touch: moves sess_0 to the MRU end
    await register(agent, 'sess_new');
    expect(contexts(agent).has('sess_0')).toBe(true);
    expect(contexts(agent).has('sess_1')).toBe(false);
    expect(contexts(agent).size).toBe(CAP);
  });

  it('LRU order is maintained across repeated touches (second eviction also targets the LRU session)', async () => {
    const agent = makeAgent();
    for (let i = 0; i < CAP; i++) await register(agent, `sess_${i}`);
    await agent.invokeGatewayTool('noop', {}, 'sess_0'); // touch it
    await register(agent, 'sess_new');                    // evicts sess_1
    await register(agent, 'sess_new2');                   // evicts sess_2 (next LRU)
    expect(contexts(agent).has('sess_0')).toBe(true);
    expect(contexts(agent).has('sess_1')).toBe(false);
    expect(contexts(agent).has('sess_2')).toBe(false);
    expect(contexts(agent).size).toBe(CAP);
  });
});
