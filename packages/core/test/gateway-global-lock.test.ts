/**
 * DEF-3 回归守卫：CLI 网关内 `'*'` 全局锁工具必须可用。
 *
 * 事故（2026-12-26 全量工具 checklist，dlv 报告 DEF-3）：process / hub_install /
 * package_install 登记 `GLOBAL_LOCK_DOMAIN`（`'*'`），而 CLI 网关调用**永远**嵌套在
 * `shell_execute` 的 `shell-session` 锁内 ⇒ 嵌套冲突检测直接拒绝 ⇒ 经网关 100%
 * 不可用（原生直调可用）。同一根因昨日也造成过「卡死」观感。
 *
 * 修法（降锁域，而非豁免嵌套检测）：三者并不真的「触及任意资源」——process 只动
 * 后台会话注册表（process-manager 的 sessions），hub/package_install 只动安装产物
 * ⇒ 降为专属域 `background-session` / `packages`：同类调用仍串行，与
 * shell-session / fs 不再互撞。
 *
 * 判据：①登记口径守卫（域漂移即红）；②链式探针（shell-session 锁存活期间经网关
 * 调 process，修复前红 = Lock nesting conflict）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent, type AgentToolHandler } from '../src/agent.js';
import { ResourceLockRegistry } from '../src/resource-locks.js';
import type { LLMRouter } from '../src/llm/router.js';
import { createBuiltinTools } from '../src/tools/builtin.js';

let tempDir: string;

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

function makeAgent(tools: AgentToolHandler[]): Agent {
  return new Agent({
    config: {
      id: 'gw-lock-agent', name: 'Gateway Lock Agent', roleId: 'worker',
      llmConfig: { modelMode: 'custom', primary: 'test' }, createdAt: new Date().toISOString(),
    } as never,
    role: { id: 'test-role', name: 'Test Role', description: '', category: 'engineering', systemPrompt: '', defaultSkills: [], heartbeatChecklist: '', defaultPolicies: [], builtIn: false } as never,
    llmRouter: mockRouter(), dataDir: tempDir, tools,
  });
}

beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), 'markus-gw-lock-')); });
afterEach(() => { rmSync(tempDir, { recursive: true, force: true }); });

describe("DEF-3 — 网关内全局锁工具（process / hub_install / package_install）", () => {
  it("登记口径：三工具不再取 '*'，降为专属域（域漂移守卫）", () => {
    const domains = (Agent as unknown as {
      resourceLocksFor: (tc: { name: string; arguments?: Record<string, unknown> }) => Array<{ domain: string; sub?: string }>;
    }).resourceLocksFor;
    expect(domains({ name: 'process', arguments: { action: 'list' } }))
      .toEqual([{ domain: 'background-session' }]);
    expect(domains({ name: 'hub_install', arguments: {} }))
      .toEqual([{ domain: 'packages' }]);
    expect(domains({ name: 'package_install', arguments: {} }))
      .toEqual([{ domain: 'packages' }]);
  });

  it('链式探针：shell-session 锁存活期间经网关调 process，不得报嵌套冲突', async () => {
    const agent = makeAgent(createBuiltinTools());
    const workspace = (agent as unknown as { workspace: () => { activeScenario: string; currentSessionId?: string } }).workspace();
    workspace.activeScenario = 'chat';
    workspace.currentSessionId = 'gw-chain-session';

    const registry = new ResourceLockRegistry();
    const ctx = (agent as unknown as {
      gatewayContextsBySession: Map<string, { workspace: unknown }>;
    }).gatewayContextsBySession;

    let gatewayResult = '';
    const done = new Promise<void>(res => {
      // setImmediate 在锁外登记 ⇒ 回调运行在「新鲜 ALS」上（模拟 HTTP handler 链）。
      setImmediate(() => {
        agent.invokeGatewayTool('process', { action: 'list' }, 'gw-chain-session')
          .then(r => { gatewayResult = r; res(); })
          .catch(e => { gatewayResult = String(e); res(); });
      });
    });

    await registry.withLock({ domain: 'shell-session', sub: 'agent:ctx:gw-chain-session' }, async () => {
      // 按 executeToolInternal 的真实登记路径：临界区内登记网关上下文。
      ctx.set('gw-chain-session', { workspace });
      await done; // 网关调用在锁存活期间发生
    });

    const parsed = JSON.parse(gatewayResult);
    expect(parsed.status, `网关调用失败：${gatewayResult.slice(0, 200)}`).toBe('success');
    expect(String(parsed.error ?? '')).not.toContain('Lock nesting conflict');
  });

  it('同类调用仍串行：background-session 域互斥语义保留', async () => {
    const registry = new ResourceLockRegistry();
    const order: string[] = [];
    let secondStarted = false;
    // 串行判据必须走**独立 ALS 链**（Promise.all 语义）：以 await 方式嵌套的
    // 第二次调用继承同一持锁上下文 ⇒ 可重入放行，测不出互斥。
    const first = registry.withLock({ domain: 'background-session' }, async () => {
      order.push('first-enter');
      await new Promise(r => setTimeout(r, 30));
    });
    const second = registry.withLock({ domain: 'background-session' }, async () => {
      secondStarted = true;
      order.push('second-enter');
    });
    await Promise.all([first, second]);
    expect(order).toEqual(['first-enter', 'second-enter']);
  });
});