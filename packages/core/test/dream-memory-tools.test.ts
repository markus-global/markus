/**
 * dream 回合 = **工具驱动**的记忆整理（方案 A）。
 *
 * 旧契约（已删除）：dream 回合 `allowedTools: new Set()`（工具全被剥夺）→ 模型只能吐一段
 * 「Respond with ONLY a JSON object」的文本 → 平台用 `response.match(/\{[\s\S]*\}/)` +
 * `JSON.parse` 把结构抠回来。那条通道的失败模式是**用载荷携带结构**：贪婪正则撞上模型在
 * 解释文字里夹的一个花括号，整轮作废（只留一条 warn）；反过来，模型在散文里写一段合法
 * JSON，平台就会照着删记忆。
 *
 * 新契约（本文件锁的就是它）：
 *  1. dream 回合交给 LLM 的工具集**恰好**是 7 个 memory 工具 —— 断言的是真实装配链上真正
 *     发给 LLM 的 `tools`（`AgentManager` 注册工具 → `handleMessage` 归一 → `router.chat`），
 *     不是源码文本；
 *  2. 模型只回文本（没有任何工具调用）时，dream 不崩、**不改动记忆** —— 这条对旧实现是红的
 *     （散文里那段 `{"remove":[...]}` 会被贪婪正则抠出来并被真的执行）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventBus } from '../src/events.js';
import { RoleLoader } from '../src/role-loader.js';
import { AgentManager } from '../src/agent-manager.js';
import { DREAM_MEMORY_TOOLS } from '../src/agent.js';
import type { LLMRouter } from '../src/llm/router.js';
import type { Agent } from '../src/agent.js';
import type { MemoryEntry } from '../src/memory/store.js';

/** 锁死的白名单，**字面写在测试里**：实现里改一个字，这里就要同时改（否则红）。 */
const EXPECTED_DREAM_TOOLS = [
  'memory_delete',
  'memory_list',
  'memory_organize',
  'memory_search',
  'memory_stats',
  'memory_update',
  'memory_update_longterm',
];

let dataDir: string;
let rolesDir: string;
let roleLoader: RoleLoader;
/** 本轮 dream 真正发出去的 LLM 请求（chat 或 chatStream，两条路都收）。 */
let requests: Array<Record<string, unknown>>;
/**
 * 本轮 dream 真正发出的 LLM 请求总数。
 *
 * 为什么不用 `requests.length`：无上限的回合每一轮都会把整段消息历史带进请求，全量留存是
 * O(n²) 内存，实测会把测试进程撑崩（Worker exited unexpectedly）。所以只留前几次的完整请求体
 * 供既有断言使用，总数单独计数。
 */
let requestCount: number;
let reply: () => string;
/** 非空时，mock 模型每一轮都要求调工具（用来把回合的工具循环逼到上限）。 */
let toolReply: (() => unknown[] | null) | null;

function makeMockRouter(): LLMRouter {
  requests = [];
  requestCount = 0;
  const record = (req: unknown) => {
    requestCount++;
    if (requests.length < 5) requests.push(req as Record<string, unknown>);
  };
  return {
    defaultProviderName: 'anthropic',
    chat: vi.fn(async (req: unknown) => {
      record(req);
      const toolCalls = toolReply?.() ?? null;
      return {
        content: reply(),
        finishReason: toolCalls ? 'tool_use' : 'end_turn',
        toolCalls,
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    }),
    chatStream: vi.fn(async function* (req: unknown) {
      record(req);
      yield { type: 'done', content: reply(), finishReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    }),
    resolveModalityCandidates: vi.fn(() => []),
    listProviders: vi.fn(() => ['anthropic']),
    getProvider: vi.fn(),
    getDefaultProvider: vi.fn(() => 'anthropic'),
    getActiveModelName: vi.fn(() => 'claude-test'),
    getActiveModelContextWindow: vi.fn(() => 200000),
    getActiveModelMaxOutput: vi.fn(() => 8000),
    getModelContextWindow: vi.fn(() => 200000),
    getModelMaxOutput: vi.fn(() => 8000),
    getModelCost: vi.fn(),
    isCompactionSupported: vi.fn(() => true),
    modelSupportsVision: vi.fn(() => false),
    ensureMarkusCatalogLoaded: vi.fn(async () => {}),
  } as unknown as LLMRouter;
}

async function makeAgentWithEntries(entries: MemoryEntry[]): Promise<Agent> {
  const manager = new AgentManager({
    llmRouter: makeMockRouter(),
    roleLoader,
    dataDir,
    eventBus: new EventBus(),
  });
  const agent = await manager.createAgent({ name: 'Dreamer', roleName: 'developer', orgId: 'org_x', tools: [] });
  for (const entry of entries) agent.getMemory().addEntry(entry);
  return agent;
}

function seedEntries(n: number): MemoryEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `mem_${i}`,
    timestamp: new Date().toISOString(),
    type: 'note' as const,
    content: `Deployment observation number ${i} with unique context`,
    metadata: { tags: ['insight', 'deploy'] },
  }));
}

/** dream 的唯一执行点（`consolidateMemory` 的守卫/信号量/窗口键另测，这里只要那段 prompt+回合）。 */
async function runDream(agent: Agent, entries: MemoryEntry[]): Promise<void> {
  await (agent as unknown as { dreamConsolidateMemory: (e: MemoryEntry[]) => Promise<void> })
    .dreamConsolidateMemory(entries);
}

function toolNamesOf(req: Record<string, unknown> | undefined): string[] {
  const tools = req?.['tools'];
  if (!Array.isArray(tools)) return [];
  return tools.map(t => String((t as { name?: unknown }).name));
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'markus-dream-tools-'));
  rolesDir = mkdtempSync(join(tmpdir(), 'markus-dream-roles-'));
  roleLoader = new RoleLoader([rolesDir]);
  const roleDir = join(rolesDir, 'developer');
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(join(roleDir, 'ROLE.md'), '# Developer\nWrites code.');
  reply = () => 'Nothing needed consolidation.';
  toolReply = null;
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(rolesDir, { recursive: true, force: true });
});

describe('dream 回合的工具集（真实装配链）', () => {
  it('交给 LLM 的工具恰好是那 7 个 memory 工具，不多不少', async () => {
    const entries = seedEntries(8);
    const agent = await makeAgentWithEntries(entries);

    await runDream(agent, entries);

    // 前提：dream 真的打了 LLM（否则下面的断言会因为“没请求”而空过）。
    expect(requests.length).toBeGreaterThan(0);
    const names = toolNamesOf(requests[requests.length - 1]).sort();

    expect(names).toEqual([...EXPECTED_DREAM_TOOLS].sort());
    expect(new Set(DREAM_MEMORY_TOOLS)).toEqual(new Set(EXPECTED_DREAM_TOOLS));
    // 排除项是判据的一部分，单独钉一次：dream 的职责是整理既有记忆，不新增观察。
    expect(names).not.toContain('memory_save');
    expect(names).not.toContain('memory_curate');
  });

  it('prompt 不再要求 JSON 载荷，而是让模型用工具整理', async () => {
    const entries = seedEntries(4);
    const agent = await makeAgentWithEntries(entries);

    await runDream(agent, entries);

    const req = requests[requests.length - 1];
    const text = JSON.stringify(req?.['messages'] ?? '');
    expect(text).toContain('[MEMORY CONSOLIDATION');
    expect(text).not.toContain('Respond with ONLY a JSON object');
    // 输入材料（观察清单 / curated 预览）必须还在。
    expect(text).toContain('mem_0');
    // 判断标准必须还在（保守 / 保留全部独有信息 / 3+ 条同一模式）。
    expect(text).toContain('conservative');
    expect(text).toContain('3+');
  });
});

describe('模型只回文本时 dream 不改动记忆', () => {
  it('散文里夹一段合法 JSON（旧实现的贪婪正则陷阱）不得删任何观察', async () => {
    const entries = seedEntries(6);
    const agent = await makeAgentWithEntries(entries);
    const before = agent.getMemory().getEntries().map(e => e.id).sort();
    // 旧实现会把这段抠出来 JSON.parse 成功 → 真的删掉 mem_0 / mem_1。
    reply = () => 'Done. I removed the redundant ones: {"remove":["mem_0","mem_1"]}. Nothing else changed.';

    await expect(runDream(agent, entries)).resolves.toBeUndefined();

    const after = agent.getMemory().getEntries().map(e => e.id).sort();
    expect(after).toEqual(before);
    // curated 段也一个字都没动（旧实现会照着散文里的那段 JSON 写进去）。
    expect(agent.getMemory().getLongTermSection('procedures')).toBeFalsy();
  });

  it('纯散文（无任何花括号）不崩，也不改记忆', async () => {
    const entries = seedEntries(3);
    const agent = await makeAgentWithEntries(entries);
    const before = agent.getMemory().getEntries().map(e => e.id).sort();
    reply = () => 'These entries all carry unique information, so I left them alone.';

    await expect(runDream(agent, entries)).resolves.toBeUndefined();

    expect(agent.getMemory().getEntries().map(e => e.id).sort()).toEqual(before);
  });

  it('没有任何工具调用时也不写 curated 段（旧实现会 addLongTermMemory）', async () => {
    const entries = seedEntries(5);
    const agent = await makeAgentWithEntries(entries);
    const beforeLongTerm = agent.getMemory().getLongTermMemory();
    reply = () => 'Promoted: {"promote":[{"sourceIds":["mem_0","mem_1","mem_2"],"section":"procedures","content":"Always test before deploy"}]}';

    await runDream(agent, entries);

    expect(agent.getMemory().getLongTermMemory()).toBe(beforeLongTerm);
    expect(agent.getMemory().getLongTermSection('procedures')).toBeFalsy();
  });
});

/**
 * dream 是**无人值守的内部回合**：改成工具驱动后它会真的跑工具循环，而交互回合的默认上限是
 * 200 次（`DEFAULT_MAX_TOOL_ITERATIONS`）。一次记忆整理烧不到那个量级，所以本回合必须自带
 * 一个远低于默认值的上限 —— 这是资源边界，不是替模型决定内容。
 *
 * 这条测试对旧实现是红的：没有上限时，模型只要一直要工具，回合就会一路跑到 200。
 */
describe('dream 回合的工具循环上限', () => {
  it('模型每一轮都要求调工具时，回合在上限处停下', async () => {
    const entries = seedEntries(3);
    const agent = await makeAgentWithEntries(entries);
    // 每轮换一个工具 + 换参数：避开「同一工具重复调用」类守卫，否则循环会被那个守卫
    // 提前停掉，这条测试就测不到上限本身。
    // 40 之后不再要工具：这是**测试进程的安全阀**，不是被测对象 —— 无上限时回合会一路跑到
    // 默认 200，每轮都把整段消息历史带进请求，实测把 worker 撑崩（Worker exited
    // unexpectedly）。40 远高于上限 25，所以它不会掩盖上限是否生效：有上限 → 25 停（绿），
    // 无上限 → 41 停（红）。
    toolReply = () => {
      const n = requestCount;
      if (n > 40) return null;
      const names = ['memory_stats', 'memory_list', 'memory_search'];
      const name = names[n % names.length];
      return [{ id: `call_${n}`, name, arguments: { query: `probe-${n}` } }];
    };

    await runDream(agent, entries);

    expect(requestCount).toBeGreaterThan(1);
    expect(requestCount).toBeLessThanOrEqual(25 + 2);
  });
});
