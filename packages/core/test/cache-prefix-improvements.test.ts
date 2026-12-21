/**
 * Cache-prefix improvements:
 *  - runtime summary/slots/live snapshots are retained append-only (previous
 *    request becomes a real prefix of the next request);
 *  - prefix diagnostics expose the first message that breaks reuse;
 *  - tool surfaces never shrink inside a session/scope;
 *  - compaction-summary input maps the previous transformed prefix even after
 *    new synthetic messages were appended.
 */

import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMMessage, LLMTool, RoleTemplate } from '@markus/shared';
import { ContextEngine } from '../src/context-engine.js';
import { MemoryStore } from '../src/memory/store.js';
import { Agent } from '../src/agent.js';
import type { LLMRouter } from '../src/llm/router.js';
import { createSessionWorkspace, sessionWorkspaceStore } from '../src/session-workspace.js';

function setup() {
  const store = new MemoryStore(mkdtempSync(join(tmpdir(), 'cache-prefix-')));
  const session = store.createSession('agt_cache');
  store.appendMessage(session.id, { role: 'user', content: 'do the task' });
  const engine = new ContextEngine();
  return { store, session, engine };
}

const liveCount = (messages: LLMMessage[]) =>
  messages.filter((m) => String(m.content).startsWith('[SYSTEM] [Live context]')).length;

describe('retained runtime tail', () => {
  it('makes the complete previous request a prefix of the next request', async () => {
    const { store, session, engine } = setup();
    const pack = () => engine.prepareMessages({
      systemPrompt: 'SYS',
      sessionMessages: store.getRecentMessages(session.id, 1000),
      memory: store,
      sessionId: session.id,
      agentId: 'agt_cache',
      modelContextWindow: 200_000,
      modelMaxOutput: 8_000,
      toolDefinitions: [],
      volatileState: '## State\nhello',
      retainLiveContext: true,
    });

    const first = await pack();
    expect(first.messages.some((m) => String(m.content).startsWith('[SYSTEM] [State checkpoint]'))).toBe(true);
    expect(first.messages.some((m) => String(m.content).startsWith('[SYSTEM] [Live context]'))).toBe(true);
    expect(liveCount(store.getRecentMessages(session.id, 1000))).toBe(1);

    store.appendMessage(session.id, { role: 'assistant', content: 'ack' });
    const second = await pack();
    // The complete first request (system + checkpoint + live snapshot) is a
    // byte-identical prefix; only the new assistant + new snapshot are additions.
    expect(second.messages.slice(0, first.messages.length).map((m) => m.content))
      .toEqual(first.messages.map((m) => m.content));
    expect(liveCount(store.getRecentMessages(session.id, 1000))).toBe(2);
    expect(second.usage.cacheDiagnostics).toMatchObject({
      previousRequest: true,
      envelopeChanged: false,
      firstDiffIndex: null,
    });
    expect(second.usage.cacheDiagnostics!.sharedPrefixTokens).toBeGreaterThan(0);
  });

  it('diagnostics report the replaced ephemeral tail when retention is off', async () => {
    const { store, session, engine } = setup();
    const pack = () => engine.prepareMessages({
      systemPrompt: 'SYS',
      sessionMessages: store.getRecentMessages(session.id, 1000),
      memory: store,
      sessionId: session.id,
      agentId: 'agt_cache',
      modelContextWindow: 200_000,
      modelMaxOutput: 8_000,
      toolDefinitions: [],
    });
    const first = await pack();
    store.appendMessage(session.id, { role: 'assistant', content: 'ack' });
    const second = await pack();
    // Previous last message was the ephemeral [Live context]; that index is
    // where the new assistant message now appears instead.
    expect(second.usage.cacheDiagnostics?.firstDiffIndex).toBe(first.messages.length - 1);
    expect(second.usage.cacheDiagnostics?.sharedPrefixTokens).toBeGreaterThan(0);
  });

  it('delta-only subsequent live snapshots do not resend unchanged alwaysFresh sections', async () => {
    const { store, session, engine } = setup();
    const pack = () => engine.prepareMessages({
      systemPrompt: 'SYS',
      sessionMessages: store.getRecentMessages(session.id, 1000),
      memory: store,
      sessionId: session.id,
      agentId: 'agt_cache',
      modelContextWindow: 200_000,
      modelMaxOutput: 8_000,
      toolDefinitions: [],
      volatileState: `## Current Interaction Mode\n${'MODE_TEXT '.repeat(200)}`,
      retainLiveContext: true,
    });
    const first = await pack();
    const firstLive = String(first.messages[first.messages.length - 1]!.content);
    expect(firstLive).toContain('MODE_TEXT');

    store.appendMessage(session.id, { role: 'assistant', content: 'ack' });
    const second = await pack();
    const secondLive = String(second.messages[second.messages.length - 1]!.content);
    expect(secondLive).toContain('[CONTEXT');
    expect(secondLive).not.toContain('MODE_TEXT');
    expect(secondLive.length).toBeLessThan(firstLive.length / 3);
    expect(secondLive).toContain('Only changed sections');
    expect(second.messages.slice(0, first.messages.length).map((m) => m.content))
      .toEqual(first.messages.map((m) => m.content));
  });

  it('does not trust a delta-only live snapshot after the full snapshot was compacted away', async () => {
    const { store, session, engine } = setup();
    const pack = () => engine.prepareMessages({
      systemPrompt: 'SYS',
      sessionMessages: store.getRecentMessages(session.id, 1000),
      memory: store,
      sessionId: session.id,
      agentId: 'agt_cache',
      modelContextWindow: 200_000,
      modelMaxOutput: 8_000,
      toolDefinitions: [],
      volatileState: '## Current Interaction Mode\nMODE_ONLY\n\n## State\nSTATE_ONLY',
      retainLiveContext: true,
    });
    await pack();
    store.appendMessage(session.id, { role: 'assistant', content: 'ack' });
    await pack();
    // Simulate compaction that removes the full snapshot but keeps a later
    // delta snapshot (and the checkpoint).
    const live = store.getSession(session.id)!;
    const fullIdx = live.messages.findIndex((m) => {
      const c = String(m.content);
      return c.startsWith('[SYSTEM] [Live context]') && !c.includes('Only changed sections');
    });
    expect(fullIdx).toBeGreaterThanOrEqual(0);
    live.messages.splice(fullIdx, 1);

    const third = await pack();
    const lastLive = String(third.messages[third.messages.length - 1]!.content);
    expect(lastLive).toContain('MODE_ONLY');
  });

  it('re-delivers and re-checkpoints state if its durable checkpoint was compacted away', async () => {
    const { store, session, engine } = setup();
    const pack = () => engine.prepareMessages({
      systemPrompt: 'SYS',
      sessionMessages: store.getRecentMessages(session.id, 1000),
      memory: store,
      sessionId: session.id,
      agentId: 'agt_cache',
      modelContextWindow: 200_000,
      modelMaxOutput: 8_000,
      toolDefinitions: [],
      volatileState: '## Current Interaction Mode\nMODE_ONLY\n\n## State\nSTATE_ONLY',
      retainLiveContext: true,
    });
    await pack();
    store.appendMessage(session.id, { role: 'assistant', content: 'ack' });
    const raw = store.getSession(session.id)!;
    for (let i = raw.messages.length - 1; i >= 0; i--) {
      if (String(raw.messages[i]!.content).startsWith('[SYSTEM] [State checkpoint]')) {
        raw.messages.splice(i, 1);
      }
    }
    const second = await pack();
    const after = store.getRecentMessages(session.id, 1000);
    expect(after.some((m) => String(m.content).startsWith('[SYSTEM] [State checkpoint]'))).toBe(true);
    const checkpointInRequest = second.messages.find((m) =>
      String(m.content).startsWith('[SYSTEM] [State checkpoint]'));
    expect(String(checkpointInRequest?.content)).toContain('STATE_ONLY');
    const lastLive = String(second.messages[second.messages.length - 1]!.content);
    expect(lastLive).toContain('MODE_ONLY');
  });

  it('does not duplicate checkpointed state bodies in the same request live snapshot', async () => {
    const { store, session, engine } = setup();
    const first = await engine.prepareMessages({
      systemPrompt: 'SYS',
      sessionMessages: store.getRecentMessages(session.id, 1000),
      memory: store,
      sessionId: session.id,
      agentId: 'agt_cache',
      modelContextWindow: 200_000,
      modelMaxOutput: 8_000,
      toolDefinitions: [],
      volatileState: '## Current Interaction Mode\nMODE_ONLY\n\n## State\nSTATE_ONLY',
      retainLiveContext: true,
    });
    const checkpoint = first.messages.find((m) =>
      String(m.content).startsWith('[SYSTEM] [State checkpoint]'));
    const live = first.messages[first.messages.length - 1]!;
    expect(String(checkpoint?.content)).toContain('STATE_ONLY');
    expect(String(live.content)).not.toContain('STATE_ONLY');
    expect(String(live.content)).toContain('MODE_ONLY');
    expect(first.messages.filter((m) => String(m.content).includes('STATE_ONLY'))).toHaveLength(1);
  });
});

describe('compaction summary input maps the previous transformed prefix', () => {
  it('keeps the prepared prefix and appends newly inserted synthetic messages', async () => {
    const { store, session, engine } = setup();
    const before = store.getRecentMessages(session.id, 1000);
    const prepared = await engine.prepareMessages({
      systemPrompt: 'SYS',
      sessionMessages: before,
      memory: store,
      sessionId: session.id,
      agentId: 'agt_cache',
      modelContextWindow: 200_000,
      modelMaxOutput: 8_000,
      toolDefinitions: [],
    });
    // A synthetic harness message arrives after the last prepared request.
    store.appendMessage(session.id, { role: 'user', content: '[LIVE UPDATE @seq=2] count: 0 none' });
    const rawNow = store.getRecentMessages(session.id, 1000);
    const input = engine.getCompactionSummaryInput(session.id, rawNow, rawNow.length);
    expect(input).toHaveLength(rawNow.length);
    expect(input[before.length]!.content).toBe('[LIVE UPDATE @seq=2] count: 0 none');
    expect(input.slice(0, before.length)).toEqual(prepared.messages.slice(1, 1 + before.length));
  });

  it('aligns the raw removed span to the exact previous request when a duplicate synthetic was dropped', async () => {
    const { store, session, engine } = setup();
    store.appendMessage(session.id, { role: 'assistant', content: 'a' });
    store.appendMessage(session.id, { role: 'user', content: '[Continue from where you left off — first]' });
    store.appendMessage(session.id, { role: 'assistant', content: 'b' });
    store.appendMessage(session.id, { role: 'user', content: '[Continue from where you left off — second]' });
    store.appendMessage(session.id, { role: 'assistant', content: 'after the duplicate' });
    const prepared = await engine.prepareMessages({
      systemPrompt: 'SYS',
      sessionMessages: store.getRecentMessages(session.id, 1000),
      memory: store,
      sessionId: session.id,
      agentId: 'agt_cache',
      modelContextWindow: 200_000,
      modelMaxOutput: 8_000,
      toolDefinitions: [],
    });
    const rawNow = store.getRecentMessages(session.id, 1000);
    expect(rawNow).toHaveLength(6);
    const input = engine.getCompactionSummaryInput(session.id, rawNow, rawNow.length);
    // The earlier duplicate continuation was dropped by dedupe; summary input is
    // now the exact previous request history prefix (5 messages), not the raw
    // 6-message span.
    expect(input).toHaveLength(5);
    expect(input.map((m) => m.content))
      .toEqual(prepared.messages.slice(1, 1 + input.length).map((m) => m.content));
  });
});

describe('session tool surface is monotonic within a scope', () => {
  const router = {
    chat: vi.fn(),
    chatStream: vi.fn(),
    getActiveModelContextWindow: () => 200_000,
    getActiveModelName: () => 'test-model',
    getActiveModelMaxOutput: () => 8_000,
    getModelContextWindow: () => 200_000,
    getModelMaxOutput: () => 8_000,
    getModelCost: () => undefined,
    isCompactionSupported: () => false,
    modelSupportsVision: () => false,
    listProviders: () => ['test'],
    getProvider: () => undefined,
    getDefaultProvider: () => 'test',
    defaultProviderName: 'test',
    resolveModalityCandidates: vi.fn(() => []),
  } as unknown as LLMRouter;
  const role: RoleTemplate = {
    id: 'test-role', name: 'Test Role', description: 'test', category: 'engineering',
    systemPrompt: 'You are a test agent.', defaultSkills: [], heartbeatChecklist: '',
    defaultPolicies: [], builtIn: false,
  };

  it('does not drop keyword-selected tools on the next unrelated user message', () => {
    const agent = new Agent({
      config: {
        id: 'agt_tool_surface', name: 'Tool Surface Agent', roleId: 'test-role',
        llmConfig: { modelMode: 'custom', primary: 'test' }, createdAt: new Date().toISOString(),
      } as never,
      role, llmRouter: router, dataDir: mkdtempSync(join(tmpdir(), 'tool-surface-')),
    });
    for (const name of [
      'web_extract', 'milestone_list', 'llm_switch_model', 'task_create', 'shell_execute', 'file_read',
      // These are also appended by pushUnique when not selected. Passing the
      // previous surface as sticky "recent" must not move them into allTools
      // order (that changes the tool header bytes while the name set is equal).
      'notebook_upsert', 'notebook_clear', 'recall_activity',
    ]) {
      agent.registerTool({
        name, description: name, inputSchema: { type: 'object', properties: {} },
        execute: async () => '{"status":"success"}',
      });
    }
    const defs = (agent as unknown as {
      buildToolDefinitions: (ctx: Record<string, unknown>) => LLMTool[];
    }).buildToolDefinitions.bind(agent);
    const opts = { scenario: 'chat', isChat: true, humanFacing: true };
    const ws1 = createSessionWorkspace(1);
    const ws2 = createSessionWorkspace(2);
    ws1.currentSessionId = 'sess_tool_surface';
    ws2.currentSessionId = 'sess_tool_surface';
    // Simulate the real concurrent-worker case: the same session's next turn
    // may run on another worker, so a worker-scoped union is not enough.
    const first = sessionWorkspaceStore.run(ws1, () =>
      defs({ ...opts, userMessage: '请抓取这个项目网页的 URL，并总结模型信息' }).map((t) => t.name));
    const second = sessionWorkspaceStore.run(ws2, () =>
      defs({ ...opts, userMessage: 'hello there' }).map((t) => t.name));
    expect(first).toContain('web_extract');
    // Long-tail packs stay visible in the catalog but do not inflate the chat
    // header merely because "项目"/"模型" appeared in the message.
    expect(first).not.toContain('milestone_list');
    expect(first).not.toContain('llm_switch_model');
    expect(second).toEqual(first);
  });

  it('appends an explicitly introduced tool after the stable baseline without reordering it', () => {
    const agent = new Agent({
      config: {
        id: 'agt_tool_surface_append', name: 'Tool Surface Append Agent', roleId: 'test-role',
        llmConfig: { modelMode: 'custom', primary: 'test' }, createdAt: new Date().toISOString(),
      } as never,
      role, llmRouter: router, dataDir: mkdtempSync(join(tmpdir(), 'tool-surface-append-')),
    });
    for (const name of ['task_create', 'shell_execute', 'web_extract', 'llm_switch_model', 'milestone_list']) {
      agent.registerTool({
        name, description: name, inputSchema: { type: 'object', properties: {} },
        execute: async () => '{"status":"success"}',
      });
    }
    const defs = (agent as unknown as {
      buildToolDefinitions: (ctx: Record<string, unknown>) => LLMTool[];
    }).buildToolDefinitions.bind(agent);
    const opts = { scenario: 'chat', isChat: true, humanFacing: true };
    const ws = createSessionWorkspace(1);
    ws.currentSessionId = 'sess_tool_surface_append';
    const firstDefs = sessionWorkspaceStore.run(ws, () =>
      defs({ ...opts, userMessage: '项目 模型 里程碑' }));
    const first = firstDefs.map((t) => t.name);
    expect(first).not.toContain('llm_switch_model');
    expect(first).not.toContain('milestone_list');
    // Deferred tools stay VISIBLE in the discover_tools catalog description.
    const discover = firstDefs.find((t) => t.name === 'discover_tools')!;
    expect(discover.description).toContain('On-demand tools');
    expect(discover.description).toContain('llm_switch_model');
    expect(discover.description).toContain('milestone_list');
    const second = sessionWorkspaceStore.run(ws, () =>
      defs({ ...opts, userMessage: 'hello', extraRecentToolNames: ['llm_switch_model'] }).map((t) => t.name));
    expect(second.slice(0, first.length)).toEqual(first);
    expect(second).toContain('llm_switch_model');
    expect(second.indexOf('llm_switch_model')).toBeGreaterThanOrEqual(first.length);
  });

  it('exposes the full registered catalog via discover_tools mode=list_tools, sorted by name', async () => {
    const agent = new Agent({
      config: {
        id: 'agt_tool_catalog', name: 'Tool Catalog Agent', roleId: 'test-role',
        llmConfig: { modelMode: 'custom', primary: 'test' }, createdAt: new Date().toISOString(),
      } as never,
      role, llmRouter: router, dataDir: mkdtempSync(join(tmpdir(), 'tool-catalog-')),
    });
    for (const name of ['zeta_tool', 'alpha_tool', 'middle_tool']) {
      agent.registerTool({
        name, description: name + ' description', inputSchema: { type: 'object', properties: {} },
        execute: async () => '{"status":"success"}',
      });
    }
    const raw = await (agent as unknown as {
      handleDiscoverTools: (args: Record<string, unknown>) => Promise<string>;
    }).handleDiscoverTools({ mode: 'list_tools' });
    const parsed = JSON.parse(raw) as { count: number; tools: Array<{ name: string; description: string }> };
    expect(parsed.count).toBeGreaterThanOrEqual(3);
    const names = parsed.tools.map((t) => t.name);
    expect([...names].sort()).toEqual(names);
    expect(names).toContain('alpha_tool');
    expect(names).toContain('middle_tool');
    expect(names).toContain('zeta_tool');
  });

  it('restores the ordered chat tool surface after a process restart without being overwritten by another scope', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'tool-surface-restart-'));
    const agentId = 'agt_tool_surface_restart';
    const sessionId = 'sess_tool_surface_restart';
    const names = [
      'web_extract', 'milestone_list', 'requirement_list', 'task_create', 'shell_execute', 'file_read',
      'notebook_upsert', 'notebook_clear', 'recall_activity',
    ];
    const makeAgent = (memory: MemoryStore, descriptionSuffix = '') => {
      const agent = new Agent({
        config: {
          id: agentId, name: 'Tool Surface Restart Agent', roleId: 'test-role',
          llmConfig: { modelMode: 'custom', primary: 'test' }, createdAt: new Date().toISOString(),
        } as never,
        role, llmRouter: router, dataDir, memory,
      });
      for (const name of names) {
        agent.registerTool({
          name, description: name + descriptionSuffix, inputSchema: { type: 'object', properties: {} },
          execute: async () => '{"status":"success"}',
        });
      }
      return agent;
    };
    const defsFor = (agent: Agent) => (agent as unknown as {
      buildToolDefinitions: (ctx: Record<string, unknown>) => LLMTool[];
    }).buildToolDefinitions.bind(agent);
    const chatOpts = { scenario: 'chat', isChat: true, humanFacing: true };

    const memory1 = new MemoryStore(dataDir);
    memory1.createSession(agentId, sessionId);
    const agent1 = makeAgent(memory1);
    const ws1 = createSessionWorkspace(1);
    ws1.currentSessionId = sessionId;
    const firstDefs = sessionWorkspaceStore.run(ws1, () =>
      defsFor(agent1)({ ...chatOpts, userMessage: '请抓取这个网页 URL' }));
    // A background/loop face for the same session must be stored under its own
    // scope and never replace the chat face.
    sessionWorkspaceStore.run(ws1, () =>
      defsFor(agent1)({ scenario: 'loop', userMessage: 'rest' }));
    memory1.flushSession?.(sessionId);

    // New MemoryStore + new Agent == process restart.
    const memory2 = new MemoryStore(dataDir);
    // Current tool descriptions are deliberately different after the restart:
    // the session must keep its frozen cached schema bytes, not rebuild a new
    // header from a late/mutated catalog.
    const agent2 = makeAgent(memory2, ' (changed after restart)');
    const ws2 = createSessionWorkspace(2);
    ws2.currentSessionId = sessionId;
    const secondDefs = sessionWorkspaceStore.run(ws2, () =>
      defsFor(agent2)({ ...chatOpts, userMessage: 'hello there' }));
    const first = firstDefs.map((t) => t.name);
    const second = secondDefs.map((t) => t.name);

    expect(first).toContain('web_extract');
    expect(second).toContain('web_extract');
    expect(second).toEqual(first);
    expect(secondDefs).toEqual(firstDefs);
  });
});

describe('compaction anchors (cs_874d4ffb064a4fc7 regression)', () => {
  it('keeps summary and slots singular across tool rounds after compaction', async () => {
    const store = new MemoryStore(mkdtempSync(join(tmpdir(), 'anchor-regression-')));
    const session = store.createSession('agt_anchor');
    store.appendMessage(session.id, { role: 'user', content: 'do the task' });
    for (let i = 0; i < 20; i++) {
      store.appendMessage(session.id, { role: 'user', content: `old ${i} ${'x'.repeat(200)}` });
      store.appendMessage(session.id, { role: 'assistant', content: `reply ${i} ${'y'.repeat(200)}` });
    }
    store.setSlot(session.id, 'goal', 'finish the task');
    expect(store.compactSession(session.id, 4).flushedCount).toBeGreaterThan(0);

    const engine = new ContextEngine();
    const pack = () => engine.prepareMessages({
      systemPrompt: 'SYS',
      sessionMessages: store.getRecentMessages(session.id, 1000),
      memory: store,
      sessionId: session.id,
      agentId: 'agt_anchor',
      modelContextWindow: 200_000,
      modelMaxOutput: 8_000,
      toolDefinitions: [],
      retainLiveContext: true,
      volatileState: '## State\nhello',
    });
    const summaryCount = (ms: LLMMessage[]) =>
      ms.filter((m) => String(m.content).startsWith('[CONTEXT SUMMARY]')).length;
    const slotCount = (ms: LLMMessage[]) =>
      ms.filter((m) => String(m.content).startsWith('[SLOTS]')).length;
    const mergedNoopCount = (ms: LLMMessage[]) =>
      ms.filter((m) => String(m.content).includes('[LIVE UPDATE @seq=') && String(m.content).includes('[CONTEXT SUMMARY]')).length;

    await pack();
    for (let i = 1; i <= 6; i++) {
      store.appendMessage(session.id, {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: `c${i}`, name: 'shell_execute', arguments: { command: 'x' } }],
      });
      store.appendMessage(session.id, { role: 'tool', content: `result ${i}`, toolCallId: `c${i}` });
      store.appendMessage(session.id, { role: 'user', content: '[LIVE UPDATE @seq=5]\ncount: 0\nnone' });
      const prepared = await pack();
      expect(prepared.usage.cacheDiagnostics?.firstDiffIndex).toBeNull();
    }
    const last = await pack();
    expect(summaryCount(last.messages)).toBe(1);
    expect(slotCount(last.messages)).toBe(1);
    expect(mergedNoopCount(last.messages)).toBe(0);
  });

  it('collapses legacy merged no-op/anchor blocks and duplicate pure anchors in the request view', async () => {
    const block = [
      '[LIVE UPDATE @seq=5]',
      'count: 0',
      'none',
      '',
      '[CONTEXT SUMMARY] (platform compaction anchor — old buggy merge)',
      'summary body',
      '',
      '[SLOTS] (agent-managed, not compacted)',
      '· goal: x',
    ].join('\n');
    const messages: LLMMessage[] = [{ role: 'user', content: 'the real request' }];
    for (let i = 0; i < 3; i++) {
      messages.push({ role: 'assistant', content: `a${i}` });
      messages.push({ role: 'user', content: block });
    }
    messages.push({ role: 'assistant', content: 'a' });
    messages.push({ role: 'user', content: '[CONTEXT SUMMARY] duplicate pure anchor' });
    messages.push({ role: 'assistant', content: 'b' });
    messages.push({ role: 'user', content: '[CONTEXT SUMMARY] duplicate pure anchor' });

    const prepared = await new ContextEngine().prepareMessages({
      systemPrompt: 'SYS',
      sessionMessages: messages,
      memory: { serializeSlots: () => '', serializeSummary: () => '' } as never,
      sessionId: 'sess_legacy_anchor',
      agentId: 'agt_anchor',
      modelContextWindow: 200_000,
      modelMaxOutput: 8_000,
    });
    expect(prepared.messages.filter((m) => String(m.content) === block)).toHaveLength(1);
    expect(prepared.messages.filter((m) => String(m.content) === '[CONTEXT SUMMARY] duplicate pure anchor')).toHaveLength(1);
  });
});
