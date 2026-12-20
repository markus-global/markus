/**
 * SessionCacheBadgeHost —— 气泡底部读数挂载点的宿主级取证。
 *
 * 用真实宿主组件 + mock `api.sessions.cacheMetrics` 证明：
 *  1. 挂载后按 (sessionId, messageId) 拉一次（读数绑定到那一条气泡），按接口返回渲染读数；
 *  2. cacheHitRate: null → 「未知」，不渲染 0%；
 *  3. 占位/空 sessionId、缺 messageId 不请求也不渲染；
 *  4. llmCalls === 0（这条气泡没有可归属的 llm 调用）→ 不画徽章；
 *  5. Team.tsx 在气泡底部的 hover 操作行里挂载宿主，并把 msg.id 传进去。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionCacheBadgeHost } from './SessionCacheBadgeHost.tsx';
import { resetMessageUsageBatchForTests } from '../lib/messageUsageBatch.ts';

const h = vi.hoisted(() => ({ cacheMetrics: vi.fn(), messageUsages: vi.fn() }));

vi.mock('../api.ts', () => ({
  api: {
    sessions: {
      cacheMetrics: (...args: unknown[]) => h.cacheMetrics(...args),
      messageUsages: (...args: unknown[]) => h.messageUsages(...args),
    },
  },
}));

const metrics = (over: Record<string, unknown> = {}) => ({
  sessionId: 'cs_1',
  llmCalls: 12,
  inputTokens: 18_400,
  outputTokens: 900,
  cacheReadTokens: 12_300,
  cacheWriteTokens: 0,
  promptTokensTotal: 18_400,
  cacheHitRate: 0.6684,
  cacheHitSamples: 12,
  lastLlmAt: '2026-12-15T10:00:00.000Z',
  contextWindow: 1_000_000,
  contextUsedPct: 42,
  ...over,
});

describe('SessionCacheBadgeHost — 气泡底部挂载宿主', () => {
  afterEach(() => {
    cleanup();
    resetMessageUsageBatchForTests();
    h.cacheMetrics.mockReset();
    h.messageUsages.mockReset();
  });

  it('按 (sessionId, messageIds) 批量拉该气泡那一轮的读数并渲染', async () => {
    h.messageUsages.mockResolvedValue({ usages: { cm_1: metrics() } });
    const { container } = render(<SessionCacheBadgeHost sessionId="cs_1" messageId="cm_1" />);
    await waitFor(() => expect(container.querySelector('[data-session-cache]')).toBeTruthy());
    expect(h.messageUsages).toHaveBeenCalledWith('cs_1', ['cm_1']);
    expect(container.querySelector('[data-session-cache]')!.textContent).toBe(
      'Cache hit 67% · input 18.4k tokens · output 900 tokens · context 42%',
    );
  });

  it('cacheHitRate: null → 未知，不画 0%', async () => {
    h.messageUsages.mockResolvedValue({
      usages: { cm_1: metrics({ cacheHitRate: null, cacheHitSamples: 0, cacheReadTokens: 0 }) },
    });
    const { container } = render(<SessionCacheBadgeHost sessionId="cs_1" messageId="cm_1" />);
    await waitFor(() => expect(container.querySelector('[data-session-cache]')).toBeTruthy());
    const node = container.querySelector('[data-session-cache]') as HTMLElement;
    expect(node.dataset['sessionCache']).toBe('unknown');
    expect(node.textContent).toBe('Cache hit ?');
    expect(node.textContent).not.toContain('0%');
  });

  it('这条气泡没有可归属的 llm 调用（llmCalls = 0）→ 不画徽章', async () => {
    h.messageUsages.mockResolvedValue({
      usages: { cm_old: metrics({ llmCalls: 0, cacheHitRate: null, cacheHitSamples: 0 }) },
    });
    const { container } = render(<SessionCacheBadgeHost sessionId="cs_1" messageId="cm_old" />);
    await waitFor(() => expect(h.messageUsages).toHaveBeenCalledWith('cs_1', ['cm_old']));
    expect(container.querySelector('[data-session-cache]')).toBeNull();
  });

  it('占位/空 sessionId、缺 messageId 不请求也不渲染', () => {
    const a = render(<SessionCacheBadgeHost sessionId="__new__" messageId="cm_1" placeholderId="__new__" />);
    expect(h.messageUsages).not.toHaveBeenCalled();
    expect(a.container.querySelector('[data-session-cache]')).toBeNull();
    a.unmount();
    const b = render(<SessionCacheBadgeHost sessionId="cs_1" />);
    expect(h.messageUsages).not.toHaveBeenCalled();
    expect(b.container.querySelector('[data-session-cache]')).toBeNull();
  });

  it('Team.tsx 在消息气泡底部的 hover 操作行里挂载宿主，并把 msg.id 传进去', () => {
    const self = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(join(self, '../pages/Team.tsx'), 'utf8');
    expect(src).toContain("import { SessionCacheBadgeHost } from '../components/SessionCacheBadgeHost.tsx'");
    expect(src).toContain('<SessionCacheBadgeHost sessionId={activeSessionId} messageId={msg.id}');
    // 只挂一次，且在 MessageActions 所在 hover 容器里（不是头部）
    expect(src.split('<SessionCacheBadgeHost').length - 1).toBe(1);
    const mountIdx = src.indexOf('<SessionCacheBadgeHost');
    const actionsIdx = src.indexOf('group-hover/msg:opacity-100');
    expect(actionsIdx).toBeGreaterThan(-1);
    expect(mountIdx).toBeGreaterThan(actionsIdx);
  });
});
