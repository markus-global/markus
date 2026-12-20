/**
 * POST /api/sidebar-previews · L1 agent 行「最新消息」预览（Owner 2026-12-19）。
 *
 * 路由原先取 `listSessionsPaginated(...).sessions[0]`，而它按
 * `is_main DESC, last_message_at DESC` 排 → 恒是主会话（哪怕几天没动过）。
 * 现在按 lastMessageAt 取最活跃的 session tab；最活跃的若是空会话，
 * 往后找最多 PREVIEW_CANDIDATE_LIMIT 条。纯排序规则的单测在
 * src/sidebar-preview.test.ts；这里钉住路由真的消费它。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer, request, type TestContext } from './api-server-test-helpers.js';

process.env['AUTH_ENABLED'] = 'false';

const AGENT = 'agt_preview';

type Row = { id: string; createdAt: Date; lastMessageAt: Date; isMain: boolean };

function seed(ctx: TestContext, sessions: Row[], messages: Record<string, string>) {
  const repo = ctx.storage.chatSessionRepo as unknown as {
    listSessionsPaginated: ReturnType<typeof vi.fn>;
    getMessages: ReturnType<typeof vi.fn>;
  };
  repo.listSessionsPaginated = vi.fn(() => ({
    sessions, total: sessions.length, page: 1, pageSize: 50, hasMore: false,
  }));
  repo.getMessages = vi.fn(async (sessionId: string) => {
    const text = messages[sessionId];
    return { messages: text ? [{ id: `m_${sessionId}`, content: text }] : [], hasMore: false };
  });
  return repo;
}

const post = (ctx: TestContext) =>
  request(ctx.server, 'POST', '/api/sidebar-previews', { agentIds: [AGENT], channels: [] });

describe('POST /api/sidebar-previews · 最活跃会话预览', () => {
  let ctx: TestContext;
  beforeEach(() => { ctx = createTestServer(); });

  it('主会话更旧时，预览取最活跃的非主会话（文本与时间戳都来自它）', async () => {
    seed(ctx, [
      { id: 'main', createdAt: new Date('2026-12-01T00:00:00Z'), lastMessageAt: new Date('2026-12-10T00:00:00Z'), isMain: true },
      { id: 'recent', createdAt: new Date('2026-12-19T00:00:00Z'), lastMessageAt: new Date('2026-12-19T10:00:00Z'), isMain: false },
    ], { main: '主会话旧消息', recent: '活跃会话最新一条' });
    const res = await post(ctx);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.raw) as { agents: Record<string, { text?: string; at?: string; earliestCreatedAt?: string }> };
    expect(body.agents[AGENT]!.text).toBe('活跃会话最新一条');
    expect(body.agents[AGENT]!.at).toBe('2026-12-19T10:00:00.000Z');
    // 创建时间仍取最早会话
    expect(body.agents[AGENT]!.earliestCreatedAt).toBe('2026-12-01T00:00:00.000Z');
  });

  it('最活跃的是空会话 → 往后回落一条有消息的候选', async () => {
    const repo = seed(ctx, [
      { id: 'main', createdAt: new Date('2026-12-01T00:00:00Z'), lastMessageAt: new Date('2026-12-18T00:00:00Z'), isMain: true },
      { id: 'active', createdAt: new Date('2026-12-18T00:00:00Z'), lastMessageAt: new Date('2026-12-19T09:00:00Z'), isMain: false },
      { id: 'empty', createdAt: new Date('2026-12-19T11:00:00Z'), lastMessageAt: new Date('2026-12-19T11:00:00Z'), isMain: false },
    ], { main: '主会话旧消息', active: '活跃会话最新一条' });
    const res = await post(ctx);
    const body = JSON.parse(res.raw) as { agents: Record<string, { text?: string; at?: string }> };
    expect(body.agents[AGENT]!.text).toBe('活跃会话最新一条');
    expect(body.agents[AGENT]!.at).toBe('2026-12-19T09:00:00.000Z');
    expect(repo.getMessages.mock.calls.map(c => c[0])).toEqual(['empty', 'active']);
  });

  it('候选有界：前 3 条都空/失败就不再往后翻（不拉满整张列表）', async () => {
    const sessions: Row[] = Array.from({ length: 8 }, (_, i) => ({
      id: `s${i}`,
      createdAt: new Date(`2026-12-${String(10 + i).padStart(2, '0')}T00:00:00Z`),
      lastMessageAt: new Date(`2026-12-${String(10 + i).padStart(2, '0')}T00:00:00Z`),
      isMain: i === 0,
    }));
    const repo = seed(ctx, sessions, {});
    const res = await post(ctx);
    const body = JSON.parse(res.raw) as { agents: Record<string, { text?: string }> };
    expect(body.agents[AGENT]!.text).toBeUndefined();
    expect(repo.getMessages).toHaveBeenCalledTimes(3);
    expect(repo.getMessages.mock.calls.map(c => c[0])).toEqual(['s7', 's6', 's5']);
  });
});
