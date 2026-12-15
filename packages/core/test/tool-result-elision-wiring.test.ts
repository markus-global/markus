/**
 * T3 — the stale-tool-result cost lever must be WIRED, not just implemented.
 *
 * The finding this locks (R3, `docs/architecture/tool-loop-harness.md`):
 * `elideStaleToolResults` existed, was unit-tested, and had ZERO
 * production callers. So this file does not re-test the algorithm (that is
 * `tool-result-elision.test.ts`) — it locks the WIRING and the two leverage points:
 *
 *   1. the request pack (`ContextEngine.prepareMessages`) really elides, with
 *      `CONTEXT_TOOL_RESULT_KEEP_RECENT` / `CONTEXT_TOOL_RESULT_ELIDE_MIN_CHARS`;
 *   2. the durable transcript (`MemoryStore.appendMessage`) elides in the
 *      40–1 000 message band and then compacts above the cap — elide FIRST,
 *      compact LAST.
 *
 * Invariants that must never bend (a violation is a provider 400, not a cheap miss):
 *   - every `toolCallId` survives, and no tool message is left orphaned;
 *   - a tool result below `minChars` is untouched (a stub would cost more);
 *   - the newest `keepRecent` results stay verbatim.
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMMessage } from '@markus/shared';
import { CONTEXT_TOOL_RESULT_KEEP_RECENT, CONTEXT_TOOL_RESULT_ELIDE_MIN_CHARS } from '@markus/shared';
import {
  ELIDED_MARKER,
  elideForRequest,
  elideForStorage,
  toolResultCountBoundary,
} from '../src/tool-result-elision.js';
import { findCurrentTurnStart } from '../src/turn-boundary.js';
import { ContextEngine } from '../src/context-engine.js';
import { MemoryStore } from '../src/memory/store.js';

const msg = (m: Record<string, unknown>) => m as unknown as LLMMessage;
const call = (id: string) => msg({ role: 'assistant', content: '', toolCalls: [{ id, name: 'shell_execute', arguments: {} }] });
const tool = (id: string, chars: number) => msg({ role: 'tool', content: 'x'.repeat(chars), toolCallId: id });
const elidedCount = (messages: LLMMessage[]) =>
  messages.filter((m) => String(m.content).startsWith(ELIDED_MARKER)).length;

/** `rounds` completed (assistant call + tool result) rounds, then one open turn. */
function rounds(n: number, chars = 3000): LLMMessage[] {
  const out: LLMMessage[] = [msg({ role: 'user', content: 'TASK: do the thing' })];
  for (let i = 0; i < n; i++) out.push(call(`c${i}`), tool(`c${i}`, chars));
  out.push(msg({ role: 'user', content: 'next turn' }));
  out.push(call(`c-live`), tool(`c-live`, chars));
  return out;
}

/**
 * A tool_call_id must always be answered. This is the assertion the whole feature
 * is wrapped around: elision changes content, never the pairing.
 */
function orphans(messages: LLMMessage[]): { called: string[]; answered: string[] } {
  const called: string[] = [];
  const answered: string[] = [];
  for (const m of messages) {
    for (const tc of m.toolCalls ?? []) called.push(tc.id);
    const id = (m as { toolCallId?: string }).toolCallId;
    if (m.role === 'tool' && id) answered.push(id);
  }
  return { called, answered };
}

describe('toolResultCountBoundary', () => {
  it('protects exactly the newest `keep` tool messages, whatever the turn shape', () => {
    const messages = rounds(12);
    const boundary = toolResultCountBoundary(messages, CONTEXT_TOOL_RESULT_KEEP_RECENT);
    const toolIndices = messages.map((m, i) => (m.role === 'tool' ? i : -1)).filter((i) => i >= 0);
    expect(toolIndices.length).toBe(13);
    // Boundary = index of the 8th-newest tool message.
    expect(boundary).toBe(toolIndices[toolIndices.length - CONTEXT_TOOL_RESULT_KEEP_RECENT]);
    // Everything at/after it is protected; everything before it is eligible.
    expect(toolIndices.filter((i) => i >= boundary)).toHaveLength(CONTEXT_TOOL_RESULT_KEEP_RECENT);
  });

  it('returns 0 when a session has fewer tool results than the window', () => {
    expect(toolResultCountBoundary(rounds(2), CONTEXT_TOOL_RESULT_KEEP_RECENT)).toBe(0);
  });

  it('with keep=0 the boundary is past the end, i.e. everything is eligible', () => {
    const messages = rounds(3);
    expect(toolResultCountBoundary(messages, 0)).toBe(messages.length);
  });
});

describe('elideForRequest — the live pack', () => {
  it('elides stale results before the current turn and leaves the turn alone', () => {
    const messages = rounds(12);
    const turnStart = findCurrentTurnStart(messages);
    const { messages: out, elided } = elideForRequest(messages, turnStart, {
      keepRecent: CONTEXT_TOOL_RESULT_KEEP_RECENT,
      minChars: CONTEXT_TOOL_RESULT_ELIDE_MIN_CHARS,
    });

    // 12 stale eligible results, newest 8 kept ⇒ 4 elided.
    expect(elided).toBe(4);
    expect(elidedCount(out)).toBe(4);
    // The current turn's own result is untouched.
    const live = out[out.length - 1]!;
    expect(String(live.content)).toBe('x'.repeat(3000));
    // Nothing was added or removed.
    expect(out).toHaveLength(messages.length);
  });

  it('honours minChars — a small result is never replaced by a stub', () => {
    const messages = rounds(12, 300);
    const { elided } = elideForRequest(messages, findCurrentTurnStart(messages), {
      keepRecent: CONTEXT_TOOL_RESULT_KEEP_RECENT,
      minChars: CONTEXT_TOOL_RESULT_ELIDE_MIN_CHARS,
    });
    expect(elided).toBe(0);
  });

  it('never orphans a tool_call_id', () => {
    const messages = rounds(12);
    const { messages: out } = elideForRequest(messages, findCurrentTurnStart(messages), {
      keepRecent: CONTEXT_TOOL_RESULT_KEEP_RECENT,
      minChars: CONTEXT_TOOL_RESULT_ELIDE_MIN_CHARS,
    });
    const { called, answered } = orphans(out);
    expect(called.length).toBeGreaterThan(0);
    expect(new Set(answered)).toEqual(new Set(called));
    // And the ids are still the ORIGINAL ones, in order.
    expect(answered).toEqual(called);
  });
});

describe('elideForStorage — the durable transcript', () => {
  it('elides across turns, including a long single turn (the 250-call case)', () => {
    // ONE turn with 20 huge tool results: the shape that actually costs 175k/call.
    const messages: LLMMessage[] = [msg({ role: 'user', content: 'TASK: big turn' })];
    for (let i = 0; i < 20; i++) messages.push(call(`c${i}`), tool(`c${i}`, 4000));

    // A turn-scoped pass finds NOTHING eligible here — the last user message is index 0.
    expect(elideForRequest(messages, findCurrentTurnStart(messages), {
      keepRecent: CONTEXT_TOOL_RESULT_KEEP_RECENT,
      minChars: CONTEXT_TOOL_RESULT_ELIDE_MIN_CHARS,
    }).elided).toBe(0);

    // The age-window pass does the work: 20 - 8 = 12 elided.
    const { messages: out, elided, freedChars } = elideForStorage(messages, {
      keepRecent: CONTEXT_TOOL_RESULT_KEEP_RECENT,
      minChars: CONTEXT_TOOL_RESULT_ELIDE_MIN_CHARS,
    });
    expect(elided).toBe(12);
    // Head+tail are kept (dsh pruner shape) — the freed amount is the omitted middle,
    // not the whole result.
    expect(freedChars).toBeGreaterThan(12 * 1000);
    expect(freedChars).toBeLessThan(12 * 4000);
    expect(elidedCount(out)).toBe(12);
    expect(out).toHaveLength(messages.length);
    const { called, answered } = orphans(out);
    expect(answered).toEqual(called);
  });
});

describe('ContextEngine.prepareMessages — wiring', () => {
  const engine = new ContextEngine();
  const memory = { serializeSlots: () => '', serializeSummary: () => '' } as never;

  async function pack(sessionMessages: LLMMessage[]) {
    return engine.prepareMessages({
      systemPrompt: 'SYSTEM_PROMPT',
      sessionMessages,
      memory,
      sessionId: 'sess_elide',
      modelContextWindow: 1_000_000,
      // Above the pressure line (75% of the usable budget): elision is gated on load.
      reportedInputTokens: 800_000,
    });
  }

  it('the request pack it builds actually contains elided results', async () => {
    const prepared = await pack(rounds(12));
    expect(elidedCount(prepared.messages)).toBe(4);
    expect(engine.getLastElisionStats('sess_elide')).toMatchObject({ elided: 4 });
  });

  it('stays a no-op when everything is recent (no gratuitous rewriting)', async () => {
    const prepared = await pack(rounds(2));
    expect(elidedCount(prepared.messages)).toBe(0);
    expect(engine.getLastElisionStats('sess_elide')).toEqual({ elided: 0, freedChars: 0 });
  });
});

describe('MemoryStore — session cap: elide first, compact last', () => {
  let tmp: string;
  let store: MemoryStore;

  const seed = (count: number) => {
    store.getOrCreateSession('agent-1', 'sess_cap');
    for (let i = 0; i < count; i++) {
      store.appendMessage('sess_cap', call(`c${i}`));
      store.appendMessage('sess_cap', tool(`c${i}`, 4000));
    }
  };

  /** The invariant every path must keep: no orphaned tool_call_id, ever. */
  const expectPaired = (messages: LLMMessage[]) => {
    const { called, answered } = orphans(messages);
    expect(new Set(answered)).toEqual(new Set(called));
    expect(answered).toHaveLength(called.length);
  };

  it('elides the stale bulk but keeps the message count and every tool_call_id', () => {
    tmp = mkdtempSync(join(tmpdir(), 'markus-t3-'));
    store = new MemoryStore(tmp);
    try {
      // 12 rounds = 24 messages, still under SESSION_ELIDE_AT(40) ⇒ nothing touched.
      seed(12);
      const untouched = store.getRecentMessages('sess_cap', 10_000);
      expect(untouched).toHaveLength(24);
      expect(elidedCount(untouched)).toBe(0);

      // P0-2 (2026-12-15): durable-history elision is a REWRITE and now rides
      // the same `history-window` block gate as the request path — it fires
      // when the transcript crosses a 100-message boundary, NOT on the first
      // append past SESSION_ELIDE_AT (40) (that rewrote stored history
      // mid-block and broke the cached prefix).
      // 50 rounds = 100 messages ⇒ one boundary crossed: newest 8 tool results
      // verbatim, the other 42 stubbed, message count unchanged.
      for (let i = 12; i < 50; i++) {
        store.appendMessage('sess_cap', call(`c${i}`));
        store.appendMessage('sess_cap', tool(`c${i}`, 4000));
      }
      const messages = store.getRecentMessages('sess_cap', 10_000);
      expect(messages).toHaveLength(100);
      expect(elidedCount(messages)).toBe(42);
      // The newest 8 results are still verbatim: the working set is never sacrificed.
      expect(messages.slice(-16).filter((m) => m.role === 'tool' && String(m.content) === 'x'.repeat(4000))).toHaveLength(8);
      expectPaired(messages);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('compacts above the cap instead of growing unbounded', () => {
    tmp = mkdtempSync(join(tmpdir(), 'markus-t3-'));
    store = new MemoryStore(tmp);
    try {
      // Cap = 1 000 messages. 501 rounds = 1 002 messages: the append that crosses
      // the cap must run elide-then-compact instead of simply growing.
      seed(501);
      const after = store.getRecentMessages('sess_cap', 10_000);
      expect(after.length).toBeLessThanOrEqual(510); // keepLast = cap / 2 (+ summary block)
      expectPaired(after);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
