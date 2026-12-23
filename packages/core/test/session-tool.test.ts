import { describe, it, expect, vi } from 'vitest';
import { createSessionTool, normalizeSessionArgs } from '../src/tools/session.js';
import type { SessionToolContext } from '../src/tools/session.js';

function makeMsg(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'cm-1', sessionId: 'cs-1', agentId: 'agt-A', role: 'user', content: 'hi',
    metadata: null, tokensUsed: 0, createdAt: '2026-01-01T00:00:00Z',
    ...over,
  };
}

function makeSession(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'cs-1', agentId: 'agt-A', userId: 'u1', title: 'Main', isMain: true,
    createdAt: '2026-01-01T00:00:00Z', lastMessageAt: '2026-02-01T00:00:00Z',
    ...over,
  };
}

function makeCtx(over: Partial<SessionToolContext> = {}): SessionToolContext {
  return {
    agentId: 'agt-A',
    chatSessionRepo: {
      listSessionsPaginated: vi.fn(() => ({
        sessions: [makeSession()], total: 1, page: 1, pageSize: 20, hasMore: false,
      })),
      getSession: vi.fn(() => makeSession()),
      listMessagesPaginated: vi.fn(() => ({
        messages: [makeMsg()], total: 1, page: 1, pageSize: 50, hasMore: false,
      })),
      countMessagesByAgent: vi.fn(() => 0),
    } as never,
    ...over,
  };
}

describe('normalizeSessionArgs', () => {
  it('识别 session_list', () => {
    expect(normalizeSessionArgs({ operation: 'list', since: '2026-01-01', page: 2 }))
      .toMatchObject({ operation: 'list', since: '2026-01-01', page: 2 });
  });
  it('识别 session_get', () => {
    expect(normalizeSessionArgs({ session_id: 'cs-1', page_size: 10 }))
      .toMatchObject({ operation: 'get', sessionId: 'cs-1', pageSize: 10 });
  });
  it('无参默认 list', () => {
    expect(normalizeSessionArgs({}).operation).toBe('list');
  });
  it('id 别名 & 显式 operation 覆盖', () => {
    expect(normalizeSessionArgs({ id: 'cs-9' }).sessionId).toBe('cs-9');
    expect(normalizeSessionArgs({ operation: 'list', session_id: 'cs-9' }).operation).toBe('list');
  });
});

describe('createSessionTool', () => {
  it('工具名与 schema 正确', () => {
    const tool = createSessionTool(makeCtx());
    expect(tool.name).toBe('session');
    expect(tool.description).toContain('session_list');
    expect(tool.description).toContain('session_get');
  });

  it('session_list 返回分页 + total + hasMore', async () => {
    const ctx = makeCtx();
    const tool = createSessionTool(ctx);
    const res = JSON.parse(await tool.execute({ operation: 'list', page_size: 20 }));
    expect(res.status).toBe('ok');
    expect(res.sessions).toHaveLength(1);
    expect(res.total).toBe(1);
    expect(res.hasMore).toBe(false);
    expect(res.sessions[0]).toMatchObject({ id: 'cs-1', agentId: 'agt-A', title: 'Main' });
  });

  it('session_list 透传 since/until/user_id 到 repo（强制用调用者自身 agentId）', async () => {
    const list = vi.fn(() => ({ sessions: [], total: 0, page: 1, pageSize: 20, hasMore: false }));
    const ctx = makeCtx({ chatSessionRepo: { listSessionsPaginated: list } as never });
    await createSessionTool(ctx).execute({ operation: 'list', since: 'S', until: 'U', agent_id: 'agt-X', page: 2, page_size: 7 });
    // 安全性：list 始终使用调用者 agentId，忽略传入的 agent_id
    expect(list).toHaveBeenCalledWith('agt-A', {
      since: 'S', until: 'U', page: 2, pageSize: 7,
    });
  });

  it('session_get 归属可访问', async () => {
    const repo = {
      getSession: vi.fn(() => makeSession()), // agentId === 'agt-A' === ctx.agentId
      listMessagesPaginated: vi.fn(() => ({ messages: [makeMsg()], total: 1, page: 1, pageSize: 50, hasMore: false })),
    } as never;
    const ctx = makeCtx({ chatSessionRepo: repo });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'get', session_id: 'cs-1' }));
    expect(res.status).toBe('ok');
    expect(res.session.id).toBe('cs-1');
    expect(res.messages).toHaveLength(1);
    expect(res.totalMessages).toBe(1);
  });

  it('session_get 参与可访问（本 agent 在该 session 发过消息）', async () => {
    const repo = {
      getSession: vi.fn(() => makeSession({ agentId: 'agt-OTHER' })), // 非归属
      countMessagesByAgent: vi.fn(() => 3), // 但本 agent 参与过
      listMessagesPaginated: vi.fn(() => ({ messages: [makeMsg()], total: 1, page: 1, pageSize: 50, hasMore: false })),
    } as never;
    const ctx = makeCtx({ chatSessionRepo: repo });
    const res = JSON.parse(await createSessionTool(ctx).execute({ session_id: 'cs-1' }));
    expect(res.status).toBe('ok');
    expect(repo.countMessagesByAgent).toHaveBeenCalledWith('cs-1', 'agt-A');
  });

  it('session_get 他人且未参与 → forbidden', async () => {
    const repo = {
      getSession: vi.fn(() => makeSession({ agentId: 'agt-OTHER' })),
      countMessagesByAgent: vi.fn(() => 0),
    } as never;
    const ctx = makeCtx({ chatSessionRepo: repo });
    const res = JSON.parse(await createSessionTool(ctx).execute({ session_id: 'cs-other' }));
    expect(res.status).toBe('forbidden');
  });

  it('session_get 不存在的 session → 404 语义', async () => {
    const repo = { getSession: vi.fn(() => null) } as never;
    const ctx = makeCtx({ chatSessionRepo: repo });
    const res = JSON.parse(await createSessionTool(ctx).execute({ session_id: 'cs-missing' }));
    expect(res.status).toBe('not_found');
  });

  it('session_get 缺 session_id → 错误提示', async () => {
    const tool = createSessionTool(makeCtx());
    const res = JSON.parse(await tool.execute({ operation: 'get' }));
    expect(res.status).toBe('error');
    expect(res.message).toContain('session_id');
  });

  it('错误被捕获 → status error', async () => {
    const repo = { listSessionsPaginated: vi.fn(() => { throw new Error('boom'); }) } as never;
    const ctx = makeCtx({ chatSessionRepo: repo });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'list' }));
    expect(res.status).toBe('error');
  });
});

// =============================================================================
// session_compact — agent-driven context compaction (0.9.7 context-root-fix)
// =============================================================================

describe('session_compact', () => {
  it('normalizeSessionArgs 识别 compact 操作', () => {
    expect(normalizeSessionArgs({ operation: 'compact', session_id: 'cs-1', keep_last: 40 }))
      .toMatchObject({ operation: 'compact', sessionId: 'cs-1', keepLast: 40 });
  });

  it('compact 需要 session_id', async () => {
    const compactor = { compactOnDemand: vi.fn(() => ({ summary: 's', flushedCount: 0 })) };
    const ctx = makeCtx({ compactor });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'compact' }));
    expect(res.status).toBe('error');
    expect(res.message).toContain('session_id');
    expect(compactor.compactOnDemand).not.toHaveBeenCalled();
  });

  it('无注入 compactor 时返回清晰错误', async () => {
    const res = JSON.parse(await createSessionTool(makeCtx()).execute({ operation: 'compact', session_id: 'cs-1' }));
    expect(res.status).toBe('error');
    expect(res.message).toContain('not available');
  });

  it('只允许压缩自己拥有的 session', async () => {
    const repo = {
      getSession: vi.fn(() => makeSession({ agentId: 'agt-OTHER' })),
      listSessionsPaginated: vi.fn(() => ({ sessions: [], total: 0, page: 1, pageSize: 20, hasMore: false })),
      countMessagesByAgent: vi.fn(() => 0),
    };
    const compactor = { compactOnDemand: vi.fn(() => ({ summary: 's', flushedCount: 0 })) };
    const ctx = makeCtx({ chatSessionRepo: repo as never, compactor });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'compact', session_id: 'cs-other' }));
    expect(res.status).toBe('forbidden');
    expect(compactor.compactOnDemand).not.toHaveBeenCalled();
  });

  it('成功压缩返回 flushedCount + anchor summary', async () => {
    const repo = {
      getSession: vi.fn(() => makeSession({ agentId: 'agt-A' })),
      listSessionsPaginated: vi.fn(() => ({ sessions: [], total: 0, page: 1, pageSize: 20, hasMore: false })),
      countMessagesByAgent: vi.fn(() => 0),
    };
    const compactor = {
      compactOnDemand: vi.fn(() => ({ summary: 'Latest user intent: build the tool\nTool file_write: wrote x', flushedCount: 12 })),
    };
    const ctx = makeCtx({ chatSessionRepo: repo as never, compactor });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'compact', session_id: 'cs-1', keep_last: 40 }));
    expect(res.status).toBe('ok');
    expect(res.flushedCount).toBe(12);
    expect(res.summary).toContain('Latest user intent');
    expect(compactor.compactOnDemand).toHaveBeenCalledWith('cs-1', 40);
  });

  it('keep_last 被钳制到 [5,200]', async () => {
    const repo = {
      getSession: vi.fn(() => makeSession({ agentId: 'agt-A' })),
      listSessionsPaginated: vi.fn(() => ({ sessions: [], total: 0, page: 1, pageSize: 20, hasMore: false })),
      countMessagesByAgent: vi.fn(() => 0),
    };
    const compactor = { compactOnDemand: vi.fn(() => ({ summary: '', flushedCount: 2 })) };
    const ctx = makeCtx({ chatSessionRepo: repo as never, compactor });
    await createSessionTool(ctx).execute({ operation: 'compact', session_id: 'cs-1', keep_last: 9999 });
    expect(compactor.compactOnDemand).toHaveBeenCalledWith('cs-1', 200);
  });

  // ---- 刘利 P0 回归（2026-09-30）：compact 假成功 / 语义不可区分 ----

  it('no-op（已在 keep_last 内）返回 ok + skipped:true + reason，而非含糊的 ok', async () => {
    const repo = {
      getSession: vi.fn(() => makeSession({ agentId: 'agt-A' })),
      listSessionsPaginated: vi.fn(() => ({ sessions: [], total: 0, page: 1, pageSize: 20, hasMore: false })),
      countMessagesByAgent: vi.fn(() => 0),
    };
    const compactor = {
      compactOnDemand: vi.fn(() => ({ summary: '', flushedCount: 0, remaining: 8, found: true })),
    };
    const ctx = makeCtx({ chatSessionRepo: repo as never, compactor });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'compact', session_id: 'cs-1' }));
    expect(res.status).toBe('ok');
    expect(res.flushedCount).toBe(0);
    expect(res.skipped).toBe(true);
    expect(res.reason).toBe('within_keep_last');
    expect(res.remaining).toBe(8); // messages kept, NOT summary.length
    expect(res.summary).toBe('');
  });

  it('flushedCount:0 with remaining>keep_last is reported as no_balanced_cut, not within_keep_last', async () => {
    const repo = {
      getSession: vi.fn(() => makeSession({ agentId: 'agt-A' })),
      listSessionsPaginated: vi.fn(() => ({ sessions: [], total: 0, page: 1, pageSize: 20, hasMore: false })),
      countMessagesByAgent: vi.fn(() => 0),
    };
    const compactor = {
      compactOnDemand: vi.fn(() => ({ summary: '', flushedCount: 0, remaining: 931, found: true })),
    };
    const ctx = makeCtx({ chatSessionRepo: repo as never, compactor });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'compact', session_id: 'cs-1' }));
    expect(res.status).toBe('ok');
    expect(res.flushedCount).toBe(0);
    expect(res.remaining).toBe(931);
    expect(res.skipped).toBe(true);
    expect(res.reason).toBe('no_balanced_cut');
    expect(res.note).toContain('NOT a within_keep_last no-op');
  });

  it('repo 找到会话但 compactor 报 found:false → status:error（区分「失败」与「无需压缩」）', async () => {
    const repo = {
      getSession: vi.fn(() => makeSession({ agentId: 'agt-A' })),
      listSessionsPaginated: vi.fn(() => ({ sessions: [], total: 0, page: 1, pageSize: 20, hasMore: false })),
      countMessagesByAgent: vi.fn(() => 0),
    };
    const compactor = {
      compactOnDemand: vi.fn(() => ({ summary: '', flushedCount: 0, remaining: 0, found: false })),
    };
    const ctx = makeCtx({ chatSessionRepo: repo as never, compactor });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'compact', session_id: 'sess_ghost' }));
    expect(res.status).toBe('error');
    expect(res.message).toContain('No session');
    // The old behaviour was status:'ok', flushedCount:0 — indistinguishable from success.
    expect(res.flushedCount).toBeUndefined();
  });

  it('成功压缩时 remaining 反映保留消息数（不再是 summary 字符长度）', async () => {
    const repo = {
      getSession: vi.fn(() => makeSession({ agentId: 'agt-A' })),
      listSessionsPaginated: vi.fn(() => ({ sessions: [], total: 0, page: 1, pageSize: 20, hasMore: false })),
      countMessagesByAgent: vi.fn(() => 0),
    };
    const compactor = {
      compactOnDemand: vi.fn(() => ({
        summary: 'Latest user intent: build the tool', flushedCount: 30, remaining: 10, found: true,
      })),
    };
    const ctx = makeCtx({ chatSessionRepo: repo as never, compactor });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'compact', session_id: 'cs-1', keep_last: 10 }));
    expect(res.status).toBe('ok');
    expect(res.flushedCount).toBe(30);
    expect(res.remaining).toBe(10);
    expect(res.skipped).toBeUndefined();
  });
});

describe('ContextOS output contract & robustness (phase-2 hardening)', () => {
  it('status 在 fragmentStore 缺 sessionStats 时仍返回 ok（不抛 TypeError）', async () => {
    const repo = {
      getSession: vi.fn(() => makeSession({ id: 'sess_1', agentId: 'agt-A' })),
      listSessionsPaginated: vi.fn(() => ({ sessions: [], total: 0, page: 1, pageSize: 20, hasMore: false })),
      listMessagesPaginated: vi.fn(() => ({ messages: [], total: 0, page: 1, pageSize: 50, hasMore: false })),
      countMessagesByAgent: vi.fn(() => 0),
    };
    // fragmentStore 存在但没有 sessionStats（模拟不完整注入）
    const fragmentStore = {
      retrieveFragments: vi.fn(() => []),
      includeFragment: vi.fn(() => ({ ok: false, message: 'unavailable' })),
      purgeSessionFragments: vi.fn(() => 0),
    } as never;
    const ctx = makeCtx({ chatSessionRepo: repo as never, fragmentStore });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'status', session_id: 'sess_1' }));
    expect(res.status).toBe('ok');
    expect(Array.isArray(res.slots)).toBe(true);
    expect(typeof res.messageCount).toBe('number');
  });

  it('工具描述声明了各操作返回结构（hits / flushedCount / slots 字段名）', () => {
    const tool = createSessionTool(makeCtx());
    const desc = tool.description ?? (tool as unknown as { descriptionForModel?: string }).descriptionForModel ?? JSON.stringify(tool);
    const text = typeof desc === 'string' ? desc : desc.join('\n');
    expect(text).toContain('Returns { status, hits');
    expect(text).toContain('flushedCount');
    expect(text).toContain('slots: [key');
    expect(text).toContain('sess_');
  });

  it('retrieve 挂测场景：hits 字段名（而非 results）与文档一致', async () => {
    const repo = {
      getSession: vi.fn(() => makeSession({ id: 'sess_1', agentId: 'agt-A' })),
      listSessionsPaginated: vi.fn(() => ({ sessions: [], total: 0, page: 1, pageSize: 20, hasMore: false })),
      listMessagesPaginated: vi.fn(() => ({ messages: [], total: 0, page: 1, pageSize: 50, hasMore: false })),
      countMessagesByAgent: vi.fn(() => 0),
    };
    const fragmentStore = {
      retrieveFragments: vi.fn(() => [{ id: 'frag_1', content: 'Archived tool result: found data' }]),
      includeFragment: vi.fn(() => ({ ok: true, message: 'ok' })),
      purgeSessionFragments: vi.fn(() => 0),
    };
    const ctx = makeCtx({ chatSessionRepo: repo as never, fragmentStore: fragmentStore as never });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'retrieve', session_id: 'sess_1', query: 'found data' }));
    expect(res.status).toBe('ok');
    expect(res.hits).toBeDefined();
    expect(res.hits[0].id).toBe('frag_1');
    expect(res.hits[0].content).toContain('found data');
  });
});

describe('ContextOS purge contract (phase-2)', () => {
  it('purge 返回 purgedFragments（而非 removed）字段', async () => {
    const fragmentStore = {
      retrieveFragments: vi.fn(() => []),
      includeFragment: vi.fn(() => ({ ok: true, message: 'ok' })),
      purgeSessionFragments: vi.fn(() => 3),
      sessionStats: vi.fn(() => ({ messageCount: 1, slotKeys: [], fragmentCount: 0 })),
    };
    const ctx = makeCtx({ fragmentStore: fragmentStore as never });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'purge', session_id: 'sess_1' }));
    expect(res.status).toBe('ok');
    expect(res.purgedFragments).toBe(3);
    expect(fragmentStore.purgeSessionFragments).toHaveBeenCalledWith('sess_1');
  });
});

describe('session_rename', () => {
  it('normalizeSessionArgs 识别 rename 及别名', () => {
    expect(normalizeSessionArgs({ operation: 'rename', session_id: 'cs_1', title: '目标' }))
      .toMatchObject({ operation: 'rename', sessionId: 'cs_1', title: '目标' });
    expect(normalizeSessionArgs({ operation: 'set_title', session_id: 'cs_1', new_title: 'T' }).title).toBe('T');
    expect(normalizeSessionArgs({ operation: 'title', session_id: 'cs_1', name: 'N' }).operation).toBe('rename');
  });

  it('聊天会话 (cs_*) → 走注入的 titleUpdater（标题直达 Sqlite + UI 广播）', async () => {
    const titleUpdater = vi.fn();
    const ctx = makeCtx({
      titleUpdater,
      currentDbSessionId: () => 'cs_1',
    });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'rename', session_id: 'cs_1', title: '修复历史列表' }));
    expect(titleUpdater).toHaveBeenCalledWith('cs_1', '修复历史列表');
    expect(res.status).toBe('ok');
    expect(res.title).toBe('修复历史列表');
  });

  it('缺 title → 清晰错误；无注入时落到 repo.updateTitle（记忆会话）', async () => {
    const res = JSON.parse(await createSessionTool(makeCtx()).execute({ operation: 'rename', session_id: 'cs_1' }));
    expect(res.status).toBe('error');

    const updateTitle = vi.fn(() => ({ id: 'sess_mem', title: '记忆会话' }));
    const ctx = makeCtx({ chatSessionRepo: { getSession: vi.fn(() => makeSession({ id: 'sess_mem', agentId: 'agt-A' })), updateTitle } as never });
    const res2 = JSON.parse(await createSessionTool(ctx).execute({ operation: 'rename', session_id: 'sess_mem', title: '记忆会话' }));
    expect(updateTitle).toHaveBeenCalledWith('sess_mem', '记忆会话');
    expect(res2.status).toBe('ok');
  });
});

describe('P3: cs_* ↔ memory session 解析 + 当前会话自证', () => {
  it('get 用 cs_* id → 解析到绑定的内存会话', async () => {
    const getSession = vi.fn(() => makeSession());
    const ctx = makeCtx({
      chatSessionRepo: {
        listSessionsPaginated: vi.fn(() => ({ sessions: [makeSession()], total: 1, page: 1, pageSize: 20, hasMore: false })),
        getSession,
        listMessagesPaginated: vi.fn(() => ({ messages: [makeMsg()], total: 1, page: 1, pageSize: 50, hasMore: false })),
        countMessagesByAgent: vi.fn(() => 0),
      } as never,
      resolveMemorySessionByDbSessionId: (id) => (id === 'cs_live' ? 'sess_mem_1' : null),
    });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'get', session_id: 'cs_live' }));
    expect(res.status).toBe('ok');
    expect(getSession).toHaveBeenCalledWith('sess_mem_1');
    expect(res.session.chatSessionId).toBe('cs_live');
  });

  it('get 用无法解析的 cs_* id → 不是干瘪的 not_found，而是解释两种 id 空间', async () => {
    const ctx = makeCtx({ resolveMemorySessionByDbSessionId: () => null });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'get', session_id: 'cs_orphan' }));
    expect(res.status).toBe('not_found');
    expect(res.chatSessionId).toBe('cs_orphan');
    expect(String(res.message)).toContain('cs_*');
    expect(String(res.message)).toContain('status');
  });

  it('status 不传 session_id → 默认当前会话，并回显双 id', async () => {
    const ctx = makeCtx({
      currentMemorySessionId: () => 'sess_mem_1',
      currentDbSessionId: () => 'cs_live',
    });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'status' }));
    expect(res.status).toBe('ok');
    expect(res.sessionId).toBe('sess_mem_1');
    expect(res.chatSessionId).toBe('cs_live');
    expect(res.isCurrent).toBe(true);
  });

  it('rename 不传 session_id → 作用于当前聊天会话（修正文档/实现不一致）', async () => {
    const titleUpdater = vi.fn();
    const ctx = makeCtx({
      titleUpdater,
      currentMemorySessionId: () => 'sess_mem_1',
      currentDbSessionId: () => 'cs_live',
    });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'rename', title: '修复历史列表' }));
    expect(res.status).toBe('ok');
    expect(titleUpdater).toHaveBeenCalledWith('cs_live', '修复历史列表');
    expect(res.chatSessionId).toBe('cs_live');
  });

  it('list 标出当前会话，并如实报告磁盘总数（内存只热加载一部分）', async () => {
    const ctx = makeCtx({
      currentMemorySessionId: () => 'cs-1',
      currentDbSessionId: () => 'cs_live',
      diskSessionCount: () => 500,
    });
    const res = JSON.parse(await createSessionTool(ctx).execute({ operation: 'list' }));
    expect(res.current).toEqual({ memorySessionId: 'cs-1', chatSessionId: 'cs_live' });
    expect(res.sessions[0].isCurrent).toBe(true);
    expect(res.totalOnDisk).toBe(500);
    expect(String(res.note)).toContain('on disk');
  });
});
