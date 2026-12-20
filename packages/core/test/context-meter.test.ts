/**
 * C0/C1 — a provider-reported prompt reading is reusable only for the same
 * request envelope, and the context hint carries a real token breakdown.
 */

import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getTextContent, type LLMMessage } from '@markus/shared';
import { ContextEngine } from '../src/context-engine.js';
import { MemoryStore } from '../src/memory/store.js';
import {
  estimateContextBreakdown,
  fingerprintEnvelope,
  formatContextBreakdown,
} from '../src/context-meter.js';
import { SmartTokenCounter } from '../src/token-counter.js';

const tools = [{
  name: 'shell_execute',
  description: 'run a command',
  inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
}];

function setup() {
  const store = new MemoryStore(mkdtempSync(join(tmpdir(), 'ctx-meter-')));
  const session = store.createSession('agt_m');
  const engine = new ContextEngine({ tokenCounter: new SmartTokenCounter() });
  engine.setReadingStore({
    load: (sid) => store.getReportedInputTokens?.(sid),
    save: (sid, reading) => store.recordReportedInputTokens?.(sid, reading),
    clear: (sid) => store.clearReportedInputTokens?.(sid),
  });
  store.appendMessage(session.id, { role: 'user', content: 'hi there' });
  store.appendMessage(session.id, { role: 'assistant', content: 'hello' });
  const pack = (extra: Record<string, unknown> = {}) => engine.prepareMessages({
    systemPrompt: 'You are an agent.',
    sessionMessages: store.getRecentMessages(session.id, 1000),
    memory: store,
    sessionId: session.id,
    agentId: 'agt_m',
    modelContextWindow: 200_000,
    modelMaxOutput: 8_000,
    toolDefinitions: tools,
    requestProvider: 'deepseek',
    requestModel: 'deepseek-v4-flash',
    ...extra,
  });
  return { store, session, engine, pack };
}

describe('context envelope fingerprint', () => {
  it('changes with model/tool/system but is stable for the same request', () => {
    const base = fingerprintEnvelope({
      provider: 'deepseek', model: 'm', contextWindow: 1_000_000,
      systemPrompt: 'S', toolDefinitions: tools,
    });
    expect(fingerprintEnvelope({
      provider: 'deepseek', model: 'm', contextWindow: 1_000_000,
      systemPrompt: 'S', toolDefinitions: tools,
    })).toBe(base);
    expect(fingerprintEnvelope({
      provider: 'deepseek', model: 'other', contextWindow: 1_000_000,
      systemPrompt: 'S', toolDefinitions: tools,
    })).not.toBe(base);
    expect(fingerprintEnvelope({
      provider: 'deepseek', model: 'm', contextWindow: 1_000_000,
      systemPrompt: 'S2', toolDefinitions: tools,
    })).not.toBe(base);
    expect(fingerprintEnvelope({
      provider: 'deepseek', model: 'm', contextWindow: 1_000_000,
      systemPrompt: 'S', toolDefinitions: [{ ...tools[0]!, description: 'changed' }],
    })).not.toBe(base);
  });
});

describe('context token breakdown', () => {
  it('counts reasoning, tool calls and tool results that chars alone miss', () => {
    const messages: LLMMessage[] = [
      { role: 'user', content: 'ask' },
      {
        role: 'assistant', content: 'answer', reasoningContent: 'think '.repeat(100),
        toolCalls: [{ id: 'c1', name: 'x', arguments: { command: 'y'.repeat(400) } }],
      },
      { role: 'tool', content: 'z'.repeat(10_000), toolCallId: 'c1' },
    ];
    const b = estimateContextBreakdown({
      messages, systemPrompt: 'SYS', toolDefinitions: tools, counter: new SmartTokenCounter(),
    });
    expect(b.reasoning).toBeGreaterThan(50);
    expect(b.toolCalls).toBeGreaterThan(50);
    expect(b.toolResults).toBeGreaterThan(2_000);
    expect(b.system).toBeGreaterThan(0);
    expect(b.tools).toBeGreaterThan(0);
    expect(b.total).toBe(
      b.system + b.tools + b.user + b.assistant + b.toolCalls + b.toolResults + b.reasoning,
    );
    expect(formatContextBreakdown(b)).toContain('tool-results');
    expect(formatContextBreakdown(b)).toContain('%');
  });

  it('prices pinned summary/slots and the volatile [Live context] tail in the final meter', async () => {
    const { pack } = setup();
    const p = await pack({
      summarySegment: `[CONTEXT SUMMARY] ${'summary token '.repeat(500)}`,
      slotsSegment: `[SLOTS] ${'slot token '.repeat(200)}`,
      volatileState: `[SYSTEM] [Live context]\n${'live token '.repeat(300)}`,
    });
    // The first hint draft only priced history; usage must describe the full
    // outgoing pack, including fixed segments and the volatile tail.
    expect(p.usage.breakdown?.total).toBe(p.usage.estimatedInputTokens);
    expect(p.usage.estimatedInputTokens).toBeGreaterThan(600);
    expect(p.usage.breakdown!.user).toBeGreaterThan(500);
  });
});

describe('provider reading anchored to the request envelope', () => {
  it('reuses the reading only while model/tools/system are identical', async () => {
    const { engine, pack, store } = setup();
    const first = await pack();
    engine.noteReportedInputTokens(first.sessionId!, 50_000);

    const same = await pack();
    expect(same.usage.usageSource).toBe('reported');
    expect(same.usage.reportedInputTokens).toBe(50_000);
    expect(same.usage.baseline).toBe('reported');
    expect(same.usage.estimatedInputTokens).toBeGreaterThan(0);
    expect(same.usage.breakdown?.total).toBe(same.usage.estimatedInputTokens);
    expect(same.contextHint).toContain('tools ');
    expect(same.contextHint).toContain('system ');
    expect(same.contextHint).toContain('est ');

    const changedSystem = await pack({ systemPrompt: 'You are a different agent.' });
    expect(changedSystem.usage.usageSource).toBe('pending');
    expect(changedSystem.usage.reportedInputTokens).toBeUndefined();
    expect(changedSystem.usage.baseline).toBe('estimated');
    expect(changedSystem.contextHint).toContain('CONTEXT pending');
    // The durable copy is cleared on envelope mismatch too, so MemoryStore's
    // auto-compaction cannot later act on another model's reading.
    expect(store.getReportedInputTokens(first.sessionId!)).toBeUndefined();

    // The mismatching pack drops the old reading; it cannot leak back later.
    const sameAgain = await pack();
    expect(sameAgain.usage.usageSource).toBe('pending');
  });

  it('keeps the reading when the append-only history grows (same envelope)', async () => {
    const { store, session, engine, pack } = setup();
    await pack();
    engine.noteReportedInputTokens(session.id, 60_000);
    store.appendMessage(session.id, { role: 'user', content: 'one more question' });
    const grown = await pack();
    expect(grown.usage.usageSource).toBe('reported');
    expect(grown.usage.reportedInputTokens).toBe(60_000);
  });
});

describe('stale reading after auto-compaction', () => {
  it('does not reuse a pre-compaction reading when the retained count equals the old count', async () => {
    const store = new MemoryStore(mkdtempSync(join(tmpdir(), 'ctx-stale-')));
    const session = store.createSession('agt_stale');
    const engine = new ContextEngine({ tokenCounter: new SmartTokenCounter() });
    engine.setReadingStore({
      load: (sid) => store.getReportedInputTokens?.(sid),
      save: (sid, reading) => store.recordReportedInputTokens?.(sid, reading),
      clear: (sid) => store.clearReportedInputTokens?.(sid),
    });
    store.appendMessage(session.id, { role: 'user', content: 'opening' });
    store.appendMessage(session.id, { role: 'user', content: 'x'.repeat(200_000) });
    for (let i = 0; i < 8; i++) {
      store.appendMessage(session.id, { role: i % 2 ? 'assistant' : 'user', content: `small-${i}` });
    }
    const prepare = () => engine.prepareMessages({
      systemPrompt: 'S',
      sessionMessages: store.getRecentMessages(session.id, 1000),
      memory: store,
      sessionId: session.id,
      modelContextWindow: 200_000,
      modelMaxOutput: 8_000,
      toolDefinitions: [],
      requestProvider: 'deepseek',
      requestModel: 'm',
    });
    await prepare();
    engine.noteReportedInputTokens(session.id, 180_000);
    expect(store.getReportedInputTokens(session.id)?.tokens).toBe(180_000);

    // Appending one message trips token pressure; auto-compaction flushes one
    // old message, leaving 10 retained = the count the old reading measured.
    store.appendMessage(session.id, { role: 'user', content: 'trigger' });
    expect(store.getReportedInputTokens(session.id)).toBeUndefined();
    expect(store.getRecentMessages(session.id, 1000)).toHaveLength(10);

    const next = await prepare();
    expect(next.usage.reportedInputTokens).toBeUndefined();
    expect(next.usage.usageSource).toBe('pending');
  });
});

describe('compaction summary input uses the actual transformed prefix', () => {
  it('replays the elided tool-result view that the last request actually sent', async () => {
    const store = new MemoryStore(mkdtempSync(join(tmpdir(), 'ctx-elided-prefix-')));
    const session = store.createSession('agt_elided');
    const engine = new ContextEngine({ tokenCounter: new SmartTokenCounter() });
    store.appendMessage(session.id, { role: 'user', content: 'old task' });
    for (let i = 0; i < 9; i++) {
      store.appendMessage(session.id, {
        role: 'assistant', content: '',
        toolCalls: [{ id: `c${i}`, name: 'file_read', arguments: { path: `f${i}.ts` } }],
      });
      store.appendMessage(session.id, { role: 'tool', content: `RESULT-${i} ${'z'.repeat(3000)}`, toolCallId: `c${i}` });
    }
    store.appendMessage(session.id, { role: 'user', content: 'current question' });
    const raw = store.getRecentMessages(session.id, 1000);
    const prepared = await engine.prepareMessages({
      systemPrompt: 'SYS',
      sessionMessages: raw,
      memory: store,
      sessionId: session.id,
      agentId: 'agt_elided',
      modelContextWindow: 200_000,
      modelMaxOutput: 8_000,
      // High enough to open the stale-tool-result elision gate (>=75%).
      reportedInputTokens: 160_000,
      toolDefinitions: [],
      requestProvider: 'deepseek',
      requestModel: 'm',
    });
    expect(prepared.usage.reasoningElided ?? 0).toBeGreaterThanOrEqual(0);
    expect(prepared.messages[1]!.role).toBe('user');
    // The transformed view differs from raw history by at least one elided tool result.
    expect(JSON.stringify(prepared.messages)).toContain('[tool result elided');
    const summaryInput = engine.getCompactionSummaryInput(session.id, raw, raw.length);
    expect(summaryInput).toHaveLength(raw.length);
    expect(summaryInput).toEqual(prepared.messages.slice(1, 1 + raw.length));
    expect(summaryInput.some((m) => getTextContent(m.content).startsWith('[tool result elided'))).toBe(true);
  });
});
