/**
 * Regressions from the 2026-12-28 12:00 group-chat cache audit.
 *
 * 1. The 100→context-derived rewrite-block change made old persisted
 *    `lastRewriteEpoch` ordinals compare unequal. On a session that had been
 *    idle for days this opened the rewrite gate at an unchanged message count,
 *    appended a state checkpoint, and the next call collapsed it — breaking
 *    the prefix a second time (b03/467/22b9 in the audit).
 * 2. The collapse ran before the newly-created checkpoint was appended, so the
 *    request that wrote a checkpoint still carried both the old and new forms;
 *    the next request's collapse moved the old copy and broke the prefix.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextEngine } from '../src/context-engine.js';
import { MemoryStore } from '../src/memory/store.js';
import type { LLMMessage } from '@markus/shared';

const CKPT = '[SYSTEM] [State checkpoint]';

function storeWithMessages(count: number): { store: MemoryStore; sessionId: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'cache-rewrite-'));
  const store = new MemoryStore(dir);
  const session = store.createSession('agt_cache');
  for (let i = 0; i < count; i++) {
    store.appendMessage(session.id, { role: 'user', content: `m${i}` });
  }
  return { store, sessionId: session.id, dir };
}

const checkpoints = (store: MemoryStore, id: string): LLMMessage[] =>
  store.getRecentMessages(id, 2000).filter((m) => String(m.content).startsWith(CKPT));

describe('history-rewrite block migration', () => {
  it('re-baselines an old 100-grid epoch without unlocking a rewrite on a 488 grid', async () => {
    const { store, sessionId, dir } = storeWithMessages(315);
    try {
      store.setContextSnapshot(sessionId, {
        hashes: {},
        checkpointedHashes: {},
        callsSinceFull: 0,
        // A real persisted snapshot written by the old fixed-100 grid.
        lastRewriteEpoch: 3,
        lastRewriteBlock: 100,
        lastRewriteMessageCount: 315,
      });
      const engine = new ContextEngine();
      await engine.prepareMessages({
        systemPrompt: 'SYS',
        sessionMessages: store.getRecentMessages(sessionId, 2000),
        memory: store,
        sessionId,
        agentId: 'agt_cache',
        modelContextWindow: 1_000_000,
        modelMaxOutput: 32_768,
        volatileState: '## Team Status\nA=1',
        retainLiveContext: true,
      });

      expect(checkpoints(store, sessionId)).toHaveLength(0);
      const snap = store.getContextSnapshot(sessionId);
      expect(snap?.lastRewriteBlock).toBe(488);
      expect(snap?.lastRewriteMessageCount).toBe(315);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still opens the gate after a real compaction shrink', async () => {
    const { store, sessionId, dir } = storeWithMessages(600);
    try {
      store.setContextSnapshot(sessionId, {
        hashes: {},
        checkpointedHashes: {},
        callsSinceFull: 0,
        lastRewriteEpoch: 1,
        lastRewriteBlock: 488,
        lastRewriteMessageCount: 600,
      });
      const engine = new ContextEngine();
      await engine.prepareMessages({
        systemPrompt: 'SYS',
        sessionMessages: store.getRecentMessages(sessionId, 2000).slice(0, 100),
        memory: store,
        sessionId,
        agentId: 'agt_cache',
        modelContextWindow: 1_000_000,
        modelMaxOutput: 32_768,
        volatileState: '## Team Status\nA=1',
        retainLiveContext: true,
      });

      expect(checkpoints(store, sessionId).length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('state-checkpoint collapse runs after the new checkpoint is appended', () => {
  it('sends the final collapsed checkpoint in the same request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cache-rewrite-'));
    const store = new MemoryStore(dir);
    try {
      const session = store.createSession('agt_cache');
      store.appendMessage(session.id, { role: 'user', content: 'go' });
      store.appendMessage(session.id, { role: 'user', content: `${CKPT}\n## Team Status\nA=1` });
      const engine = new ContextEngine();
      const opts = {
        systemPrompt: 'SYS',
        memory: store,
        sessionId: session.id,
        agentId: 'agt_cache',
        modelContextWindow: 1_000_000,
        modelMaxOutput: 32_768,
        volatileState: '## Team Status\nA=2',
        retainLiveContext: true,
      };
      const first = await engine.prepareMessages({
        ...opts,
        sessionMessages: store.getRecentMessages(session.id, 2000),
      });
      const firstCps = first.messages.filter((m) => String(m.content).startsWith(CKPT));
      expect(firstCps).toHaveLength(1);
      expect(String(firstCps[0]!.content)).toContain('A=2');

      // Append one assistant turn (the next request's allowed suffix), with no
      // state change. The previous request must already be a complete prefix.
      store.appendMessage(session.id, { role: 'assistant', content: 'ack' });
      const second = await engine.prepareMessages({
        ...opts,
        sessionMessages: store.getRecentMessages(session.id, 2000),
      });
      expect(second.usage.cacheDiagnostics?.firstDiffIndex).toBeNull();
      expect(second.messages.slice(0, first.messages.length).map((m) => m.content))
        .toEqual(first.messages.map((m) => m.content));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
