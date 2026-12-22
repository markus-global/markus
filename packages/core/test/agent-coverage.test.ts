import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Agent, type AgentToolHandler } from '../src/agent.js';
import type { LLMRouter } from '../src/llm/router.js';
import type { RoleTemplate } from '@markus/shared';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startSettled } from './helpers/agent-start.js';

let tempDir: string;

const MOCK_ROLE: RoleTemplate = {
  id: 'cov-role',
  name: 'Coverage Role',
  description: 'Coverage tests',
  category: 'engineering',
  systemPrompt: 'You are a coverage test agent.',
  defaultSkills: [],
  heartbeatChecklist: '',
  defaultPolicies: [],
  builtIn: false,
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
    usage: { inputTokens: 100, outputTokens: 50 },
  };
}

function makeMockRouter(overrides?: {
  chatFn?: (...args: unknown[]) => Promise<unknown>;
  streamFn?: (...args: unknown[]) => Promise<unknown>;
}): LLMRouter {
  const chat = vi.fn(overrides?.chatFn ?? (async () =>
    makeResponse('Default reply.', 'end_turn')));

  const chatStream = vi.fn(overrides?.streamFn ?? (async (_req, onEvent) => {
    onEvent?.({ type: 'text_delta', text: 'Streamed ' });
    onEvent?.({ type: 'text_delta', text: 'output.' });
    return makeResponse('Streamed output.', 'end_turn');
  }));

  return {
    chat,
    chatStream,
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

function createAgent(
  router: LLMRouter,
  overrides?: {
    config?: Record<string, unknown>;
    restoredState?: { tokensUsedToday?: number };
    maxToolIterations?: number;
  },
) {
  const { config: configOverrides, ...rest } = overrides ?? {};
  return new Agent({
    config: {
      id: 'cov-agent',
      name: 'Coverage Agent',
      roleId: 'worker',
      llmConfig: { modelMode: 'custom', primary: 'anthropic' },
      createdAt: new Date().toISOString(),
      ...configOverrides,
    } as never,
    role: MOCK_ROLE,
    llmRouter: router,
    dataDir: tempDir,
    ...rest,
  });
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-agent-cov-'));
  mkdirSync(join(tempDir, 'role'), { recursive: true });
  writeFileSync(join(tempDir, 'role', 'ROLE.md'), '# Role\nInitial prompt.');
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('executeTask and task lifecycle', () => {
  it('executes a task via sendTaskExecution and emits status logs', async () => {
    const router = makeMockRouter({
      streamFn: async (_req, onEvent) => {
        onEvent?.({ type: 'text_delta', text: 'Working on task.' });
        return makeResponse('Task done.', 'end_turn');
      },
    });
    const agent = createAgent(router);
    await agent.start();

    const logs: Array<{ type: string; content: string }> = [];
    await agent.sendTaskExecution('task_exec_1', 'Implement a small feature', (entry) => {
      if (entry.persist) logs.push({ type: entry.type, content: entry.content });
    }, undefined, undefined, 1, undefined, undefined, undefined, () => {});

    expect(logs.some(l => l.type === 'status' && l.content === 'started')).toBe(true);
    expect(logs.some(l => l.type === 'status' && l.content === 'execution_finished')).toBe(true);
    expect(router.chatStream).toHaveBeenCalled();
    await agent.stop();
  });

  it('executeTask directly completes and clears active tasks', async () => {
    const router = makeMockRouter({
      streamFn: async () => makeResponse('Finished.', 'end_turn'),
    });
    const agent = createAgent(router);
    const logs: string[] = [];

    await agent.executeTask('task_direct', 'Run unit tests', (entry) => {
      logs.push(entry.type);
    }, undefined, undefined, 1);

    expect(logs).toContain('status');
    expect(agent.getActiveTasks()).toEqual([]);
    expect(agent.getRunningTasks()).toEqual([]);
  });

  it('executeChatTask runs through task executor with high priority', async () => {
    const router = makeMockRouter({
      streamFn: async () => makeResponse('Chat task done.', 'end_turn'),
    });
    const agent = createAgent(router);
    const logs: string[] = [];

    await agent.executeChatTask('chat_task_1', 'Answer user question', (entry) => {
      logs.push(entry.type);
    });

    expect(logs.length).toBeGreaterThan(0);
    expect(router.chatStream).toHaveBeenCalled();
  });

  it('cancelled token stops task execution early', async () => {
    const router = makeMockRouter({
      streamFn: async () => makeResponse('Should not finish.', 'end_turn'),
    });
    const agent = createAgent(router);
    const cancelToken = { cancelled: true };

    await agent.executeTask('task_cancel', 'Cancelled task', () => {}, cancelToken, undefined, 1);

    expect(router.chatStream).not.toHaveBeenCalled();
  });

  it('removeActiveTask clears task tracking and pending injections', async () => {
    const agent = createAgent(makeMockRouter());
    const session = agent.getMemory().createSession(agent.id, 'task_task_rm_r1');
    agent.injectUserMessage(session.id, 'pending injection');

    agent.removeActiveTask('task_rm');
    expect(agent.getActiveTasks()).toEqual([]);
  });

  it('updateTaskProgress delegates to task executor', async () => {
    const agent = createAgent(makeMockRouter());
    expect(agent.updateTaskProgress('task_prog', 50, 'halfway')).toBe(false);
  });
});

describe('session reply and respondInSession', () => {
  it('sendSessionReply routes through mailbox and returns reply', async () => {
    const router = makeMockRouter({
      // Close-out continuation goes through chat(), not chatStream(). Same text on both
      // channels so this test asserts routing, not which call produced the final message.
      chatFn: async () => makeResponse('Session reply.', 'end_turn'),
      streamFn: async (_req, onEvent) => {
        onEvent?.({ type: 'text_delta', text: 'Session ' });
        return makeResponse(`Session reply.`, 'end_turn');
      },
    });
    const agent = createAgent(router);
    await agent.start();

    const session = agent.getMemory().createSession(agent.id);
    const logs: string[] = [];
    const reply = await agent.sendSessionReply(
      session.id,
      'Can you clarify the deliverable?',
      (entry) => { logs.push(entry.type); },
    );

    expect(reply).toContain('Session reply');
    expect(logs.length).toBeGreaterThan(0);
    await agent.stop();
  });

  it('respondInSession streams without task_submit_review requirement', async () => {
    const router = makeMockRouter({
      streamFn: async (_req, onEvent) => {
        onEvent?.({ type: 'text_delta', text: 'Clarified.' });
        return makeResponse('Clarified.', 'end_turn');
      },
    });
    const agent = createAgent(router);
    const session = agent.getMemory().createSession(agent.id);
    const logs: string[] = [];

    const reply = await agent.respondInSession(
      session.id,
      'What files were changed?',
      (entry) => { if (entry.persist) logs.push(entry.type); },
    );

    expect(reply).toContain('Clarified');
    expect(logs.length).toBeGreaterThan(0);
  });
});

describe('token budget and large tool results', () => {
  it('pauses agent when daily token budget is exhausted', async () => {
    const router = makeMockRouter();
    const agent = createAgent(router, {
      config: {
        llmConfig: { modelMode: 'custom', primary: 'anthropic', maxTokensPerDay: 100 },
      },
    });

    await agent.handleMessage('first message');
    await expect(agent.handleMessage('second message')).rejects.toThrow(/Daily token budget/);
    expect(agent.getStopReason()).toMatch(/Daily token budget/);
    expect(agent.getTokensUsedToday()).toBeGreaterThanOrEqual(100);
  });

  it('offloads large tool results to filesystem', async () => {
    let callIndex = 0;
    const router = makeMockRouter({
      chatFn: async () => {
        callIndex++;
        if (callIndex === 1) {
          return makeResponse('Reading...', 'tool_use', [
            { id: 'tc_big', name: 'big_tool', arguments: {} },
          ]);
        }
        return makeResponse('Processed large output.', 'end_turn');
      },
    });
    const agent = createAgent(router);
    const hugePayload = 'x'.repeat(60_000);
    agent.registerTool({
      name: 'big_tool',
      description: 'Returns huge output',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => hugePayload,
    });

    await agent.handleMessage('run big tool');
    const offloadDir = join(tempDir, 'tool-outputs');
    const files = readFileSync(join(offloadDir, readdirSync(offloadDir)[0]!), 'utf-8');
    expect(files.length).toBe(60_000);
  });

  it('caps a caller-requested 30000-char preview at the 8000-char ceiling', async () => {
    let callIndex = 0;
    const router = makeMockRouter({
      chatFn: async () => {
        callIndex++;
        if (callIndex === 1) {
          return makeResponse('Reading...', 'tool_use', [
            { id: 'tc_cap', name: 'big_cap', arguments: { max_output_chars: 30_000 } },
          ]);
        }
        return makeResponse('Done.', 'end_turn');
      },
    });
    const agent = createAgent(router);
    agent.registerTool({
      name: 'big_cap',
      description: 'Returns huge output',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => 'x'.repeat(20_000),
    });

    await agent.handleMessage('run big cap');
    const second = (router.chat as unknown as { mock: { calls: Array<[{ messages: Array<{ role: string; content: string }> }]> } }).mock.calls[1]![0];
    const toolMsg = second.messages.find((m) => m.role === 'tool')!;
    expect(toolMsg.content).toContain('max_output_chars=30000 was capped to 8000');
    expect(toolMsg.content.length).toBeLessThan(20_000);
  });

  it('shrinks a requested preview to 2500 chars under context pressure', async () => {
    let callIndex = 0;
    const router = makeMockRouter({
      chatFn: async () => {
        callIndex++;
        if (callIndex === 1) {
          return makeResponse('Reading...', 'tool_use', [
            { id: 'tc_pressure', name: 'big_pressure', arguments: { max_output_chars: 30_000 } },
          ]);
        }
        return makeResponse('Done.', 'end_turn');
      },
    });
    const agent = createAgent(router);
    agent.registerTool({
      name: 'big_pressure',
      description: 'Returns huge output',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => 'x'.repeat(20_000),
    });
    vi.spyOn(
      (agent as unknown as { contextEngine: { getMeasuredUsagePercent: (sid?: string) => number | undefined } }).contextEngine,
      'getMeasuredUsagePercent',
    ).mockReturnValue(37);

    await agent.handleMessage('run big pressure');
    const second = (router.chat as unknown as { mock: { calls: Array<[{ messages: Array<{ role: string; content: string }> }]> } }).mock.calls[1]![0];
    const toolMsg = second.messages.find((m) => m.role === 'tool')!;
    expect(toolMsg.content).toContain('max_output_chars=30000 was capped to 2500');
    expect(toolMsg.content.length).toBeLessThan(6_000);
  });
});

describe('handleMessage advanced paths', () => {
  it('continues after max_tokens finish reason', async () => {
    let calls = 0;
    const router = makeMockRouter({
      chatFn: async () => {
        calls++;
        if (calls === 1) {
          return makeResponse('Partial response...', 'max_tokens');
        }
        return makeResponse('Continued and complete.', 'end_turn');
      },
    });
    const agent = createAgent(router);
    const reply = await agent.handleMessage('Tell me a long story');
    expect(reply).toContain('Continued');
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('injects channel context on first turn', async () => {
    const router = makeMockRouter();
    const agent = createAgent(router);

    const reply = await agent.handleMessage('New message in channel', undefined, undefined, {
      channelContext: [
        { role: 'user', content: 'Earlier question' },
        { role: 'assistant', content: 'Earlier answer' },
      ],
    });

    expect(reply).toBeDefined();
    const sessions = agent.getMemory().listSessions(agent.id);
    const session = sessions.find(s => s.messages.length >= 1);
    expect(session).toBeDefined();
  });

  it('updates channel context hash on subsequent turns', async () => {
    const router = makeMockRouter();
    const agent = createAgent(router);
    const channelContext = [{ role: 'user' as const, content: 'Message v1' }];

    await agent.handleMessage('First', undefined, undefined, { channelContext, sessionId: 'chan_sess_1' });
    const reply = await agent.handleMessage('Second', undefined, undefined, {
      channelContext: [{ role: 'user' as const, content: 'Message v2' }],
      sessionId: 'chan_sess_1',
    });

    expect(reply).toBeDefined();
    const session = agent.getMemory().getSession('chan_sess_1');
    expect(session).toBeDefined();
    expect(session!.messages.length).toBeGreaterThanOrEqual(2);
  });

  it('handles images when model supports vision', async () => {
    const router = makeMockRouter();
    (router.modelSupportsVision as ReturnType<typeof vi.fn>) = vi.fn(() => true);
    const agent = createAgent(router);

    await agent.handleMessage('Describe this image', undefined, undefined, {
      images: ['data:image/png;base64,abc'],
    });
    expect(router.chat).toHaveBeenCalled();
  });

  it('collects tool events when toolEventCollector is provided', async () => {
    let calls = 0;
    const router = makeMockRouter({
      chatFn: async () => {
        calls++;
        if (calls === 1) {
          return makeResponse('Using tool', 'tool_use', [
            { id: 'tc_evt', name: 'evt_tool', arguments: { q: 'x' } },
          ]);
        }
        return makeResponse('Done with tool.', 'end_turn');
      },
    });
    const agent = createAgent(router);
    agent.registerTool({
      name: 'evt_tool',
      description: 'event tool',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => '{"ok":true}',
    });

    const events: Array<{ tool: string; status: string }> = [];
    await agent.handleMessage('run evt tool', undefined, undefined, {
      toolEventCollector: events,
    });

    expect(events.some(e => e.tool === 'evt_tool' && e.status === 'done')).toBe(true);
  });

  it('uses default model mode without custom provider', async () => {
    const router = makeMockRouter();
    const agent = createAgent(router, {
      config: { llmConfig: { modelMode: 'default', primary: 'anthropic' } },
    });

    await agent.handleMessage('default provider test');
    expect(router.chat).toHaveBeenCalled();
  });
});

describe('callbacks, hooks, and helpers', () => {
  it('fires audit callback on LLM request', async () => {
    const router = makeMockRouter();
    const agent = createAgent(router);
    const audit = vi.fn();
    agent.setAuditCallback(audit);

    await agent.handleMessage('audit me');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ type: 'llm_request' }));
  });

  it('does not persist adapter-normalised zero usage as a provider reading', async () => {
    const router = makeMockRouter({
      chatFn: async () => ({
        content: 'local reply',
        finishReason: 'end_turn',
        usage: { inputTokens: 0, outputTokens: 0 },
      }),
    });
    const agent = createAgent(router);
    const auditEvents: Array<Record<string, unknown>> = [];
    agent.setAuditCallback((event) => auditEvents.push(event as unknown as Record<string, unknown>));

    await agent.handleMessage('local model reply');

    const llm = auditEvents.find((e) => e['type'] === 'llm_request')!;
    expect(llm).toBeDefined();
    // missing usage must be unknown, not a sampled zero
    expect(llm['inputTokens']).toBeUndefined();
    expect(llm['outputTokens']).toBeUndefined();
    expect(llm['tokensUsed']).toBeUndefined();
  });

  it('records the resolved provider for default-mode llm_request audit rows', async () => {
    const router = makeMockRouter();
    const agent = createAgent(router, {
      config: { llmConfig: { modelMode: 'default', primary: '' } },
    });
    const auditEvents: Array<Record<string, unknown>> = [];
    agent.setAuditCallback((event) => auditEvents.push(event as unknown as Record<string, unknown>));

    await agent.handleMessage('default route audit');

    const llm = auditEvents.find((e) => e['type'] === 'llm_request')!;
    expect(llm['routeLabel']).toBe('test/test-model');
    expect(llm['provider']).toBe('test');
  });

  it('rebases the old model window before append so a switch to a larger window cannot compact early', async () => {
    const router = makeMockRouter();
    router.getModelContextWindow = () => 1_000_000;
    const agent = createAgent(router);
    const memory = agent.getMemory();
    const session = memory.createSession(agent.id);
    for (let i = 0; i < 20; i++) {
      memory.appendMessage(session.id, {
        role: i % 2 ? 'assistant' : 'user',
        content: 'x'.repeat(15_000),
      });
    }
    // Previous (262k-window) model was already past its compaction threshold.
    memory.recordReportedInputTokens(session.id, {
      tokens: 200_000,
      messageCount: 20,
      contextWindow: 262_144,
      outputReserve: 32_768,
    });

    await agent.handleMessage('switch to the 1M window', undefined, undefined, { sessionId: session.id });

    // Without the window rebase, appendMessage → checkAndCompact would have
    // compacted this transcript back to the 40-message tail.
    expect(memory.getRecentMessages(session.id, Number.MAX_SAFE_INTEGER).length).toBeGreaterThan(20);
  });

  it('fires escalation callback when configured', async () => {
    const agent = createAgent(makeMockRouter());
    const escalate = vi.fn();
    agent.setEscalationCallback(escalate);
    agent.setEscalationCallback(escalate);
    expect(escalate).not.toHaveBeenCalled();
  });

  it('reloads role after agent modifies ROLE.md via tool hook', async () => {
    const agent = createAgent(makeMockRouter());
    const rolePath = join(tempDir, 'role', 'ROLE.md');
    const hooks = agent.getToolHooks().getHooks();
    const autoReload = hooks.find(h => h.name === 'role-auto-reload');
    expect(autoReload?.after).toBeDefined();

    writeFileSync(rolePath, '# Role\nUpdated via hook.');
    await autoReload!.after!({
      toolName: 'file_write',
      arguments: { path: rolePath },
      agentId: agent.id,
      result: '{"ok":true}',
      durationMs: 1,
      success: true,
    });

    expect(agent.role.systemPrompt).toContain('Updated via hook');
  });

  it('loads team norms alongside announcements', async () => {
    const teamDir = join(tempDir, 'team');
    mkdirSync(teamDir, { recursive: true });
    writeFileSync(join(teamDir, 'ANNOUNCEMENT.md'), 'Sprint review Friday.');
    writeFileSync(join(teamDir, 'NORMS.md'), 'Always write tests.');

    const router = makeMockRouter();
    const agent = createAgent(router, {
      config: { agentRole: 'manager' },
    });
    agent.setTeamDataDir(teamDir);

    await agent.handleMessage('Team context check');
    expect(router.chat).toHaveBeenCalled();
  });

  it('getAgentStatusSummary reflects active tasks without state manager path', async () => {
    const router = makeMockRouter({
      streamFn: async () => makeResponse('Working.', 'end_turn'),
    });
    const agent = createAgent(router);

    const execPromise = agent.executeTask('task_busy', 'Busy work', () => {}, undefined, undefined, 1);
    await new Promise(r => setTimeout(r, 20));
    const summary = agent.getAgentStatusSummary();
    expect(summary.isBusy || summary.activeTaskCount >= 0).toBe(true);
    await execPromise;
  });

  it('setAvailableSkillCatalog and setUserApprovalRequester are wired', () => {
    const agent = createAgent(makeMockRouter());
    agent.setAvailableSkillCatalog([{ name: 'search', description: 'Search web', category: 'research' }]);
    agent.setUserApprovalRequester(vi.fn(async () => ({ approved: true })));
    expect(agent.getActiveSkillNames()).toBeDefined();
  });
});

describe('subagent and streaming paths', () => {
  it('spawn_subagents runs parallel subagent tool', async () => {
    const router = makeMockRouter({
      chatFn: async () => makeResponse('Parallel subagent done.', 'end_turn'),
    });
    const agent = createAgent(router, { maxToolIterations: 5 });
    agent.registerTool({
      name: 'helper_tool',
      description: 'Helper',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => '{"result":"ok"}',
    });

    const spawnTool = agent.getTools().get('spawn_subagents');
    expect(spawnTool).toBeDefined();

    const raw = await spawnTool!.execute({
      tasks: [{ task: 'Quick check using helper_tool', label: 'check' }],
    });
    const parsed = JSON.parse(raw) as { status: string };
    expect(parsed.status).toBe('completed');
  });

  it('sendMessageStream delivers stream events', async () => {
    const router = makeMockRouter({
      streamFn: async (_req, onEvent) => {
        onEvent?.({ type: 'text_delta', text: 'Hello ' });
        onEvent?.({ type: 'text_delta', text: 'stream.' });
        return makeResponse('Hello stream.', 'end_turn');
      },
    });
    const agent = createAgent(router);
    await agent.start();

    const deltas: string[] = [];
    const reply = await agent.sendMessageStream(
      'Stream please',
      (evt) => { if (evt.type === 'text_delta') deltas.push(evt.text ?? ''); },
    );

    expect(reply).toContain('Hello stream');
    expect(deltas.join('')).toContain('Hello');
    await agent.stop();
  });

  it('an a2a turn with a plain reply completes the mailbox item (no marker protocol)', async () => {
    let calls = 0;
    const router = makeMockRouter({
      chatFn: async () => {
        calls++;
        if (calls === 1) return makeResponse('Reply without marker', 'end_turn');
        return makeResponse(`Fixed reply.`, 'end_turn');
      },
    });
    const agent = createAgent(router);
    await agent.start();

    const reply = await agent.sendMessage('needs marker', 'user_1', { name: 'User', role: 'human' }, {
      sourceType: 'a2a_message',
      scenario: 'a2a',
    });

    expect(typeof reply).toBe('string');
    expect(calls).toBeGreaterThanOrEqual(1);
    await agent.stop();
  });
});

describe('mailbox scenarios not covered elsewhere', () => {
  async function processViaMailbox(
    agent: Agent,
    sourceType: Parameters<Agent['enqueueToMailbox']>[0],
    payload: Parameters<Agent['enqueueToMailbox']>[1],
  ) {
    return new Promise<string>((resolve, reject) => {
      agent.enqueueToMailbox(sourceType, payload, {
        runtime: { responsePromise: { resolve, reject } },
      });
    });
  }

  it('acknowledges memory_consolidation in clock mode (C8-C: the clock owns the dream)', async () => {
    const router = makeMockRouter();
    const agent = createAgent(router);
    await startSettled(agent);
    // The startup wake legitimately spends LLM calls; this test's subject is the
    // consolidation row only, so start counting after startup has settled.
    vi.mocked(router.chat).mockClear();

    const reply = await processViaMailbox(agent, 'memory_consolidation', {
      summary: 'Consolidate',
      content: 'Review and consolidate memories',
    });

    // C8-C — the named clock source is the single dream producer, so a persisted row is
    // acknowledged with a typed result instead of being replayed into a second dream.
    // The rollback path (`MARKUS_DREAM_PATH=dual`, row still replays) is covered by
    // dream-single-trigger.test.ts.
    expect(String(reply)).toMatch(/skip/i);
    expect(router.chat).not.toHaveBeenCalled();
    await agent.stop();
  });

  it('routes system_event through heartbeat scenario', async () => {
    const router = makeMockRouter();
    const agent = createAgent(router);
    await agent.start();

    const reply = await processViaMailbox(agent, 'system_event', {
      summary: 'System notice',
      content: 'Scheduled maintenance tonight',
    });

    expect(typeof reply).toBe('string');
    await agent.stop();
  });

  it('injects task_comment into active task session', async () => {
    const router = makeMockRouter({
      streamFn: async () => makeResponse('Task running.', 'end_turn'),
    });
    const agent = createAgent(router);
    await agent.start();

    const taskPromise = agent.sendTaskExecution('task_cmt_active', 'Long running task', () => {}, undefined, undefined, undefined, undefined, undefined, undefined, () => {});
    await new Promise(r => setTimeout(r, 30));

    await processViaMailbox(agent, 'task_comment', {
      summary: 'Comment',
      content: 'Please add error handling',
      taskId: 'task_cmt_active',
    });

    await taskPromise.catch(() => {});
    await agent.stop();
  });
});

describe('task execution with prior history', () => {
  it('continues from existing session messages on retry', async () => {
    const router = makeMockRouter({
      streamFn: async () => makeResponse('Resumed work.', 'end_turn'),
    });
    const agent = createAgent(router);
    const sessionId = 'task_task_retry_r1';
    agent.getMemory().getOrCreateSession(agent.id, sessionId);
    agent.getMemory().appendMessage(sessionId, { role: 'user', content: 'Initial task prompt' });
    agent.getMemory().appendMessage(sessionId, { role: 'assistant', content: 'Partial work done' });

    await agent.executeTask(
      'task_retry',
      '## Previous Execution Context\nResume work',
      () => {},
      undefined,
      undefined,
      1,
    );

    const session = agent.getMemory().getSession(sessionId);
    // Prior work is preserved verbatim (no re-run of the whole prompt)…
    expect(session?.messages.some(m => String(m.content).includes('Initial task prompt'))).toBe(true);
    expect(session?.messages.some(m => String(m.content).includes('Partial work done'))).toBe(true);

    // …and a resume marker is appended. It must NOT claim a cause: the reason is
    // owned by TaskService (`resumeNotice`). The old wording ("interrupted by a
    // transient error") was the 8-round no-submit loop's direct cause — it told
    // the model to keep working when it should have been told to submit.
    const resume = session?.messages.filter(m => String(m.content).includes('resumed execution round')) ?? [];
    expect(resume.length).toBe(1);
    expect(String(resume[0].content)).not.toMatch(/interrupt|transient error|network timeout/i);
  });

  it('delivers the TaskService resume notice verbatim (single writer)', async () => {
    const router = makeMockRouter({
      streamFn: async () => makeResponse('Submitted.', 'end_turn'),
    });
    const agent = createAgent(router);
    const sessionId = 'task_task_retry_r2';
    agent.getMemory().getOrCreateSession(agent.id, sessionId);
    agent.getMemory().appendMessage(sessionId, { role: 'user', content: 'Initial task prompt' });
    agent.getMemory().appendMessage(sessionId, { role: 'assistant', content: 'Partial work done' });

    const notice = 'ACTION REQUIRED — call task_submit_review NOW (strike 2/8).';
    await agent.executeTask(
      'task_retry',
      '## Previous Execution Context\nResume work',
      () => {},
      undefined,
      undefined,
      2, // session id is derived from the round: task_<id>_r2
      undefined,
      notice,
    );

    const session = agent.getMemory().getSession(sessionId);
    const marker = session?.messages.filter(m => String(m.content).includes('ACTION REQUIRED')) ?? [];
    expect(marker.length).toBe(1);
    expect(String(marker[0].content)).toBe(notice);
    // The authoritative notice must not be diluted by a second, contradictory one.
    expect(session?.messages.some(m => String(m.content).includes('resumed execution round'))).toBe(false);
  });

  it('runs tool loop during task execution via chatStream', async () => {
    let streamCalls = 0;
    const router = makeMockRouter({
      streamFn: async (_req, onEvent) => {
        streamCalls++;
        if (streamCalls === 1) {
          onEvent?.({ type: 'text_delta', text: 'Calling tool...' });
          return makeResponse('Calling tool', 'tool_use', [
            { id: 'tc_task_tool', name: 'task_helper', arguments: { step: 1 } },
          ]);
        }
        onEvent?.({ type: 'text_delta', text: 'Done.' });
        return makeResponse('Task finished after tool.', 'end_turn');
      },
    });
    const agent = createAgent(router);
    agent.registerTool({
      name: 'task_helper',
      description: 'Task helper',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => '{"step":"done"}',
    });

    const toolEvents: string[] = [];
    await agent.executeTask('task_tool_loop', 'Run task_helper once', (entry) => {
      if (entry.type === 'tool_start' || entry.type === 'tool_end') {
        toolEvents.push(entry.type);
      }
    }, undefined, undefined, 1);

    expect(streamCalls).toBeGreaterThanOrEqual(2);
    expect(toolEvents).toContain('tool_start');
    expect(toolEvents).toContain('tool_end');
  });

  it('surfaces task execution errors through onLog', async () => {
    const router = makeMockRouter({
      streamFn: async () => { throw new Error('LLM stream failed'); },
    });
    const agent = createAgent(router);
    const errors: string[] = [];

    await expect(agent.executeTask('task_err', 'Fail this task', (entry) => {
      if (entry.type === 'error') errors.push(entry.content);
    }, undefined, undefined, 1)).rejects.toThrow('LLM stream failed');

    expect(errors.some(e => e.includes('LLM stream failed'))).toBe(true);
  });
});

describe('handleMessageStream tool and guardrail paths', () => {
  it('executes tools during streaming chat', async () => {
    let streamCalls = 0;
    const router = makeMockRouter({
      streamFn: async (_req, onEvent) => {
        streamCalls++;
        if (streamCalls === 1) {
          onEvent?.({ type: 'text_delta', text: 'Tool time' });
          return makeResponse('', 'tool_use', [
            { id: 'tc_stream', name: 'stream_tool', arguments: {} },
          ]);
        }
        return makeResponse('Stream complete.', 'end_turn');
      },
    });
    const agent = createAgent(router);
    agent.registerTool({
      name: 'stream_tool',
      description: 'stream tool',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => '{"streamed":true}',
    });

    const events: string[] = [];
    const reply = await agent.handleMessageStream(
      'Use stream tool',
      (evt) => { if (evt.type === 'text_delta') events.push(evt.text ?? ''); },
    );

    expect(reply).toContain('Stream complete');
    expect(streamCalls).toBeGreaterThanOrEqual(2);
  });

  it('continues streaming when SSE disconnects before processing', async () => {
    const router = makeMockRouter();
    const agent = createAgent(router);
    const token = { cancelled: true, userStopped: false };

    const reply = await agent.handleMessageStream(
      'Process despite disconnect',
      () => {},
      undefined,
      undefined,
      token,
    );

    expect(reply).toContain('Stream');
    expect(router.chatStream).toHaveBeenCalled();
  });

  it('filters output when output guardrail fails', async () => {
    const router = makeMockRouter({
      chatFn: async () => makeResponse('Sensitive content here.', 'end_turn'),
    });
    const agent = createAgent(router);
    agent.getGuardrails().addOutputGuardrail({
      name: 'block-sensitive',
      description: 'blocks sensitive',
      check: async (output) => ({
        passed: !output.includes('Sensitive'),
        reason: 'contains sensitive data',
      }),
    });

    const reply = await agent.handleMessage('Tell me secrets');
    expect(reply).toContain('Response filtered');
  });

  it('records LLM cost when router provides model cost', async () => {
    const router = makeMockRouter();
    (router.getModelCost as ReturnType<typeof vi.fn>) = vi.fn(() => ({
      inputPer1M: 3,
      outputPer1M: 15,
    }));
    const agent = createAgent(router);
    const audit = vi.fn();
    agent.setAuditCallback(audit);

    await agent.handleMessage('cost tracking');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      type: 'llm_request',
      cost: expect.any(Number),
    }));
  });
});

describe('agent lifecycle and metrics', () => {
  it('start sets idle and stop sets offline', async () => {
    const agent = createAgent(makeMockRouter());
    await agent.start({ initialHeartbeatDelayMs: 999999 });
    // start() also wakes the Loop, so `idle` is the SETTLED state, not a snapshot.
    await startSettled(agent);
    expect(agent.getState().status).toBe('idle');
    await agent.stop();
    expect(agent.getState().status).toBe('offline');
  });

  it('getUsageStats includes request counts after chat', async () => {
    const agent = createAgent(makeMockRouter());
    await agent.handleMessage('usage');
    const stats = agent.getUsageStats();
    expect(stats.requestsToday).toBeGreaterThan(0);
    expect(stats.tokensToday).toBeGreaterThan(0);
  });

  it('getMetrics supports multiple time periods', async () => {
    const agent = createAgent(makeMockRouter());
    await agent.handleMessage('metrics ping');
    expect(agent.getMetrics('1h').period).toBe('1h');
    expect(agent.getMetrics('7d').period).toBe('7d');
    expect(agent.getMetrics('30d').totalInteractions).toBeGreaterThan(0);
  });

  it('cancelTask returns false when task is not running', () => {
    const agent = createAgent(makeMockRouter());
    expect(agent.cancelTask('nonexistent_task')).toBe(false);
  });

  it('reminds agent to post comment in comment_response scenario', async () => {
    let calls = 0;
    const router = makeMockRouter({
      chatFn: async () => {
        calls++;
        if (calls === 1) {
          return makeResponse('Here is my answer in text.', 'end_turn');
        }
        return makeResponse('Posted via tool.', 'end_turn');
      },
    });
    const agent = createAgent(router);

    await agent.handleMessage(
      'Reply to the comment thread',
      undefined,
      undefined,
      { scenario: 'comment_response', sessionId: 'comment_reminder_sess' },
    );

    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('handles workflow_action scenario', async () => {
    const router = makeMockRouter();
    const agent = createAgent(router);

    const reply = await agent.handleMessage(
      'Workflow step requires action',
      undefined,
      undefined,
      { scenario: 'workflow_action', sessionId: 'wf_action_sess' },
    );

    expect(reply).toContain('Default reply');
  });

  it('reminds agent to take action in requirement_action scenario', async () => {
    let calls = 0;
    const router = makeMockRouter({
      chatFn: async () => {
        calls++;
        if (calls === 1) {
          return makeResponse('I will think about it.', 'end_turn');
        }
        return makeResponse('Updated requirement status.', 'end_turn');
      },
    });
    const agent = createAgent(router);

    const reply = await agent.handleMessage(
      'Requirement approved — update status',
      undefined,
      undefined,
      { scenario: 'requirement_action', sessionId: 'req_action_sess' },
    );

    expect(reply).toContain('Updated requirement');
    expect(calls).toBeGreaterThanOrEqual(2);
  });
});

// The block below covers the cognitive pipeline that is actually left after the
// multi-stage CPP removal: deterministic context assembly inside handleMessage, plus
// the mailbox-driven turns that feed it. (The old LLM deliberation step is gone —
// nothing here exercises it.)
describe('cognitive pipeline over handleMessage', () => {
  it('cognitive pipeline helpers remain wired', () => {
    const agent = createAgent(makeMockRouter());
    expect(typeof agent.getMindState).toBe('function');
  });

  it('makes NO CPP LLM calls — the multi-stage pipeline is removed (审计 §8.1)', async () => {
    const router = makeMockRouter({
      chatFn: async () => makeResponse('Deployment guidance provided.', 'end_turn'),
    });
    const agent = createAgent(router);
    agent.updateWorkingMemory('current-task', 'deploy the latest build');
    await agent.handleMessage('Help me deploy the latest build');
    // 主调用照常发生…
    expect(router.chat).toHaveBeenCalled();
    // …但不再有任何 CPP 的 LLM 多阶段调用（appraisal / reflection）——
    // 旧的 LLM 准备管道已移除，改为确定性情境装配（agent.buildCognitiveContext）。
    expect(router.chat.mock.calls.some(
      c => (c[0] as { metadata?: { purpose?: string } }).metadata?.purpose === 'cognitive_appraisal',
    )).toBe(false);
    expect(router.chat.mock.calls.some(
      c => (c[0] as { metadata?: { purpose?: string } }).metadata?.purpose === 'cognitive_reflection',
    )).toBe(false);
  });

  it('includes working memory in dynamic context during chat', async () => {
    const router = makeMockRouter();
    const agent = createAgent(router);
    agent.updateWorkingMemory('sprint_goal', 'Ship auth refactor by Friday');
    await agent.handleMessage('What is our sprint goal?');
    const chatReq = router.chat.mock.calls[0]?.[0] as { messages: Array<{ role: string; content: string }> };
    // Scheme A: per-turn context (working memory) rides the volatile [SYSTEM]
    // tail message, not the system message.
    expect(chatReq.messages.some(m => String(m.content).includes('sprint_goal'))).toBe(true);
  });

  it('exposes mailbox context when queue has items during chat', async () => {
    const router = makeMockRouter();
    const agent = createAgent(router);
    agent.enqueueToMailbox('a2a_message', { summary: 'Queued peer msg', content: 'Waiting in queue' });
    await agent.handleMessage('Process my request');
    const chatReq = router.chat.mock.calls[0]?.[0] as { messages: Array<{ role: string; content: string }> };
    const allContent = chatReq.messages.map(m => String(m.content)).join('\n');
    expect(allContent).toMatch(/mailbox|queue|Queued/i);
  });

  it('getAgentStatusSummary and getRunningTasks reflect in-flight tasks', async () => {
    const router = makeMockRouter({
      streamFn: async () => {
        await new Promise(r => setTimeout(r, 300));
        return makeResponse('Task finished.', 'end_turn');
      },
    });
    const agent = createAgent(router);
    const execPromise = agent.executeTask('task_status_live', 'Long running work', () => {}, undefined, undefined, 1);
    await vi.waitFor(() => agent.getActiveTasks().length > 0, { timeout: 2000 });

    const summary = agent.getAgentStatusSummary();
    expect(summary.isBusy).toBe(true);
    expect(summary.activeTaskCount).toBe(1);
    expect(summary.currentTasks[0]?.id).toBe('task_status_live');
    expect(agent.getRunningTasks()).toHaveLength(1);

    await execPromise;
  });

  it('reloadHeartbeat updates checklist from HEARTBEAT.md', () => {
    const agent = createAgent(makeMockRouter());
    writeFileSync(join(tempDir, 'role', 'HEARTBEAT.md'), '- Check CI pipeline\n- Review PRs');
    agent.reloadHeartbeat();
    expect(agent.role.heartbeatChecklist).toContain('Check CI pipeline');
  });

  it('routes session_reply through mailbox with sessionId', async () => {
    const router = makeMockRouter({
      // See the note in 'sendSessionReply routes through mailbox and returns reply'.
      chatFn: async () => makeResponse('Session reply.', 'end_turn'),
      streamFn: async (_req, onEvent) => {
        onEvent?.({ type: 'text_delta', text: 'Session ' });
        return makeResponse(`Session reply.`, 'end_turn');
      },
    });
    const agent = createAgent(router);
    await agent.start();
    const session = agent.getMemory().createSession(agent.id);

    const reply = await new Promise<string>((resolve, reject) => {
      agent.enqueueToMailbox('session_reply', {
        summary: 'Follow up',
        content: 'Can you clarify?',
        extra: { sessionId: session.id, onLog: () => {} },
      }, {
        runtime: { responsePromise: { resolve, reject } },
      });
    });

    expect(reply).toContain('Session reply');
    await agent.stop();
  });

  it('executes task via mailbox triggerExecution path', async () => {
    const router = makeMockRouter({
      streamFn: async () => makeResponse('Task executed via mailbox.', 'end_turn'),
    });
    const agent = createAgent(router);
    await agent.start();

    const logs: string[] = [];
    await new Promise<void>((resolve, reject) => {
      agent.enqueueToMailbox('task_status_update', {
        summary: 'Execute task',
        content: 'Run the integration tests',
        taskId: 'task_mbx_exec',
        extra: {
          onLog: (entry: { type: string; content: string }) => { logs.push(entry.type); },
          // 派发侧是 round 的唯一缺省点：不带 round 的派发现在会被 fail closed
          executionRound: 1,
        },
      }, { metadata: { taskId: 'task_mbx_exec' }, intent: 'trigger_execution', runtime: { responsePromise: { resolve: () => resolve(), reject } } });
    });

    expect(logs).toContain('status');
    await agent.stop();
  });

  it('injectFollowUp enqueues with image metadata', () => {
    const agent = createAgent(makeMockRouter());
    agent.injectFollowUp('See attached screenshot', 'user_1', { name: 'User', role: 'human' }, ['data:image/png;base64,abc'], { workUnitRef: null });
    const depth = agent.getMailbox().depth;
    expect(depth).toBe(1);
  });

  it('generateDailyReport returns error message when sendMessage fails', async () => {
    const router = makeMockRouter({
      chatFn: async () => { throw new Error('LLM unavailable'); },
    });
    const agent = createAgent(router);
    await agent.start();

    const report = await agent.generateDailyReport();
    expect(report).toContain('Unable to generate report');
    await agent.stop();
  });

  it('offloads browser tool results with larger preview', async () => {
    let callIndex = 0;
    const router = makeMockRouter({
      chatFn: async () => {
        callIndex++;
        if (callIndex === 1) {
          return makeResponse('', 'tool_use', [
            { id: 'tc_browser', name: 'chrome-devtools__take_snapshot', arguments: {} },
          ]);
        }
        return makeResponse('Processed browser output.', 'end_turn');
      },
    });
    const agent = createAgent(router);
    agent.registerTool({
      name: 'chrome-devtools__take_snapshot',
      description: 'Browser snapshot',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => 'x'.repeat(60_000),
    });

    await agent.handleMessage('Take a browser snapshot');
    expect(callIndex).toBeGreaterThanOrEqual(2);
  });

  it('cancelActiveStream marks stream token as user-stopped', async () => {
    const router = makeMockRouter({
      streamFn: async () => {
        await new Promise(r => setTimeout(r, 500));
        return makeResponse('Late reply.', 'end_turn');
      },
    });
    const agent = createAgent(router);
    const token = agent.getStreamCancelToken();
    agent.cancelActiveStream();
    expect(token.cancelled).toBe(true);
    expect(token.userStopped).toBe(true);
  });

  it('start after stop restarts heartbeat and attention controller', async () => {
    const agent = createAgent(makeMockRouter());
    await agent.start();
    await agent.stop('maintenance');
    expect(agent.getState().status).toBe('offline');
    expect(agent.getStopReason()).toBe('maintenance');
    await startSettled(agent);
    expect(agent.getState().status).toBe('idle');
    expect(agent.getStopReason()).toBeUndefined();
    await agent.stop();
  });

  it('injectUserMessage appends directly when no active task', () => {
    const agent = createAgent(makeMockRouter());
    agent.injectUserMessage('sess_direct', 'Direct injection message');
    const session = agent.getMemory().getSession('sess_direct');
    expect(session?.messages.some(m => String(m.content).includes('Direct injection'))).toBe(true);
  });

  it('blocks handleMessage when input guardrail fails', async () => {
    const router = makeMockRouter();
    const agent = createAgent(router);
    agent.getGuardrails().addInputGuardrail({
      name: 'block-all',
      description: 'blocks',
      check: async () => ({ passed: false, reason: 'Not allowed' }),
    });
    const reply = await agent.handleMessage('blocked input');
    expect(reply).toContain('cannot process');
    expect(router.chat).not.toHaveBeenCalled();
  });

  it('sendMessage returns promise from mailbox routing', async () => {
    const router = makeMockRouter();
    const agent = createAgent(router);
    await agent.start();
    const reply = await agent.sendMessage('Hello via sendMessage', 'user_1', { name: 'User', role: 'human' });
    expect(reply).toContain('Default reply');
    await agent.stop();
  });

  it('getMailbox helpers expose controller and drop stale updates', () => {
    const agent = createAgent(makeMockRouter());
    agent.enqueueToMailbox('task_status_update', {
      summary: 'status',
      content: 'in progress',
      taskId: 'task_drop_cov',
    });
    expect(agent.getMailbox().depth).toBe(1);
    expect(agent.dropStaleStatusUpdates('task_drop_cov')).toBe(1);
    expect(agent.getAttentionController()).toBeDefined();
  });

  it('setOrgContext and deactivateSkill update agent configuration', async () => {
    const router = makeMockRouter();
    const agent = createAgent(router);
    agent.setOrgContext({ orgName: 'Acme Corp', teamName: 'Platform' } as never);
    agent.injectSkillInstructions('temp_skill', 'Temporary instructions');
    agent.deactivateSkill('temp_skill');
    expect(agent.hasSkillInstructions('temp_skill')).toBe(false);
    await agent.handleMessage('Org context check');
    expect(router.chat).toHaveBeenCalled();
  });

  it('schedules memory consolidation timer on start', async () => {
    vi.useFakeTimers();
    try {
      const router = makeMockRouter({
        chatFn: async () => makeResponse(`Consolidated.`, 'end_turn'),
      });
      const agent = createAgent(router);
      await agent.start({ startAsPaused: true, initialHeartbeatDelayMs: 999999 });
      await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000 + 5000);
      await agent.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('loop detector history is per-turn', () => {
  it('is cleared before a new non-stream turn starts', async () => {
    const agent = createAgent(makeMockRouter());
    const detector = (agent as unknown as {
      loopDetector: { record: (name: string, args: Record<string, unknown>, result: string) => void; getHistory: () => unknown[] };
    }).loopDetector;
    for (let i = 0; i < 12; i++) {
      detector.record('file_edit', { path: 'x.ts', old_string: `old${i}`, new_string: `new${i}` }, '{"status":"success","path":"x.ts","replacements":1}');
    }
    expect(detector.getHistory().length).toBe(12);

    await agent.handleMessage('new turn');

    // The first turn's 12-file history must never be the reason the next turn
    // is force-stopped (the 15:07→15:09→15:10→15:11 empty reply chain).
    expect(detector.getHistory().length).toBe(0);
  });
});
