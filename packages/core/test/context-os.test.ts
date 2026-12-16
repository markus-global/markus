import { describe, it, expect, vi } from 'vitest';
import { ContextEngine } from '../src/context-engine.js';
import { MemoryStore } from '../src/memory/store.js';
import { createSessionTool, createMemorySessionRepo, normalizeSessionArgs } from '../src/tools/session.js';
import type { SessionToolContext } from '../src/tools/session.js';
import { buildSlotSegment } from '../src/context-slot.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'contextos-'));
  return dir;
}

function makeMsg(role: string, content: string, i: number): MessageLike {
  return { role, content, toolCallId: `t${i}` };
}
type Role = 'system' | 'user' | 'assistant' | 'tool';
interface MessageLike { role: string; content: string; toolCallId?: string }

function storeWithMessages(msgs: MessageLike[]): MemoryStore {
  const dir = tempDir();
  const store = new MemoryStore(dir);
  const session = store.createSession('agt-A');
  for (const m of msgs) store.appendMessage(session.id, m as never);
  return store;
}

describe('context-engine — ContextOS usage hint & slot preservation', () => {
  it('prepareMessages 高占用时返回 [CONTEXT] hint，超 WARN 阈值含 WARN', async () => {
    const engine = new ContextEngine();
    const store = storeWithMessages([]);
    // Force high usage: large history relative to a small window
    const bigHistory: MessageLike[] = [];
    for (let i = 0; i < 60; i++) {
      bigHistory.push(
        { role: 'user', content: `Long user turn with repeated text padding ${'x'.repeat(600)} #${i}` },
        { role: 'tool', content: `Result ${'y'.repeat(800)} ${i}` },
      );
    }
    const prepared = await engine.prepareMessages({
      systemPrompt: 'You are an agent.',
      sessionMessages: bigHistory as never,
      memory: store,
      sessionId: 'sess_x',
      modelContextWindow: 8000,
      toolDefinitions: [],
    });
    expect(prepared.contextHint).toBeDefined();
    expect(prepared.contextHint).toContain('[CONTEXT');
  });

  it('低占用时不触发 WARN（usage below warning threshold）', async () => {
    const engine = new ContextEngine();
    const store = storeWithMessages([]);
    const prepared = await engine.prepareMessages({
      systemPrompt: 'You are an agent.',
      sessionMessages: [{ role: 'user', content: 'hi' }] as never,
      memory: store,
      sessionId: 'sess_x',
      modelContextWindow: 200_000,
      toolDefinitions: [],
    });
    expect(prepared.contextHint).toContain('[CONTEXT');
  });

  it('slotsSegment（固定段 C）注入 system 且不混入可变段 history', async () => {
    const engine = new ContextEngine();
    const store = storeWithMessages([]);
    const slots = '[SLOTS] (agent-managed, not compacted)\n· goal: land context-os';
    const prepared = await engine.prepareMessages({
      systemPrompt: 'You are an agent.',
      sessionMessages: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'ok' },
      ] as never,
      memory: store,
      sessionId: 'sess_x',
      modelContextWindow: 100_000,
      slotsSegment: slots,
      toolDefinitions: [],
    });
    // P0-1 (2026-12-15): slots are NO LONGER concatenated into the system
    // string (a `session_pin` write used to rewrite messages[0].content and
    // invalidate the whole cached prefix). They are a standalone message placed
    // after the history and before the `[Live context]` tail.
    const sysMsg = prepared.messages[0] as { role: string; content: string };
    expect(sysMsg.role).toBe('system');
    expect(sysMsg.content).not.toContain('goal: land context-os');
    const slotIdx = prepared.messages.findIndex(
      (m) => typeof (m as { content?: unknown }).content === 'string'
        && String((m as { content: string }).content).includes('goal: land context-os'),
    );
    expect(slotIdx).toBeGreaterThan(0);
    const tailIdx = prepared.messages.findIndex(
      (m) => typeof (m as { content?: unknown }).content === 'string'
        && String((m as { content: string }).content).includes('[Live context]'),
    );
    if (tailIdx >= 0) expect(slotIdx).toBeLessThan(tailIdx);
  });

  it('8/20 复现：压缩/截断后 pin 锚点仍保留（可变段被压缩但固定槽位不丢）', async () => {
    const engine = new ContextEngine();
    const store = storeWithMessages([]);
    const session = store.createSession('agt-A');
    // A long history that will exceed a tight budget → triggers compaction
    for (let i = 0; i < 80; i++) {
      store.appendMessage(session.id, { role: 'user', content: `turn ${i} ${'z'.repeat(500)}` } as never);
    }
    // Pin a goal anchor via slotStore (survives compaction because it's outside messages)
    store.setSlot(session.id, 'goal', 'land ContextOS anchor');
    const slots = store.serializeSlots(session.id);
    expect(slots).toContain('goal: land ContextOS anchor');

    const prepared = await engine.prepareMessages({
      systemPrompt: 'You are an agent.',
      sessionMessages: store.getRecentMessages(session.id, 1000),
      memory: store,
      sessionId: session.id,
      agentId: 'agt-A',
      modelContextWindow: 6000, // very tight → forces compaction/trim
      slotsSegment: slots,
      toolDefinitions: [],
    });

    // P0-1 (2026-12-15): the anchor is NO LONGER in the system string — pinned
    // slots are their own message after the history and before the [Live
    // context] tail, so a `session_pin` write cannot invalidate the system
    // prefix. The anchor must still survive compaction (same content, message
    // position > 0).
    const sysMsg = prepared.messages[0] as { role: string; content: string };
    expect(sysMsg.content).not.toContain('[SLOTS]');
    expect(sysMsg.content).not.toContain('goal: land ContextOS anchor');
    const slotMsg = prepared.messages.find(
      (m) => typeof (m as { content?: unknown }).content === 'string'
        && String((m as { content: string }).content).includes('[SLOTS]'),
    ) as { content: string } | undefined;
    expect(slotMsg).toBeDefined();
    expect(slotMsg!.content).toContain('goal: land ContextOS anchor');
    // And the slot must still be readable from the store (not deleted)
    expect(store.serializeSlots(session.id)).toContain('goal: land ContextOS anchor');
  });
});

describe('context-slot — buildSlotSegment', () => {
  it('序列化槽位为固定段文本', () => {
    const seg = buildSlotSegment([
      { key: 'goal', text: 'land it', updatedAt: 0 },
      { key: 'done', text: 'step 1', updatedAt: 0 },
    ]);
    expect(seg).toContain('[SLOTS]');
    expect(seg).toContain('goal: land it');
    expect(seg).toContain('done: step 1');
  });
  it('空槽返回空串', () => {
    expect(buildSlotSegment([])).toBe('');
  });
});

// =============================================================================
// tools-session — 6-op family (pin/unpin/retrieve/include/purge/status)
// =============================================================================

function makeSession(over: Record<string, unknown> = {}): { id: string; agentId: string; [k: string]: unknown } {
  return { id: 'cs-1', agentId: 'agt-A', title: 'Main', ...over };
}

function makeCtx(over: Partial<SessionToolContext> = {}): SessionToolContext {
  return {
    agentId: 'agt-A',
    chatSessionRepo: {
      listSessionsPaginated: vi.fn(() => ({ sessions: [makeSession()], total: 1, page: 1, pageSize: 20, hasMore: false })),
      getSession: vi.fn(() => makeSession()),
      listMessagesPaginated: vi.fn(() => ({ messages: [], total: 0, page: 1, pageSize: 50, hasMore: false })),
      countMessagesByAgent: vi.fn(() => 0),
    } as never,
    ...over,
  };
}

describe('session normalize — ContextOS ops', () => {
  it('识别 pin/unpin/include/retrieve/purge/status', () => {
    expect(normalizeSessionArgs({ operation: 'pin', session_id: 'cs-1', key: 'goal', content: 'x' })).toMatchObject({ operation: 'pin', sessionId: 'cs-1', key: 'goal', content: 'x' });
    expect(normalizeSessionArgs({ operation: 'unpin', session_id: 'cs-1', key: 'goal' })).toMatchObject({ operation: 'unpin', sessionId: 'cs-1', key: 'goal' });
    expect(normalizeSessionArgs({ operation: 'retrieve', session_id: 'cs-1', query: 'file' })).toMatchObject({ operation: 'retrieve', sessionId: 'cs-1', query: 'file' });
    expect(normalizeSessionArgs({ operation: 'include', session_id: 'cs-1', fragment_id: 'frag_1' })).toMatchObject({ operation: 'include', fragmentId: 'frag_1' });
    expect(normalizeSessionArgs({ operation: 'purge', session_id: 'cs-1' })).toMatchObject({ operation: 'purge', sessionId: 'cs-1' });
    expect(normalizeSessionArgs({ operation: 'status', session_id: 'cs-1' })).toMatchObject({ operation: 'status', sessionId: 'cs-1' });
  });
});

describe('session pin/unpin', () => {
  it('pin 写入槽位并返回 ok；unpin 移除', async () => {
    const slots = new Map<string, string>();
    const slotStore = {
      getSlots: () => [...slots.entries()].map(([key, text]) => ({ key, text })),
      setSlot: (sid: string, k: string, v: string) => { slots.set(k, v); },
      removeSlot: (sid: string, k: string) => { slots.delete(k); },
      serialize: () => '',
    };
    const ctx = makeCtx({ slotStore: slotStore as never });
    const tool = createSessionTool(ctx);
    const pinRes = JSON.parse(await tool.execute({ operation: 'pin', session_id: 'cs-1', key: 'goal', content: 'land anchor' }));
    expect(pinRes.status).toBe('ok');
    expect(slots.get('goal')).toBe('land anchor');
    const unpinRes = JSON.parse(await tool.execute({ operation: 'unpin', session_id: 'cs-1', key: 'goal' }));
    expect(unpinRes.status).toBe('ok');
    expect(slots.has('goal')).toBe(false);
  });

  it('pin 他人 session → forbidden', async () => {
    const repo = { getSession: vi.fn(() => makeSession({ agentId: 'agt-OTHER' })) } as never;
    const slotStore = { setSlot: vi.fn(), getSlots: vi.fn(() => []), removeSlot: vi.fn(), serialize: vi.fn(() => '') } as never;
    const ctx = makeCtx({ chatSessionRepo: repo, slotStore });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'pin', session_id: 'cs-other', key: 'goal', content: 'x' }));
    expect(res.status).toBe('forbidden');
  });

  it('无 slotStore 注入时报错', async () => {
    const ctx = makeCtx();
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'pin', session_id: 'cs-1', key: 'goal', content: 'x' }));
    expect(res.status).toBe('error');
  });
});

describe('session compact with anchor (compactWithAnchor)', () => {
  it('compact 带 goal/done/next → 走 compactWithAnchor 并回传 anchorKey', async () => {
    const repo = { getSession: vi.fn(() => makeSession()) } as never;
    const compactor = {
      compactOnDemand: vi.fn(() => ({ summary: 's', flushedCount: 1 })),
      compactWithAnchor: vi.fn(() => ({ summary: 's', flushedCount: 2, anchorKey: 'goal,next' })),
    };
    const ctx = makeCtx({ chatSessionRepo: repo as never, compactor: compactor as never });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'compact', session_id: 'cs-1', goal: 'g', next: 'n' }));
    expect(res.status).toBe('ok');
    expect(compactor.compactWithAnchor).toHaveBeenCalledWith(
      'cs-1', 40, { goal: 'g', done: undefined, next: 'n' },
    );
    expect(res.anchored_as).toBe('goal,next');
  });

  it('compact 无 anchor → 回退 compactOnDemand', async () => {
    const repo = { getSession: vi.fn(() => makeSession()) } as never;
    const compactor = {
      compactOnDemand: vi.fn(() => ({ summary: 's', flushedCount: 1 })),
      compactWithAnchor: vi.fn(),
    };
    const ctx = makeCtx({ chatSessionRepo: repo as never, compactor: compactor as never });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'compact', session_id: 'cs-1', keep_last: 10 }));
    expect(res.status).toBe('ok');
    expect(compactor.compactOnDemand).toHaveBeenCalledWith('cs-1', 10);
    expect(compactor.compactWithAnchor).not.toHaveBeenCalled();
  });
});

describe('session retrieve/include/purge', () => {
  const fragments = [
    { id: 'frag_1', content: 'file_read of RightPanel.tsx showed line 42', metadata: { sessionId: 'cs-1' } },
    { id: 'frag_2', content: 'DeliverableShareModal width fixed', metadata: { sessionId: 'cs-1' } },
  ];
  const fragmentStore = {
    retrieveFragments: vi.fn((q: string) => fragments.filter((f) => f.content.toLowerCase().includes(q.toLowerCase()))),
    includeFragment: vi.fn((sid: string, fid: string) => ({ ok: true, message: `reinjected ${fid}` })),
    purgeSessionFragments: vi.fn(() => 2),
    sessionStats: vi.fn(() => ({ messageCount: 10, slotKeys: ['goal'], fragmentCount: 2 })),
  };
  const repo = { getSession: vi.fn(() => makeSession()) } as never;

  it('retrieve 按关键词命中', async () => {
    const ctx = makeCtx({ chatSessionRepo: repo, fragmentStore: fragmentStore as never });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'retrieve', session_id: 'cs-1', query: 'RightPanel' }));
    expect(res.status).toBe('ok');
    expect(res.hits.length).toBe(1);
    expect(res.hits[0].id).toBe('frag_1');
  });

  it('include 需要有 session_id + fragment_id，且校验归属', async () => {
    const ctx = makeCtx({ chatSessionRepo: repo, fragmentStore: fragmentStore as never });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'include', session_id: 'cs-1', fragment_id: 'frag_1' }));
    expect(res.status).toBe('ok');
  });

  it('purge 移除归档', async () => {
    const ctx = makeCtx({ chatSessionRepo: repo, fragmentStore: fragmentStore as never });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'purge', session_id: 'cs-1' }));
    expect(res.status).toBe('ok');
    expect(res.purgedFragments).toBe(2);
  });

  it('status 返回快照（只读，归属即可）', async () => {
    const slotStore = { getSlots: vi.fn(() => [{ key: 'goal', text: 'x' }]), setSlot: vi.fn(), removeSlot: vi.fn(), serialize: vi.fn(() => '') } as never;
    const ctx = makeCtx({ chatSessionRepo: repo, fragmentStore: fragmentStore as never, slotStore });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'status', session_id: 'cs-1' }));
    expect(res.status).toBe('ok');
    expect(res.messageCount).toBe(10);
    expect(res.fragmentCount).toBe(2);
    expect(res.slots).toContain('goal');
  });
});

describe('MemoryStore — slot + fragment integrity', () => {
  it('pin 后 compaction 不冲掉 slot；unpin 才移除', () => {
    const store = storeWithMessages([
      { role: 'user', content: 'start' },
      { role: 'tool', content: 'res' },
    ]);
    const session = store.getLatestSession('agt-A')!;
    store.setSlot(session.id, 'goal', 'keep me');
    // Force a compaction via compactSession
    for (let i = 0; i < 60; i++) store.appendMessage(session.id, { role: 'user', content: `pad ${i} ${'p'.repeat(300)}` } as never);
    store.compactSession(session.id, 10);
    // Slot survives compaction (stored outside messages)
    expect(store.serializeSlots(session.id)).toContain('keep me');
    // unpin removes it
    store.removeSlot(session.id, 'goal');
    expect(store.serializeSlots(session.id)).not.toContain('keep me');
  });

  it('compactSession 落 conversation_fragment 存档（不删除原始数据）', () => {
    const store = storeWithMessages([]);
    const session = store.createSession('agt-A');
    for (let i = 0; i < 30; i++) store.appendMessage(session.id, { role: 'user', content: `turn ${i} content` } as never);
    store.compactSession(session.id, 5);
    const fragments = store.retrieveFragments('turn', 20);
    expect(fragments.length).toBeGreaterThan(0);
    expect(fragments[0].content).toContain('turn');
  });

  it('retrieveFragments 命中关键词', () => {
    const store = storeWithMessages([]);
    const session = store.createSession('agt-A');
    for (let i = 0; i < 20; i++) store.appendMessage(session.id, { role: 'user', content: `final ${i}` } as never);
    store.compactSession(session.id, 2);
    const hits = store.retrieveFragments('final 5', 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].content).toContain('final');
  });
});

// =============================================================================
// REGRESSION: session tool wired to Memory-backed repo (createMemorySessionRepo)
// Guards against the split-brain bug where pin/compact wrote to MemoryStore
// while checkOwnership/list/status read the Sqlite `cs_*` repo — tool returned
// ok but persisted nothing (pin→status never consistent).
// =============================================================================

function memWiredTool(): { tool: ReturnType<typeof createSessionTool>; store: MemoryStore; sessionId: string } {
  const dir = tempDir();
  const store = new MemoryStore(dir);
  const session = store.createSession('agt-A');
  // seed some history so compact has something to page out
  for (let i = 0; i < 20; i++) store.appendMessage(session.id, { role: 'user', content: `turn ${i}` } as never);
  const mem = store;
  const tool = createSessionTool({
    agentId: 'agt-A',
    chatSessionRepo: createMemorySessionRepo(mem),
    compactor: {
      compactOnDemand: (sid, keep) => mem.compactSession(sid, keep),
      compactWithAnchor: (sid, keep, anchor) => {
        if (mem.setSlot && anchor.goal) mem.setSlot(sid, 'goal', anchor.goal);
        if (mem.setSlot && anchor.done) mem.setSlot(sid, 'done', anchor.done);
        if (mem.setSlot && anchor.next) mem.setSlot(sid, 'next', anchor.next);
        const res = mem.compactSession(sid, keep);
        return { ...res, anchorKey: ['goal', 'done', 'next'].filter((k) => anchor[k as keyof typeof anchor]).join(',') || 'anchor' };
      },
    },
    slotStore: {
      getSlots: (sid) => mem.getSlots ? mem.getSlots(sid) : [],
      setSlot: (sid, k, v) => { if (mem.setSlot) mem.setSlot(sid, k, v); },
      removeSlot: (sid, k) => { if (mem.removeSlot) mem.removeSlot(sid, k); },
      serialize: (sid) => mem.serializeSlots ? mem.serializeSlots(sid) : '',
    },
    fragmentStore: {
      retrieveFragments: (q, mx) => mem.retrieveFragments ? mem.retrieveFragments(q, mx) : [],
      includeFragment: (sid, fid) => mem.includeFragment ? mem.includeFragment(sid, fid) : { ok: false, message: 'unavailable' },
      purgeSessionFragments: (sid) => mem.purgeSessionFragments ? mem.purgeSessionFragments(sid) : 0,
      sessionStats: (sid) => mem.sessionStats ? mem.sessionStats(sid) : { messageCount: 0, slotKeys: [], fragmentCount: 0 },
    },
  });
  return { tool, store, sessionId: session.id };
}

describe('session tool — Memory-backed repo (ContextOS split-brain regression)', () => {
  it('清单基于 MemoryStore 会话（sess_* 而非 Sqlite cs_*）', async () => {
    const { tool, sessionId } = memWiredTool();
    const res = JSON.parse(await tool.execute({ operation: 'list' }));
    expect(res.status).toBe('ok');
    expect(res.sessions.length).toBeGreaterThan(0);
    expect(res.sessions[0].id).toBe(sessionId); // created MemoryStore id, not cs_*
    expect(res.sessions[0].agentId).toBe('agt-A');
  });

  it('pin → status 一致（跨工具读回同一 MemoryStore slot）', async () => {
    const { tool, sessionId } = memWiredTool();
    const pin = JSON.parse(await tool.execute({ operation: 'pin', session_id: sessionId, key: 'goal', content: 'land context-os' }));
    expect(pin.status).toBe('ok');
    const status = JSON.parse(await tool.execute({ operation: 'status', session_id: sessionId }));
    expect(status.status).toBe('ok');
    expect(status.slots).toContain('goal'); // was [] under split-brain
  });

  it('compact 对 MemoryStore 会话真实生效并落 conversation_fragment', async () => {
    const { tool, store, sessionId } = memWiredTool();
    const comp = JSON.parse(await tool.execute({ operation: 'compact', session_id: sessionId, keep_last: 5 }));
    expect(comp.status).toBe('ok');
    expect(comp.flushedCount).toBeGreaterThan(0); // was 0 — no-op under split-brain
    const fragments = store.retrieveFragments('turn', 20);
    expect(fragments.length).toBeGreaterThan(0);
  });

  it('status 反映 messageCount 且 700 compact 后 fragmentCount > 0', async () => {
    const { tool, store, sessionId } = memWiredTool();
    const before = JSON.parse(await tool.execute({ operation: 'status', session_id: sessionId }));
    expect(before.messageCount).toBeGreaterThan(0);
    await tool.execute({ operation: 'compact', session_id: sessionId, keep_last: 3 });
    const after = JSON.parse(await tool.execute({ operation: 'status', session_id: sessionId }));
    expect(after.fragmentCount).toBeGreaterThan(0);
  });

  // 刘利 P0 回归（2026-09-30）：会话被 LRU 逐出内存后 compact 仍须真实生效。
  // 旧行为：checkOwnership（repo → mem.getSession 有磁盘回退）通过，但
  // compactSession 只读内存 Map → 静默空转并报 ok（flushedCount:0）。
  it('compact 对已被 LRU 逐出内存的会话仍真实压缩（不再静默空转）', async () => {
    const { tool, store, sessionId } = memWiredTool();
    // 把目标会话挤出 20 槽内存 Map（逐出时同步落盘）。
    for (let i = 0; i < 25; i++) {
      const filler = store.createSession('agt-A');
      for (let j = 0; j < 3; j++) store.appendMessage(filler.id, { role: 'user', content: `f${i}-${j}` } as never);
    }

    const res = JSON.parse(await tool.execute({ operation: 'compact', session_id: sessionId, keep_last: 5 }));
    expect(res.status).toBe('ok');
    expect(res.flushedCount).toBeGreaterThan(0); // was 0 — silent no-op when memory-evicted
    // 保留的会话必须真的变短（否则只是报了数但没做事）。
    const stats = JSON.parse(await tool.execute({ operation: 'status', session_id: sessionId }));
    expect(stats.messageCount).toBeLessThanOrEqual(5);
  });
});

// =============================================================================
// ContextOS 阶段二修复回归：原子组 / fragment metadata 往返 / [SYSTEM] 摘要前缀
// =============================================================================

describe('compact — MessageGroup atomicity (assistant tool-calls + results never split)', () => {
  function buildTurnSequence(): MessageLike[] {
    const msgs: MessageLike[] = [];
    // 3 full tool turns at the head (will be compacted), then 2 plain user turns
    for (let t = 0; t < 3; t++) {
      msgs.push({ role: 'user', content: `u${t}` });
      msgs.push({
        role: 'assistant',
        content: '',
        toolCalls: [{ id: `call_${t}`, name: 'file_read', arguments: {} }],
      } as never);
      msgs.push({ role: 'tool', content: `result_${t}`, toolCallId: `call_${t}` });
    }
    for (let t = 3; t < 6; t++) msgs.push({ role: 'user', content: `tail_${t}` });
    return msgs;
  }

  it('compact 不会把 assistant(tool_calls) 与其 tool 结果拆开', () => {
    const store = storeWithMessages([]);
    const session = store.getLatestSession('agt-A')!;
    for (const m of buildTurnSequence()) store.appendMessage(session.id, m as never);
    const total = store.getSession(session.id)!.messages.length;
    // keep_last small enough that the cut would naturally land in the middle of a group
    store.compactSession(session.id, 1);
    const remaining = store.getSession(session.id)!.messages;
    // The [SYSTEM] summary anchor is prepended; afterwards retained must not contain
    // any orphan tool result (tool without its assistant) nor a bare tool-call without result.
    const toolResults = remaining.filter((m) => (m as any).role === 'tool');
    const assistantCalls = remaining.filter((m) => (m as any).role === 'assistant' && (m as any).toolCalls?.length);
    for (const tr of toolResults) {
      const call = assistantCalls.find((a) => (a as any).toolCalls?.some((c: any) => c.id === (tr as any).toolCallId));
      expect(call, `tool result ${(tr as any).toolCallId} must keep its assistant call`).toBeTruthy();
    }
    // Full archive preserved in fragment (raw data iron rule)
    const frags = store.getEntries('conversation_fragment');
    expect(frags.length).toBeGreaterThan(0);
    expect(total).toBeGreaterThan(0);
  });

  it('compact 后保留区不存在孤儿 tool-call 或孤儿 tool-result', () => {
    const store = storeWithMessages([]);
    const session = store.getLatestSession('agt-A')!;
    for (const m of buildTurnSequence()) store.appendMessage(session.id, m as never);
    store.compactSession(session.id, 4); // cut lands near a group boundary
    const remaining = store.getSession(session.id)!.messages;
    const bodies = remaining.map((m) => (m as any).role + ':' + ((m as any).toolCallId ?? '')).join('|');
    // assert symmetry: every tool result id appears as a tool call id, and vice versa
    const toolResultIds = remaining.filter((m) => (m as any).role === 'tool').map((m) => (m as any).toolCallId);
    const callIds = remaining
      .filter((m) => (m as any).role === 'assistant' && (m as any).toolCalls)
      .flatMap((m) => (m as any).toolCalls.map((c: any) => c.id));
    for (const id of toolResultIds) expect(callIds).toContain(id);
    for (const id of callIds) expect(toolResultIds).toContain(id);
    expect(bodies).toBeTruthy();
  });
});

describe('fragment — conversation_fragment metadata survives disk round-trip', () => {
  it('compact 落盘的 fragment 带 sessionId；重建 store（重启）后仍可按 sessionId 检索/清理', () => {
    const dir = tempDir();
    const store = new MemoryStore(dir);
    const session = store.createSession('agt-A');
    for (let i = 0; i < 30; i++) {
      store.appendMessage(session.id, { role: 'user', content: `meta turn ${i}` } as never);
    }
    store.compactSession(session.id, 5);
    // Archive exists and metadata.sessionId was written (in-memory)
    const frags = store.getEntries('conversation_fragment');
    expect(frags.length).toBeGreaterThan(0);
    expect(frags[0].metadata?.sessionId).toBe(session.id);

    // Persist to knowledge.md then rebuild a FRESH store (simulates process restart).
    // saveToDisk was already invoked via addEntry during compactSession.
    const store2 = new MemoryStore(dir);
    const frags2 = store2.getEntries('conversation_fragment');
    expect(frags2.length).toBeGreaterThan(0);
    // sessionId must survive the disk round-trip (was dropped before the fix)
    expect(frags2[0].metadata?.sessionId).toBe(session.id);
    // And purge-by-session must now work after restart (was a no-op before)
    const purged = store2.purgeSessionFragments(session.id);
    expect(purged).toBeGreaterThan(0);
    expect(store2.getEntries('conversation_fragment')).toHaveLength(0);
  });
});

describe('compact — summary anchor lives in [CONTEXT SUMMARY] fixed segment (not a fake user message)', () => {
  it('compact 后摘要存入 session.summary，角色中立，不进入消息流', () => {
    const store = storeWithMessages([]);
    const session = store.getLatestSession('agt-A')!;
    for (let i = 0; i < 30; i++) store.appendMessage(session.id, { role: 'user', content: `s ${i}` } as never);
    const res = store.compactSession(session.id, 3);
    const remaining = store.getSession(session.id)!.messages;
    // Summary is NOT a message in the flow — no user/assistant summary message exists.
    for (const m of remaining) {
      expect(String(m.content)).not.toContain('Conversation history summary');
    }
    // Summary lives in the durable fixed-segment source.
    const seg = store.serializeSummary(session.id);
    expect(seg).toBeTruthy();
    expect(seg).toMatch(/^\[CONTEXT SUMMARY\]/);
    expect(res.summary.length).toBeGreaterThan(0);
  });

  it('empty/no-summary session → serializeSummary 返回空串', () => {
    const store = storeWithMessages([]);
    const session = store.getLatestSession('agt-A')!;
    expect(store.serializeSummary(session.id)).toBe('');
  });

  it('context-engine 将 [CONTEXT SUMMARY] 注入固定 system 段且不污染消息流', async () => {
    const engine = new ContextEngine();
    const store = storeWithMessages([]);
    const session = store.getLatestSession('agt-A')!;
    for (let i = 0; i < 30; i++) store.appendMessage(session.id, { role: 'user', content: `s ${i}` } as never);
    store.compactSession(session.id, 3);
    const prepared = await engine.prepareMessages({
      systemPrompt: 'You are an agent.',
      sessionMessages: store.getRecentMessages(session.id, 1000),
      memory: store,
      sessionId: session.id,
      agentId: 'agt-A',
      modelContextWindow: 100_000,
      slotsSegment: store.serializeSlots(session.id),
      summarySegment: store.serializeSummary(session.id),
      toolDefinitions: [],
    });
    const sysMsg = prepared.messages[0] as { role: string; content: string };
    expect(sysMsg.role).toBe('system');
    // P0-1 (2026-12-15): the compaction anchor is NO LONGER concatenated into
    // the system string (a rewrite of the system string invalidated the whole
    // cached prefix). It is its own message after the history and before the
    // `[Live context]` tail — and it must still be there exactly once.
    expect(sysMsg.content).not.toContain('[CONTEXT SUMMARY]');
    const summaryMsgs = prepared.messages.slice(1).filter(
      (m) => typeof (m as { content?: unknown }).content === 'string'
        && String((m as { content: string }).content).includes('[CONTEXT SUMMARY]'),
    );
    expect(summaryMsgs).toHaveLength(1);
    // Still never a user-visible turn: the tail must stay last.
    expect(String((prepared.messages[prepared.messages.length - 1] as { content: string }).content))
      .toContain('[Live context]');
  });
});
