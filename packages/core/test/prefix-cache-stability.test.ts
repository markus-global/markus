import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextEngine } from '../src/context-engine.js';
import { MemoryStore } from '../src/memory/store.js';

/**
 * P0-1 / P0-2 / P2-1 (2026-12-15): prefix-cache stability guards.
 *
 * Baseline measured on ~/.markus/llm-logs/2026-12-15.jsonl (report §7 script):
 * 659 adjacent call pairs → 122 real prefix breaks (18.5%), 6.91% of all input
 * chars invalidated. Root causes: [SLOTS]/[CONTEXT SUMMARY] inside the system
 * string (7 breaks), tool-elide (74), checkpoint-collapse (33).
 */

function newStore(): MemoryStore {
  return new MemoryStore(mkdtempSync(join(tmpdir(), 'prefix-cache-')));
}

/**
 * Same comparison the §7 script does: walk the two adjacent message arrays;
 * the FIRST differing index is a break unless the previous array's LAST
 * message is the ephemeral `[Live context]` tail (the allowed "tail stab").
 */
function prefixBreak(
  prev: Array<{ role: string; content: unknown }>,
  next: Array<{ role: string; content: unknown }>,
): boolean {
  const n = Math.min(prev.length, next.length);
  for (let i = 0; i < n; i++) {
    const a = prev[i];
    const b = next[i];
    if (a.role === b.role && JSON.stringify(a.content) === JSON.stringify(b.content)) continue;
    if (i === prev.length - 1 && String(a.content).includes('[Live context]')) return false;
    return true;
  }
  return false;
}

describe('prefix-cache stability (P0-1 / P0-2 / P2-1)', () => {
  it('P0-1: a session_pin write leaves the system string byte-identical', async () => {
    const engine = new ContextEngine();
    const store = newStore();
    const session = store.createSession('agt-A');
    store.appendMessage(session.id, { role: 'user', content: 'hello' } as never);
    store.appendMessage(session.id, { role: 'assistant', content: 'hi' } as never);

    const run = () => engine.prepareMessages({
      systemPrompt: 'You are an agent.',
      sessionMessages: store.getRecentMessages(session.id, 1000),
      memory: store,
      sessionId: session.id,
      agentId: 'agt-A',
      modelContextWindow: 100_000,
      toolDefinitions: [],
    });

    const before = await run();
    store.setSlot(session.id, 'goal', 'pin me');
    const after = await run();

    // Byte-identical system message (role + content) before and after the pin.
    expect(JSON.stringify(before.messages[0])).toBe(JSON.stringify(after.messages[0]));
    // The pinned slot is a message of its own, before the [Live context] tail.
    const slotIdx = after.messages.findIndex(
      (m) => typeof (m as { content?: unknown }).content === 'string'
        && String((m as { content: string }).content).includes('[SLOTS]'),
    );
    expect(slotIdx).toBeGreaterThan(0);
    const tailIdx = after.messages.findIndex(
      (m) => typeof (m as { content?: unknown }).content === 'string'
        && String((m as { content: string }).content).includes('[Live context]'),
    );
    if (tailIdx >= 0) expect(slotIdx).toBeLessThan(tailIdx);
  });

  it('P2-1 guard: the system segment carries no per-turn counter or timestamp', async () => {
    const engine = new ContextEngine();
    const store = newStore();
    const session = store.createSession('agt-A');
    for (let i = 0; i < 30; i++) {
      store.appendMessage(session.id, { role: 'user', content: `s ${i}` } as never);
    }
    store.compactSession(session.id, 3);

    const prepared = await engine.prepareMessages({
      systemPrompt: 'You are an agent.',
      sessionMessages: store.getRecentMessages(session.id, 1000),
      memory: store,
      sessionId: session.id,
      agentId: 'agt-A',
      modelContextWindow: 100_000,
      toolDefinitions: [],
    });
    const sys = String((prepared.messages[0] as { content: string }).content);

    // Structural guard — anything that changes every turn invalidates the
    // whole cached prefix from its byte on.
    expect(sys).not.toMatch(/\d+\s+earlier messages paged out/i);
    expect(sys).not.toMatch(/paged out/i);
    expect(sys).not.toMatch(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/); // ISO timestamps
    expect(sys).not.toMatch(/\[\d{2}:\d{2}:\d{2}\]/); // [hh:mm:ss] stamps
    expect(sys).not.toContain('[SLOTS]');
    expect(sys).not.toContain('[CONTEXT SUMMARY]');
    expect(sys).not.toContain('[Live context]');
    // With no extra inputs the system message is exactly the systemPrompt.
    expect(sys).toBe('You are an agent.');
  });

  it('P0-2: 150 tool messages, 20 consecutive calls → at most 1 prefix break', async () => {
    const engine = new ContextEngine();
    const store = newStore();
    const session = store.createSession('agt-A');
    for (let i = 0; i < 150; i++) {
      if (i % 2 === 0) {
        store.appendMessage(session.id, {
          role: 'assistant',
          content: `call ${i}`,
          toolCalls: [{ id: `c${i}`, name: 'read', arguments: {} }],
        } as never);
      } else {
        store.appendMessage(session.id, {
          role: 'tool',
          content: `result ${i} ${'x'.repeat(2000)}`,
          toolCallId: `c${i - 1}`,
        } as never);
      }
    }

    let breaks = 0;
    let prev: Array<{ role: string; content: unknown }> | undefined;
    for (let call = 0; call < 20; call++) {
      const prepared = await engine.prepareMessages({
        systemPrompt: 'You are an agent.',
        sessionMessages: store.getRecentMessages(session.id, 1000),
        memory: store,
        sessionId: session.id,
        agentId: 'agt-A',
        modelContextWindow: 100_000,
        toolDefinitions: [],
      });
      const cur = prepared.messages as Array<{ role: string; content: unknown }>;
      if (prev && prefixBreak(prev, cur)) breaks++;
      prev = cur;
      // Next turn of the loop: history grows by one assistant + one tool message.
      store.appendMessage(session.id, {
        role: 'assistant',
        content: `reply ${call}`,
        toolCalls: [{ id: `r${call}`, name: 'read', arguments: {} }],
      } as never);
      store.appendMessage(session.id, {
        role: 'tool',
        content: `tool ${call} ${'y'.repeat(2000)}`,
        toolCallId: `r${call}`,
      } as never);
    }
    expect(breaks).toBeLessThanOrEqual(1);
  });

  it('P0-2 fix: view transforms are deterministic — same history ⇒ byte-identical payload on consecutive calls', async () => {
    const engine = new ContextEngine();
    const store = newStore();
    const session = store.createSession('agt-A');
    store.appendMessage(session.id, { role: 'user', content: 'do the thing' } as never);
    store.appendMessage(session.id, { role: 'assistant', content: 'ok' } as never);
    store.appendMessage(session.id, { role: 'user', content: '[SYSTEM] [State checkpoint]\n## Team Status\nA=1' } as never);
    store.appendMessage(session.id, { role: 'assistant', content: 'ok2' } as never);
    store.appendMessage(session.id, { role: 'user', content: '[SYSTEM] [State checkpoint]\n## Team Status\nA=2' } as never);

    const run = () => engine.prepareMessages({
      systemPrompt: 'You are an agent.',
      sessionMessages: store.getRecentMessages(session.id, 1000),
      memory: store,
      sessionId: session.id,
      agentId: 'agt-A',
      modelContextWindow: 100_000,
      toolDefinitions: [],
    });

    const first = await run();
    const second = await run();

    // Same input history ⇒ identical payload. Before the fix the first call ran
    // collapseStateCheckpoints (gate open) and the second skipped it (gate closed),
    // so the canonical checkpoint form flipped and broke the prefix at its index.
    expect(JSON.stringify(second.messages)).toBe(JSON.stringify(first.messages));
    const cps = second.messages.filter((m) =>
      String((m as { content?: unknown }).content ?? '').startsWith('[SYSTEM] [State checkpoint]'));
    expect(cps.length).toBe(1);
  });

  it('restart: the persisted snapshot keeps the payload byte-identical (no fresh checkpoint)', async () => {
    const store = newStore();
    const session = store.createSession('agt-A');
    store.appendMessage(session.id, { role: 'user', content: 'hello' } as never);
    store.appendMessage(session.id, { role: 'assistant', content: 'hi' } as never);
    store.appendMessage(session.id, { role: 'user', content: 'again' } as never);

    const opts = () => ({
      systemPrompt: 'You are an agent.',
      sessionMessages: store.getRecentMessages(session.id, 1000),
      memory: store,
      sessionId: session.id,
      agentId: 'agt-A',
      modelContextWindow: 100_000,
      toolDefinitions: [],
      volatileState: '## Team Status\nA | B',
    });

    const warm = new ContextEngine();
    await warm.prepareMessages(opts());
    const before = await warm.prepareMessages(opts());
    const cpBefore = store
      .getRecentMessages(session.id, 1000)
      .filter((m) => String(m.content).startsWith('[SYSTEM] [State checkpoint]')).length;

    // A fresh engine == a process restart: every in-memory map is empty. Before
    // the snapshot was persisted, the first call after the restart treated every
    // volatile section as changed and appended a fresh state checkpoint, which
    // moved the collapsed blob and broke the cached prefix.
    const restarted = new ContextEngine();
    await restarted.prepareMessages(opts());
    const cpAfter = store
      .getRecentMessages(session.id, 1000)
      .filter((m) => String(m.content).startsWith('[SYSTEM] [State checkpoint]')).length;
    expect(cpAfter).toBe(cpBefore);

    const after = await restarted.prepareMessages(opts());
    expect(JSON.stringify(after.messages)).toBe(JSON.stringify(before.messages));
  });
});
