/**
 * Regression for the 2026-12-19 compaction incident:
 *  - "Latest user intent" in every summary was `[LIVE UPDATE @seq=N] count: 0 none`
 *    (harness synthetic user messages won over the real owner message);
 *  - the count-triggered safety compaction kept 500 messages / 437k tokens and
 *    did not actually free the prompt; retained reasoning was still replayed;
 *  - token pressure had no trigger at all.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/memory/store.js';
import { ContextEngine } from '../src/context-engine.js';
import { isSyntheticMessage } from '../src/turn-boundary.js';
import type { LLMMessage } from '@markus/shared';

let dir: string;
let store: MemoryStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'markus-compaction-fixes-'));
  store = new MemoryStore(dir);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('synthetic messages and compaction summary', () => {
  it('treats the empty C8-B turn-delta and [SLOTS] as harness messages', () => {
    expect(isSyntheticMessage({ role: 'user', content: '[LIVE UPDATE @seq=5]\ncount: 0\nnone' })).toBe(true);
    expect(isSyntheticMessage({ role: 'user', content: '[SLOTS] (agent-managed, not compacted)\n· goal: x' })).toBe(true);
    expect(isSyntheticMessage({ role: 'user', content: '真正的用户请求' })).toBe(false);
  });

  it('keeps the real user intent, not the harness live-update, in the summary', () => {
    const older: LLMMessage[] = [
      { role: 'user', content: '请修复这四个问题' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: '[LIVE UPDATE @seq=2]\ncount: 0\nnone' },
      { role: 'assistant', content: 'working' },
      { role: 'assistant', content: 'more work' },
      { role: 'user', content: '[LIVE UPDATE @seq=5]\ncount: 0\nnone' },
      { role: 'user', content: '[SLOTS] (agent-managed, not compacted)\n· goal: old' },
    ];
    const summary = store.buildHeuristicSummary(older);
    expect(summary).toContain('Latest user intent: 请修复这四个问题');
    expect(summary).not.toContain('Latest user intent: [LIVE UPDATE');
    expect(summary).not.toContain('[LIVE UPDATE @seq=');
  });
});

describe('compaction actually frees the replayed context', () => {
  it('persists the measured context window with the provider reading', async () => {
    const session = store.createSession('agt_reading');
    store.appendMessage(session.id, { role: 'user', content: 'hello' });
    store.appendMessage(session.id, { role: 'assistant', content: 'hi' });

    const engine = new ContextEngine();
    engine.setReadingStore({
      load: (sid) => store.getReportedInputTokens(sid),
      save: (sid, reading) => store.recordReportedInputTokens(sid, reading),
      clear: (sid) => store.clearReportedInputTokens(sid),
    });
    await engine.prepareMessages({
      systemPrompt: 'SYS',
      sessionMessages: store.getRecentMessages(session.id, 1000),
      memory: store,
      sessionId: session.id,
      agentId: 'agt_reading',
      modelContextWindow: 123_456,
      modelMaxOutput: 4_096,
    });
    engine.noteReportedInputTokens(session.id, 4_321);

    const reading = store.getReportedInputTokens(session.id);
    expect(reading).toMatchObject({
      tokens: 4_321,
      messageCount: 2,
      contextWindow: 123_456,
    });
    expect(reading?.outputReserve).toBe(4_096);
    expect(reading?.envelopeHash).toMatch(/^[0-9a-f]{40}$/);
  });

  it('blanks reasoningContent of retained assistant messages (field stays present)', () => {
    const session = store.createSession('agt_c');
    for (let i = 0; i < 6; i++) {
      store.appendMessage(session.id, { role: 'user', content: `u-${i}` });
      store.appendMessage(session.id, {
        role: 'assistant',
        content: `a-${i}`,
        reasoningContent: `think-${i}`,
      });
    }
    const before = store.getRecentMessages(session.id, 1000);
    expect(before.filter((m) => m.reasoningContent).length).toBeGreaterThan(0);

    store.compactSession(session.id, 4);
    const after = store.getRecentMessages(session.id, 1000);
    expect(after.length).toBeGreaterThan(0);
    expect(after.length).toBeLessThanOrEqual(6);
    const assistants = after.filter((m) => m.role === 'assistant');
    expect(assistants.length).toBeGreaterThan(0);
    for (const m of assistants) {
      expect('reasoningContent' in m).toBe(true);
      expect(m.reasoningContent).toBe('');
    }
  });

  it('token pressure at 80% of the reported window triggers compaction', () => {
    const session = store.createSession('agt_t');
    // The retain budget is now token-selected (16% of W−O), so the fixture has
    // to be genuinely large enough for a tail to exceed that budget.
    const big = 'x'.repeat(12_000);
    for (let i = 0; i < 50; i++) {
      store.appendMessage(session.id, { role: 'user', content: `u-${i} ${big}` });
      store.appendMessage(session.id, { role: 'assistant', content: `a-${i} ${big}` });
    }
    expect(store.getRecentMessages(session.id, 1000)).toHaveLength(100);

    store.recordReportedInputTokens(session.id, {
      tokens: 820_000,
      messageCount: 100,
      contextWindow: 1_000_000,
    });
    store.appendMessage(session.id, { role: 'user', content: 'trigger' });

    const after = store.getRecentMessages(session.id, 1000);
    expect(after.length).toBeLessThan(80);
    expect(store.getReportedInputTokens(session.id)).toBeUndefined();
  });

  it('does not token-compact forever on a short tail that is still huge', () => {
    const session = store.createSession('agt_short');
    for (let i = 0; i < 10; i++) {
      store.appendMessage(session.id, { role: 'user', content: `u-${i}` });
      store.appendMessage(session.id, { role: 'assistant', content: `a-${i}` });
    }
    // 20 messages < 80 (= keepLast*2): the guard refuses to compact a tail it
    // cannot shrink further, so a huge short pack does not thrash every call.
    store.recordReportedInputTokens(session.id, {
      tokens: 950_000,
      messageCount: 20,
      contextWindow: 1_000_000,
    });
    store.appendMessage(session.id, { role: 'user', content: 'trigger' });
    expect(store.getRecentMessages(session.id, 1000)).toHaveLength(21);
  });

  it('message-count cap still works and keeps a small tail instead of half the cap', () => {
    const session = store.createSession('agt_count');
    for (let i = 0; i < 1_001; i++) {
      store.appendMessage(session.id, { role: 'user', content: `u-${i}` });
    }
    const after = store.getRecentMessages(session.id, 10_000);
    expect(after.length).toBeLessThan(60);
    expect(after[after.length - 1]!.content).toBe('u-1000');
  });

  it('derives the message-count cap from the 1M window instead of firing at 1000 messages', () => {
    const session = store.createSession('agt_window_1m');
    for (let i = 0; i < 1_000; i++) {
      store.appendMessage(session.id, { role: 'user', content: `u-${i}` });
    }
    // The 2026-12-22 r124 reading: 1000 messages were only 17.6% of a 1M window.
    store.recordReportedInputTokens(session.id, {
      tokens: 171_720,
      messageCount: 1_000,
      contextWindow: 1_000_000,
      outputReserve: 32_768,
    });
    store.appendMessage(session.id, { role: 'user', content: 'u-1000' });

    // Old flat cap: this append had compacted to ~40 messages. Derived cap:
    // floor(800000 / 171720 * 1000) = 4658, so 1001 is still well below it.
    expect(store.getRecentMessages(session.id, 10_000)).toHaveLength(1_001);

    for (let i = 1_001; i < 4_658; i++) {
      store.appendMessage(session.id, { role: 'user', content: `u-${i}` });
    }
    expect(store.getRecentMessages(session.id, 10_000)).toHaveLength(4_658);
    store.appendMessage(session.id, { role: 'user', content: 'u-4658' });
    const after = store.getRecentMessages(session.id, 10_000);
    expect(after.length).toBeLessThan(60);
    expect(after[after.length - 1]!.content).toBe('u-4658');
  });
});
