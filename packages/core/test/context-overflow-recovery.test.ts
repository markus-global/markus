/**
 * C4 — confirmed CONTEXT-WINDOW overflow → one maximal compaction → one retry.
 * A normal network/auth failure must not be treated as overflow.
 */

import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMMessage, LLMRequest, RoleTemplate } from '@markus/shared';
import { Agent } from '../src/agent.js';
import type { LLMRouter } from '../src/llm/router.js';

const role: RoleTemplate = {
  id: 'test-role', name: 'Test Role', description: 'test', category: 'engineering',
  systemPrompt: 'You are a test agent.', defaultSkills: [], heartbeatChecklist: '',
  defaultPolicies: [], builtIn: false,
};

function overflowError(): Error {
  return new Error('context_length_exceeded: maximum context length is 1000000 tokens');
}

function setup(chatImpl: (request: LLMRequest) => Promise<unknown>, initial?: LLMMessage[]) {
  const chat = vi.fn(chatImpl);
  const router = {
    chat,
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
  const agent = new Agent({
    config: {
      id: 'agt_overflow_test', name: 'Overflow Agent', roleId: 'test-role',
      llmConfig: { modelMode: 'custom', primary: 'test' }, createdAt: new Date().toISOString(),
    } as never,
    role, llmRouter: router, dataDir: mkdtempSync(join(tmpdir(), 'agent-overflow-')),
  });
  const mem = agent.getMemory();
  const session = mem.createSession(agent.id);
  if (initial) {
    for (const m of initial) mem.appendMessage(session.id, m);
  } else {
    for (let i = 0; i < 30; i++) {
      mem.appendMessage(session.id, { role: 'user', content: `user ${i} `.repeat(100) });
      mem.appendMessage(session.id, { role: 'assistant', content: `assistant ${i} `.repeat(100) });
    }
  }
  return { agent, chat, mem, session };
}

async function prepare(agent: Agent, sessionId: string) {
  const mem = agent.getMemory();
  const prepared = await agent.getContextEngine().prepareMessages({
    systemPrompt: 'SYSTEM',
    sessionMessages: mem.getRecentMessages(sessionId, 1000),
    memory: mem,
    sessionId,
    agentId: agent.id,
    modelContextWindow: 200_000,
    modelMaxOutput: 8_000,
    requestProvider: 'test',
    requestModel: 'test-model',
    toolDefinitions: [],
  });
  return prepared;
}

describe('context overflow recovery', () => {
  it('compacts the session once and retries the call with the rebuilt prompt', async () => {
    let first = true;
    const { agent, chat, mem, session } = setup(async () => {
      if (first) { first = false; throw overflowError(); }
      return { content: 'retry ok', finishReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 } };
    });
    const prepared = await prepare(agent, session.id);
    const before = mem.getRecentMessages(session.id, 10_000).length;
    const request: LLMRequest = {
      messages: prepared.messages,
      metadata: { agentId: agent.id, sessionId: session.id },
    };
    const res = await (agent as unknown as {
      llmChat: (r: LLMRequest, p: string, o: { sessionId: string }) => Promise<{ content: string }>;
    }).llmChat(request, 'test', { sessionId: session.id });

    expect(res.content).toBe('retry ok');
    expect(chat).toHaveBeenCalledTimes(2);
    const second = chat.mock.calls[1]![0] as LLMRequest;
    expect(second.messages.length).toBeLessThan(prepared.messages.length);
    expect(mem.getRecentMessages(session.id, 10_000).length).toBeLessThan(before);
    expect(mem.serializeSummary(session.id)).toContain('history paged out earlier');
  });

  it('does not compact or retry on a normal network error', async () => {
    const { agent, chat, mem, session } = setup(async () => { throw new Error('ECONNRESET fetch failed'); });
    const prepared = await prepare(agent, session.id);
    const before = mem.getRecentMessages(session.id, 10_000).length;
    const request: LLMRequest = { messages: prepared.messages, metadata: { sessionId: session.id } };
    await expect((agent as unknown as {
      llmChat: (r: LLMRequest, p: string, o: { sessionId: string }) => Promise<unknown>;
    }).llmChat(request, 'test', { sessionId: session.id })).rejects.toThrow(/ECONNRESET/);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(mem.getRecentMessages(session.id, 10_000).length).toBe(before);
  });

  it('keeps the trailing assistant tool-call/result group instead of paging out the whole transcript', async () => {
    let first = true;
    const { agent, chat, mem, session } = setup(async () => {
      if (first) { first = false; throw overflowError(); }
      return { content: 'retry ok', finishReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 } };
    }, [
      { role: 'user', content: 'do the task' },
      {
        role: 'assistant', content: '',
        toolCalls: [
          { id: 'c1', name: 'x', arguments: {} },
          { id: 'c2', name: 'y', arguments: {} },
        ],
      },
      { role: 'tool', content: 'result a', toolCallId: 'c1' },
      { role: 'tool', content: 'result b', toolCallId: 'c2' },
    ]);
    const prepared = await prepare(agent, session.id);
    const request: LLMRequest = { messages: prepared.messages, metadata: { sessionId: session.id } };
    await (agent as unknown as {
      llmChat: (r: LLMRequest, p: string, o: { sessionId: string }) => Promise<{ content: string }>;
    }).llmChat(request, 'test', { sessionId: session.id });

    const retained = mem.getRecentMessages(session.id, 1000);
    expect(retained.length).toBe(3);
    expect(retained[0]!.role).toBe('assistant');
    expect(retained.some((m) => m.role === 'tool' && m.toolCallId === 'c1')).toBe(true);
    expect(retained.some((m) => m.role === 'tool' && m.toolCallId === 'c2')).toBe(true);
    const retry = chat.mock.calls[1]![0] as LLMRequest;
    expect(retry.messages.some((m) => m.role === 'tool' && m.toolCallId === 'c1')).toBe(true);
  });

  it('uses the request metadata session over a stale options.sessionId', async () => {
    let first = true;
    const { agent, chat, mem, session } = setup(async () => {
      if (first) { first = false; throw overflowError(); }
      return { content: 'retry ok', finishReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 } };
    });
    const other = mem.createSession(agent.id);
    for (let i = 0; i < 5; i++) {
      mem.appendMessage(other.id, { role: 'user', content: `other ${i}` });
    }
    const prepared = await prepare(agent, session.id);
    const before = mem.getRecentMessages(session.id, 10_000).length;
    const request: LLMRequest = {
      messages: prepared.messages,
      metadata: { agentId: agent.id, sessionId: session.id },
    };
    await (agent as unknown as {
      llmChat: (r: LLMRequest, p: string, o: { sessionId: string }) => Promise<{ content: string }>;
    }).llmChat(request, 'test', { sessionId: other.id });

    expect(chat).toHaveBeenCalledTimes(2);
    expect(mem.getRecentMessages(other.id, 1000)).toHaveLength(5);
    expect(mem.getRecentMessages(session.id, 10_000).length).toBeLessThan(before);
  });
});
