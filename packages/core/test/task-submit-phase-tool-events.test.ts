/**
 * 回归：tsk_133c17e14181541c0898fc98（2026-12-26）
 *
 * Bug ①（根因）：提审提醒阶段执行的工具对日志流不可见。
 *
 * 事故形态（tsk_02cc4bef round1，真机取证）：
 *   - 主循环首个响应是纯文本（无工具调用）→ 直接 break 进 submit 提醒阶段；
 *   - 模型在提醒阶段干活（file_read / fix / test …）→ `runSubmitPhaseToolCalls`
 *     执行了工具、发了 audit、回灌了 memory，但**从不 emit tool_start/tool_end**；
 *   - 零产出守卫（TaskService.noteRunProgress）只数流内动作条目 → 这一轮被数成
 *     「0 条动作」→ 每个 run 都被判零产出 ⇒ 8 strikes ⇒ 2.5 分钟判 failed。
 *     （实测 task_logs：round1 = 0 条 tool 记录，round2 = 80 条。）
 *
 * 修法口径：与主循环同口径，在提醒阶段执行工具时 emit `tool_start` / `tool_end`
 * 到 onLog 流（→ task_logs / execution_stream）。
 *
 * 修复前本文件第一条用例必红（流内 0 条 tool_start）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Agent } from '../src/agent.js';
import type { LLMRouter } from '../src/llm/router.js';
import type { RoleTemplate } from '@markus/shared';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let tempDir: string;

const MOCK_ROLE: RoleTemplate = {
  id: 'test-role',
  name: 'Test Role',
  description: 'Role for submit-phase tool event tests',
  category: 'engineering',
  systemPrompt: 'You are a test agent.',
  defaultSkills: [],
  heartbeatChecklist: '',
  defaultPolicies: [],
  builtIn: false,
};

type TaskLogEntry = {
  seq: number;
  type: string;
  content: string;
  metadata?: unknown;
  persist: boolean;
};

function makeResponse(
  content: string,
  finishReason: string,
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
) {
  return {
    content,
    finishReason,
    toolCalls,
    usage: { inputTokens: 10, outputTokens: 5 },
  };
}

function makeMockRouter(
  streamFn: (...args: unknown[]) => Promise<unknown>,
): LLMRouter {
  return {
    chat: vi.fn(async () => makeResponse('ok', 'end_turn')),
    chatStream: vi.fn(streamFn),
    getActiveModelContextWindow: () => 200000,
    getActiveModelName: () => 'test-model',
    getActiveModelMaxOutput: () => 8000,
    getModelContextWindow: () => 200000,
    getModelMaxOutput: () => 8000,
    getModelCost: () => undefined,
    isCompactionSupported: () => true,
    modelSupportsVision: () => false,
    listProviders: () => ['test'],
    getProvider: () => undefined,
    getDefaultProvider: () => 'test',
    defaultProviderName: 'test',
    resolveModalityCandidates: vi.fn(() => []),
  } as unknown as LLMRouter;
}

function makeAgent(router: LLMRouter): Agent {
  return new Agent({
    config: {
      id: 'agt_submit_phase_test',
      name: 'Submit Phase Test Agent',
      roleId: 'worker',
      llmConfig: { modelMode: 'custom', primary: 'test' },
      createdAt: new Date().toISOString(),
    } as never,
    role: MOCK_ROLE,
    llmRouter: router,
    dataDir: tempDir,
  });
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-submit-phase-tools-'));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('submit reminder phase — tool events reach the log stream', () => {
  it('emits tool_start/tool_end for a tool executed in the submit reminder phase', async () => {
    let streamCalls = 0;
    const router = makeMockRouter(async (_req: unknown, onEvent?: (e: Record<string, unknown>) => void) => {
      streamCalls += 1;
      if (streamCalls === 1) {
        // 主循环首个响应 = 纯文本、无工具调用 → 直接 break 进 submit 提醒阶段。
        onEvent?.({ type: 'text_delta', text: 'Working...' });
        return makeResponse('Finished without submitting review.', 'end_turn');
      }
      if (streamCalls === 2) {
        // 提醒阶段第 1 回合：模型继续干活（工具调用）。
        return makeResponse('Let me note progress first.', 'tool_use', [{
          id: 'tc_submit_phase_note',
          name: 'task_note',
          arguments: { task_id: 'task_submit_phase', note: 'worked in reminder phase' },
        }]);
      }
      // 提醒阶段第 2 回合：模型收尾（不提交）→ 提醒循环退出。
      return makeResponse('Done for now.', 'end_turn');
    });
    const agent = makeAgent(router);
    agent.registerTool({
      name: 'task_note',
      description: 'note',
      inputSchema: { type: 'object', properties: { task_id: { type: 'string' }, note: { type: 'string' } } },
      execute: async () => JSON.stringify({ status: 'ok' }),
    });

    const logs: TaskLogEntry[] = [];
    // 活动日志（activity 维度）同样必须看到工具活动：totalTools 不再恒 0。
    const activityLogs: Array<{ type: string; content: string }> = [];
    let activityTotalTools: number | undefined;
    agent.setActivityCallbacks({
      onLog: (d) => activityLogs.push({ type: d.type, content: d.content }),
      onEnd: (_id, summary) => { activityTotalTools = summary.totalTools; },
    });
    await agent.executeTask('task_submit_phase', 'Do the work', (entry) => {
      logs.push(entry as TaskLogEntry);
    }, undefined, undefined, 1);

    // 前提确认：确实走了提醒阶段（>=2 次流式请求，且第 1 次是纯文本）。
    expect(streamCalls).toBeGreaterThanOrEqual(2);

    const toolStarts = logs.filter(l => l.type === 'tool_start');
    const toolEnds = logs.filter(l => l.type === 'tool_end');

    expect(toolStarts.length, '提醒阶段执行的工具必须 emit tool_start 到流内').toBeGreaterThanOrEqual(1);
    expect(toolEnds.length, '提醒阶段执行的工具必须 emit tool_end 到流内').toBeGreaterThanOrEqual(1);

    const start = toolStarts.find(l => l.content === 'task_note');
    expect(start, 'tool_start 的 content = 工具名').toBeDefined();
    expect((start!.metadata as { arguments?: unknown })?.arguments).toEqual({
      task_id: 'task_submit_phase',
      note: 'worked in reminder phase',
    });

    const end = toolEnds.find(l => l.content === 'task_note');
    expect(end).toBeDefined();
    const meta = end!.metadata as {
      success?: boolean;
      durationMs?: number;
      result?: string;
    };
    expect(meta.success).toBe(true);
    expect(typeof meta.durationMs).toBe('number');
    expect(String(meta.result)).toContain('ok');

    // 零产出守卫的口径（noteRunProgress）：非 status/text 的条目才算动作。
    const actionEntries = logs.filter(l => l.type !== 'status' && l.type !== 'text');
    expect(actionEntries.length, '流内必须有动作条目，零产出守卫才不会误判').toBeGreaterThan(0);

    // 活动日志同口径：activity 详情能看到这次工具活动（totalTools 不再恒 0）。
    expect(activityLogs.some(l => l.type === 'tool_start' && l.content === 'task_note')).toBe(true);
    expect(activityTotalTools, 'activity totalTools 必须数到提醒阶段的工具').toBeGreaterThanOrEqual(1);
  });

  it('emits tool_end with success:false when a submit-phase tool fails', async () => {
    let streamCalls = 0;
    const router = makeMockRouter(async () => {
      streamCalls += 1;
      if (streamCalls === 1) return makeResponse('Text only.', 'end_turn');
      if (streamCalls === 2) {
        return makeResponse('Calling a failing tool.', 'tool_use', [{
          id: 'tc_submit_phase_boom',
          name: 'boom_tool',
          arguments: { x: 1 },
        }]);
      }
      return makeResponse('Done.', 'end_turn');
    });
    const agent = makeAgent(router);
    agent.registerTool({
      name: 'boom_tool',
      description: 'throws',
      inputSchema: { type: 'object', properties: { x: { type: 'number' } } },
      execute: async () => { throw new Error('boom in reminder phase'); },
    });

    const logs: TaskLogEntry[] = [];
    await agent.executeTask('task_submit_phase_err', 'Fail the tool', (entry) => {
      logs.push(entry as TaskLogEntry);
    }, undefined, undefined, 1);

    // 工具执行失败（executeTool 把抛出的错误收敛成错误结果）也必须 emit tool_end。
    const end = logs.find(l => l.type === 'tool_end' && l.content === 'boom_tool');
    expect(end, '失败路径也必须 emit tool_end').toBeDefined();
    const meta = end!.metadata as { success?: boolean; result?: string; error?: string };
    expect(meta.success).toBe(false);
    expect(`${String(meta.result ?? '')}${String(meta.error ?? '')}`).toContain('boom in reminder phase');
  });

  it('emits tool_end with success:false when the tool call rejects outright', async () => {
    let streamCalls = 0;
    const router = makeMockRouter(async () => {
      streamCalls += 1;
      if (streamCalls === 1) return makeResponse('Text only.', 'end_turn');
      if (streamCalls === 2) {
        return makeResponse('Calling a tool that rejects.', 'tool_use', [{
          id: 'tc_submit_phase_reject',
          name: 'reject_tool',
          arguments: {},
        }]);
      }
      return makeResponse('Done.', 'end_turn');
    });
    const agent = makeAgent(router);
    agent.registerTool({
      name: 'reject_tool',
      description: 'rejects',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => JSON.stringify({ status: 'success' }),
    });
    // 主循环没有工具调用 → 第一次 executeTool 就发生在提醒阶段：
    // 让它直接 reject，走 runSubmitPhaseToolCalls 的 catch 分支。
    const execSpy = vi.spyOn(agent as unknown as { executeTool: (...a: unknown[]) => Promise<string> }, 'executeTool');
    execSpy.mockRejectedValueOnce(new Error('boom in reminder phase'));

    const logs: TaskLogEntry[] = [];
    await agent.executeTask('task_submit_phase_reject', 'Reject the tool', (entry) => {
      logs.push(entry as TaskLogEntry);
    }, undefined, undefined, 1);

    const end = logs.find(l => l.type === 'tool_end' && l.content === 'reject_tool');
    expect(end, '工具调用直接 reject 时也必须 emit tool_end').toBeDefined();
    const meta = end!.metadata as { success?: boolean; error?: string };
    expect(meta.success).toBe(false);
    expect(String(meta.error)).toContain('boom in reminder phase');
  });
});
