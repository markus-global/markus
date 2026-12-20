/**
 * C3 — handoff summary framing, shrink validation, and the commit gate that
 * refuses a summary when the compaction span changed during the async call.
 */

import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMMessage } from '@markus/shared';
import {
  COMPACTION_INSTRUCTION,
  frameCompactionSummary,
  validateCompactionSummary,
} from '../src/compaction-summary.js';
import { SmartTokenCounter } from '../src/token-counter.js';
import { MemoryStore } from '../src/memory/store.js';
import { Agent } from '../src/agent.js';
import type { LLMRouter } from '../src/llm/router.js';
import type { RoleTemplate } from '@markus/shared';
import { ContextEngine } from '../src/context-engine.js';

describe('compaction instruction / framing / validation', () => {
  it('keeps the DSH handoff fields and the no-tool instruction', () => {
    expect(COMPACTION_INSTRUCTION).toContain('Current progress and key decisions made');
    expect(COMPACTION_INSTRUCTION).toContain('What remains to be done');
    expect(COMPACTION_INSTRUCTION).toContain('do not call any tool');
    expect(COMPACTION_INSTRUCTION).toContain('<compacted-summary>');
  });

  it('frames the summary once and is idempotent', () => {
    const once = frameCompactionSummary('progress so far');
    expect(once).toContain('<compacted-summary>');
    expect(once).toContain('</compacted-summary>');
    expect(once).toContain('established background');
    expect(frameCompactionSummary(once)).toBe(once);
    expect(frameCompactionSummary('   ')).toBe('');
  });

  it('accepts a smaller summary and rejects empty or larger ones', () => {
    const counter = new SmartTokenCounter();
    const removed: LLMMessage[] = [
      { role: 'user', content: 'x'.repeat(4000) },
      { role: 'assistant', content: 'y'.repeat(4000) },
    ];
    expect(validateCompactionSummary('short handoff', removed, counter).ok).toBe(true);
    expect(validateCompactionSummary('', removed, counter).ok).toBe(false);
    expect(validateCompactionSummary('z'.repeat(20_000), removed, counter).ok).toBe(false);
  });
});

describe('MemoryStore commit gate for an LLM summary', () => {
  const freshStore = () => new MemoryStore(mkdtempSync(join(tmpdir(), 'compact-summary-')));

  function seed(store: MemoryStore) {
    const session = store.createSession('agt_summary');
    for (let i = 0; i < 10; i++) {
      store.appendMessage(session.id, { role: 'user', content: `u-${i}` });
      store.appendMessage(session.id, { role: 'assistant', content: `a-${i}` });
    }
    return session.id;
  }

  it('previews the exact span and uses an override only when the flush count still matches', () => {
    const store = freshStore();
    const id = seed(store);
    const preview = store.previewCompaction(id, 4);
    expect(preview.found).toBe(true);
    expect(preview.flushedCount).toBeGreaterThan(0);
    expect(preview.older).toHaveLength(preview.flushedCount);

    const summaryOverride = 'HANDOFF: decisions, constraints, next step.';
    const res = store.compactSession(id, 4, {
      summaryOverride,
      expectedFlushedCount: preview.flushedCount,
    });
    expect(res.summarySource).toBe('llm');
    expect(res.summary).toBe(summaryOverride);
    expect(store.serializeSummary(id)).toContain('HANDOFF: decisions');
  });

  it('falls back to heuristic when the span changed during the async summary call', () => {
    const store = freshStore();
    const id = seed(store);
    const preview = store.previewCompaction(id, 4);
    const res = store.compactSession(id, 4, {
      summaryOverride: 'STALE: describes a different span',
      expectedFlushedCount: preview.flushedCount + 1,
    });
    expect(res.summarySource).toBe('heuristic');
    expect(res.summary).not.toContain('STALE');
    expect(store.serializeSummary(id)).not.toContain('STALE');
  });

  it('persists an LLM handoff with its markdown/newlines intact and within the prompt cap', () => {
    const store = freshStore();
    const id = seed(store);
    const preview = store.previewCompaction(id, 4);
    const markdown = `HANDOFF\n- decision: keep the cache stable\n- next: verify the retry\n${'detail '.repeat(300)}`;
    const res = store.compactSession(id, 4, {
      summaryOverride: markdown,
      expectedFlushedCount: preview.flushedCount,
    });
    expect(res.summarySource).toBe('llm');
    const segment = store.serializeSummary(id);
    expect(segment).toContain('HANDOFF\n- decision: keep the cache stable');
    expect(segment).toContain('- next: verify the retry');
    expect(segment).toContain('detail detail');
  });
});

describe('Agent.compactSessionWithSummary — warm-prefix request shape', () => {
  it('replays system/tools, ends with the instruction, and stores the framed summary', async () => {
    const role: RoleTemplate = {
      id: 'test-role', name: 'Test Role', description: 'test', category: 'engineering',
      systemPrompt: 'You are a test agent.', defaultSkills: [], heartbeatChecklist: '',
      defaultPolicies: [], builtIn: false,
    };
    const chat = vi.fn(async (request: { messages: LLMMessage[] }) => ({
      content: request.messages.some((m) => m.role === 'user' && String(m.content).includes('CONTEXT CHECKPOINT COMPACTION'))
        ? 'HANDOFF: finished the first part; next read config.'
        : 'unused',
      finishReason: 'end_turn',
      usage: { inputTokens: 100, outputTokens: 20 },
    }));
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
    const dir = mkdtempSync(join(tmpdir(), 'agent-compact-summary-'));
    const agent = new Agent({
      config: {
        id: 'agt_summary_test', name: 'Summary Agent', roleId: 'test-role',
        llmConfig: { modelMode: 'custom', primary: 'test' }, createdAt: new Date().toISOString(),
      } as never,
      role, llmRouter: router, dataDir: dir,
    });
    const mem = agent.getMemory();
    const session = mem.createSession(agent.id);
    for (let i = 0; i < 12; i++) {
      mem.appendMessage(session.id, { role: 'user', content: `user message ${i} `.repeat(20) });
      mem.appendMessage(session.id, { role: 'assistant', content: `assistant answer ${i} `.repeat(20) });
    }
    const systemPrompt = 'SYSTEM FRAME FOR SUMMARY';
    const summaryTools = [{
      name: 'dummy_tool', description: 'dummy', inputSchema: { type: 'object', properties: {} },
    }];
    const firstPack = await agent.getContextEngine().prepareMessages({
      systemPrompt,
      sessionMessages: mem.getRecentMessages(session.id, 1000),
      memory: mem,
      sessionId: session.id,
      agentId: agent.id,
      modelContextWindow: 200_000,
      modelMaxOutput: 8_000,
      requestProvider: 'test',
      requestModel: 'test-model',
      toolDefinitions: summaryTools,
    });
    const preview = mem.previewCompaction(session.id, 4);

    const res = await agent.compactSessionWithSummary(session.id, 4);
    expect(res.summarySource).toBe('llm');
    expect(res.flushedCount).toBeGreaterThan(0);
    expect(mem.serializeSummary(session.id)).toContain('<compacted-summary>');
    expect(chat).toHaveBeenCalledTimes(1);
    const request = chat.mock.calls[0]![0] as {
      messages: LLMMessage[];
      metadata?: { purpose?: string };
      tools?: unknown;
    };
    expect(request.messages[0]!.role).toBe('system');
    expect(request.messages[0]!.content).toBe(systemPrompt);
    expect(String(request.messages.at(-1)!.content)).toContain('CONTEXT CHECKPOINT COMPACTION');
    expect(request.metadata?.purpose).toBe('compaction');
    expect(request.tools).toEqual(summaryTools);
    // Same replayed prefix as the last real request (the DSH cache-reusing shape).
    expect(request.messages.slice(0, 1 + preview.flushedCount)).toEqual(
      firstPack.messages.slice(0, 1 + preview.flushedCount),
    );
  });
});

describe('ContextEngine fallback frame (restart / evicted session)', () => {
  it('supplies session id, effective model and prior summary when no prepared frame exists', async () => {
    const engine = new ContextEngine();
    let seenFrame: unknown;
    engine.setLLMSummarizer(async (_messages, frame) => {
      seenFrame = frame;
      return 'fallback handoff';
    });
    const older: LLMMessage[] = [{ role: 'user', content: 'old message' }];
    const res = await engine.summarizeCompactionFor('sess_restart', older, {
      provider: 'deepseek',
      model: 'm',
      summarySegment: '[CONTEXT SUMMARY] prior facts',
    });
    expect(res).toBe('fallback handoff');
    expect(seenFrame).toMatchObject({
      sessionId: 'sess_restart',
      systemPrompt: '',
      provider: 'deepseek',
      model: 'm',
      summarySegment: '[CONTEXT SUMMARY] prior facts',
    });
    // Without a stored prepared view, the raw span is the only safe input.
    expect(engine.getCompactionSummaryInput('sess_restart', older, 1)).toEqual(older);
  });
});
