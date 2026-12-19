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
      'milestone_list', 'requirement_list', 'task_create', 'shell_execute', 'file_read',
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
      defs({ ...opts, userMessage: '帮我看下里程碑进度' }).map((t) => t.name));
    const second = sessionWorkspaceStore.run(ws2, () =>
      defs({ ...opts, userMessage: 'hello there' }).map((t) => t.name));
    expect(first).toContain('milestone_list');
    expect(second).toContain('milestone_list');
    expect(second).toEqual(first);
  });

  it('restores the ordered chat tool surface after a process restart without being overwritten by another scope', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'tool-surface-restart-'));
    const agentId = 'agt_tool_surface_restart';
    const sessionId = 'sess_tool_surface_restart';
    const names = [
      'milestone_list', 'requirement_list', 'task_create', 'shell_execute', 'file_read',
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
      defsFor(agent1)({ ...chatOpts, userMessage: '帮我看下里程碑进度' }));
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

    expect(first).toContain('milestone_list');
    expect(second).toContain('milestone_list');
    expect(second).toEqual(first);
    expect(secondDefs).toEqual(firstDefs);
  });
});
