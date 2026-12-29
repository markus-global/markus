import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  runSubagentLoop,
  createSubagentTool,
  createParallelSubagentTool,
  type SubagentContext,
} from '../src/tools/subagent.js';
import { ContextEngine } from '../src/context-engine.js';
import type { LLMRouter } from '../src/llm/router.js';
import type { AgentToolHandler } from '../src/agent.js';

let dataDir: string;

function makeMockRouter(responses: Array<{
  content: string;
  finishReason: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}>): LLMRouter {
  let callIndex = 0;
  return {
    chat: vi.fn(async () => {
      const r = responses[callIndex] ?? responses[responses.length - 1]!;
      callIndex++;
      return {
        content: r.content,
        finishReason: r.finishReason,
        toolCalls: r.toolCalls,
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    }),
    getModelContextWindow: vi.fn(() => 32000),
  } as unknown as LLMRouter;
}

function makeCtx(router: LLMRouter, tools: Map<string, AgentToolHandler>): SubagentContext {
  return {
    llmRouter: router,
    contextEngine: new ContextEngine(),
    getTools: () => tools,
    getProvider: () => 'test',
    agentId: 'agt_parent',
    offloadLargeResult: (_name, result) => result,
    dataDir,
    getProgressCallback: () => {
      const events: string[] = [];
      return (e) => { events.push(e.type); };
    },
  };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'markus-subagent-'));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('runSubagentLoop', () => {
  it('returns direct answer when LLM finishes without tools', async () => {
    const router = makeMockRouter([{ content: 'Analysis complete.', finishReason: 'end_turn' }]);
    const ctx = makeCtx(router, new Map());
    const result = await runSubagentLoop(ctx, 'Analyze the module');
    expect(result.status).toBe('completed');
    expect(result.output).toBe('Analysis complete.');
  });

  it('executes tool calls and returns final result', async () => {
    const echoTool: AgentToolHandler = {
      name: 'echo',
      description: 'Echo',
      inputSchema: { type: 'object', properties: {} },
      execute: async (args) => JSON.stringify({ echoed: args['text'] }),
    };
    const tools = new Map([['echo', echoTool]]);
    const router = makeMockRouter([
      {
        content: 'Calling echo',
        finishReason: 'tool_use',
        toolCalls: [{ id: 'tc1', name: 'echo', arguments: { text: 'hello' } }],
      },
      { content: 'Done: hello', finishReason: 'end_turn' },
    ]);
    const ctx = makeCtx(router, tools);
    const result = await runSubagentLoop(ctx, 'Echo hello');
    expect(result.status).toBe('completed');
    expect(result.output).toBe('Done: hello');
    expect(echoTool.execute).toBeDefined();
  });

  it('handles unknown tool and tool handler errors', async () => {
    const badTool: AgentToolHandler = {
      name: 'fail',
      description: 'Fails',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => { throw new Error('tool broke'); },
    };
    const tools = new Map([['fail', badTool]]);
    const router = makeMockRouter([
      {
        content: 'tools',
        finishReason: 'tool_use',
        toolCalls: [
          { id: 'tc1', name: 'missing', arguments: {} },
          { id: 'tc2', name: 'fail', arguments: {} },
        ],
      },
      { content: 'Recovered', finishReason: 'end_turn' },
    ]);
    const ctx = makeCtx(router, tools);
    const result = await runSubagentLoop(ctx, 'Run broken tools');
    expect(result.status).toBe('completed');
    expect(result.output).toBe('Recovered');
  });

  it('continues after max_tokens without tool calls', async () => {
    const router = makeMockRouter([
      { content: 'Partial output...', finishReason: 'max_tokens' },
      { content: 'Full answer now.', finishReason: 'end_turn' },
    ]);
    const ctx = makeCtx(router, new Map());
    const result = await runSubagentLoop(ctx, 'Long task');
    expect(result.status).toBe('completed');
    expect(result.output).toBe('Full answer now.');
  });

  it('stops at max iterations', async () => {
    const router = makeMockRouter([
      {
        content: 'loop',
        finishReason: 'tool_use',
        toolCalls: [{ id: 'tc1', name: 'echo', arguments: {} }],
      },
    ]);
    const echoTool: AgentToolHandler = {
      name: 'echo',
      description: 'Echo',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => '{"ok":true}',
    };
    const ctx = makeCtx(router, new Map([['echo', echoTool]]));
    const result = await runSubagentLoop(ctx, 'Loop forever', { maxIterations: 1 });
    // H6: hitting the iteration cap is explicit and never an empty success.
    expect(result.status).toBe('max_iterations');
    expect(result.output.trim().length).toBeGreaterThan(0);
  });

  it('retries on rate limit errors', async () => {
    let attempts = 0;
    const router = {
      chat: vi.fn(async () => {
        attempts++;
        if (attempts === 1) throw new Error('429 rate limit exceeded');
        return { content: 'After retry', finishReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      }),
      getModelContextWindow: vi.fn(() => 32000),
    } as unknown as LLMRouter;
    const ctx = makeCtx(router, new Map());
    const result = await runSubagentLoop(ctx, 'Retry me');
    expect(result.status).toBe('completed');
    expect(result.output).toBe('After retry');
    expect(attempts).toBe(2);
  });

  it('strips redacted thinking tags from output', async () => {
    const router = makeMockRouter([{
      content: '<think>secret chain</think>\nVisible result.',
      finishReason: 'end_turn',
    }]);
    const ctx = makeCtx(router, new Map());
    const result = await runSubagentLoop(ctx, 'Think task');
    expect(result.status).toBe('completed');
    expect(result.output).not.toContain('secret chain');
    expect(result.output).toContain('Visible result');
  });

  it('B4: stops early and marks the result when the shared aggregate budget is exhausted', async () => {
    // Always requests a tool → would loop forever without a budget/cap.
    const router = makeMockRouter([{
      content: 'loop',
      finishReason: 'tool_use',
      toolCalls: [{ id: 'tc1', name: 'echo', arguments: {} }],
    }]);
    const echoTool: AgentToolHandler = {
      name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} },
      execute: async () => '{"ok":true}',
    };
    const ctx = makeCtx(router, new Map([['echo', echoTool]]));
    // `sharedBudget` is the legacy alias for the aggregate circuit breaker.
    const sharedBudget = { remaining: 2 };
    const result = await runSubagentLoop(ctx, 'Loop forever', { maxIterations: 1000, sharedBudget });

    // Budget bounded the work: exactly `remaining` iterations consumed, then stop.
    expect(sharedBudget.remaining).toBe(0);
    // init chat + 2 iteration chats + 1 wrap-up chat (D3: a stopped child gets one final
    // NO-TOOL turn so the parent receives a report instead of a bare notice) = 4 total,
    // still bounded — never 1000.
    expect((router.chat as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(4);
    // H6: the shared pool is a breaker — its stop is explicit, never an empty success.
    expect(result.status).toBe('budget_exhausted');
    expect(result.aggregateCeilingReached).toBe(true);
    expect(result.output).toContain('incomplete');
    expect(result.output).toContain('aggregate iteration budget exhausted');
  });
});

describe('subagent tool wrappers', () => {
  it('spawn_subagent returns completed JSON', async () => {
    const router = makeMockRouter([{ content: 'Sub result', finishReason: 'end_turn' }]);
    const tool = createSubagentTool(makeCtx(router, new Map()));
    const raw = await tool.execute({ task: 'Do work' });
    const parsed = JSON.parse(raw);
    expect(parsed.status).toBe('completed');
    expect(parsed.result).toBe('Sub result');
  });

  it('spawn_subagent rejects empty task', async () => {
    const router = makeMockRouter([]);
    const tool = createSubagentTool(makeCtx(router, new Map()));
    const parsed = JSON.parse(await tool.execute({ task: '' }));
    expect(parsed.status).toBe('error');
  });

  it('spawn_subagents runs parallel tasks', async () => {
    const router = makeMockRouter([
      { content: 'A done', finishReason: 'end_turn' },
      { content: 'B done', finishReason: 'end_turn' },
    ]);
    const tool = createParallelSubagentTool(makeCtx(router, new Map()));
    const raw = await tool.execute({
      tasks: [
        { id: 'a', task: 'Task A' },
        { id: 'b', task: 'Task B' },
      ],
    });
    const parsed = JSON.parse(raw);
    expect(parsed.status).toBe('completed');
    expect(parsed.results).toHaveLength(2);
  });

  it('spawn_subagents tasks overlap in time (NOT serial A→B→C)', async () => {
    // Each child blocks ~200ms on its LLM call. If serial, total ≥400ms;
    // if parallel (Promise.allSettled), total ≈ max(200) ≈ one delay.
    const slowRouter: LLMRouter = {
      chat: vi.fn(async () => {
        await new Promise(r => setTimeout(r, 200));
        return { content: 'done', finishReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } };
      }),
      getModelContextWindow: vi.fn(() => 32000),
    } as unknown as LLMRouter;
    const tool = createParallelSubagentTool(makeCtx(slowRouter, new Map()));
    const start = Date.now();
    const parsed = JSON.parse(await tool.execute({
      tasks: [
        { id: 'a', task: 'Task A' },
        { id: 'b', task: 'Task B' },
        { id: 'c', task: 'Task C' },
      ],
    }));
    const elapsed = Date.now() - start;
    expect(parsed.status).toBe('completed');
    expect((slowRouter.chat as ReturnType<typeof vi.fn>).mock.calls.length).toBe(3);
    // 3 × 200ms done concurrently ≈ ~200-400ms, never ~600ms serial.
    expect(elapsed).toBeLessThan(500);
  });

  it('C7-B: a fan-out has NO shared pool — every child stops on its OWN finite budget', async () => {
    // Every child loops forever (always tool_use). Before C7-B the fan-out pre-allocated
    // `{ remaining: 100 }` and let siblings eat each other's rope; now each child owns a
    // finite, independent budget and stops itself.
    const router = makeMockRouter([{
      content: 'loop',
      finishReason: 'tool_use',
      toolCalls: [{ id: 'tc1', name: 'echo', arguments: {} }],
    }]);
    const echoTool: AgentToolHandler = {
      name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} },
      execute: async () => '{"ok":true}',
    };
    const tool = createParallelSubagentTool(makeCtx(router, new Map([['echo', echoTool]])));
    const parsed = JSON.parse(await tool.execute({
      tasks: [
        // Explicit per-child budget: the default was raised to 2000 (no cap by
        // default), so a 1000 hard cap would now bind first and report
        // `max_iterations` — this test pins the OWN-BUDGET semantics.
        { id: 'a', task: 'loop A', max_iterations: 1000, iteration_budget: 30 },
        { id: 'b', task: 'loop B', max_iterations: 1000, iteration_budget: 30 },
      ],
    }));
    expect(parsed.status).toBe('completed');
    for (const r of parsed.results as Array<{ status: string; budgetHit: string; iterations: number; budget: number }>) {
      // 自己的绳子，不是共享断路器。
      expect(r.status).toBe('budget_exhausted');
      expect(r.budgetHit).toBe('own');
      expect(r.iterations).toBe(r.budget);
    }
    // 断路器不再被当日程：结果里不再有共享池的读数。
    expect(parsed.budgetExceeded).toBeUndefined();
    expect(parsed.aggregateIterationBudget).toBeUndefined();
  });

  it('spawn_subagents rejects empty and oversized batches', async () => {
    const router = makeMockRouter([]);
    const tool = createParallelSubagentTool(makeCtx(router, new Map()));
    expect(JSON.parse(await tool.execute({ tasks: [] })).status).toBe('error');
    const tooMany = Array.from({ length: 12 }, (_, i) => ({ id: `t${i}`, task: 'x' }));
    expect(JSON.parse(await tool.execute({ tasks: tooMany })).status).toBe('error');
  });
});
