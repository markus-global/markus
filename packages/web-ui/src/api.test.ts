import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

// api.ts reads `window` at module load (Hub base URL); jsdom is not installed in
// this repo, so stub the minimum surface BEFORE importing it.
vi.hoisted(() => {
  (globalThis as unknown as { window: unknown }).window = {
    __MARKUS_HUB_BASE_URL__: '',
    location: { origin: 'http://localhost' },
  } as unknown as Window & typeof globalThis;
  return true;
});

/**
 * Transport contract for reasoning deltas.
 *
 * The server emits `thinking_delta` with RAW reasoning text. `dispatchThinkingDelta`
 * is the single routing point shared by `agents.messageStream` and
 * `sessions.reattachStream`, so these tests lock down the rule that reasoning
 * must never travel to consumers as inline prose on `onChunk` — that round-trip
 * (encode marker → parse marker) is what silently dropped live thinking before.
 */
describe('dispatchThinkingDelta', () => {
  it('routes raw reasoning to onThinking and leaves onChunk untouched', async () => {
    const { dispatchThinkingDelta } = await import('./api.ts');
    const chunks: string[] = [];
    const thoughts: string[] = [];

    dispatchThinkingDelta(
      { onChunk: c => chunks.push(c), onThinking: t => thoughts.push(t) },
      '推理 A',
    );

    expect(thoughts).toEqual(['推理 A']);
    expect(chunks).toEqual([]);
  });

  it('never lets reasoning reach the answer channel even mid-word', async () => {
    const { dispatchThinkingDelta } = await import('./api.ts');
    const chunks: string[] = [];
    dispatchThinkingDelta({ onChunk: c => chunks.push(c), onThinking: () => {} }, 'think');
    expect(chunks.join('')).not.toContain('think');
  });

  it('falls back to the legacy <think> protocol only when onThinking is absent', async () => {
    const { dispatchThinkingDelta } = await import('./api.ts');
    const chunks: string[] = [];
    dispatchThinkingDelta({ onChunk: c => chunks.push(c) }, '推理 B');
    // Locks the legacy transport spelling — if this changes, the inline parsers
    // kept for un-wired legacy implementations must change with it.
    expect(chunks).toEqual(['<think>推理 B</think>']);
  });

  it('is a no-op-safe when a consumer provides neither handler', async () => {
    const { dispatchThinkingDelta } = await import('./api.ts');
    expect(() => dispatchThinkingDelta({}, '推理 C')).not.toThrow();
  });
});

/**
 * request() 的 GET 去重缓存契约（2026-12-24 事故）。
 *
 * GET 按 path 做 3s TTL 去重。mutation（POST/DELETE）只失效自身 basePath 下的
 * 缓存键——失效不到无关 path（如 `/settings/computer-use`）。于是 mutation 之后
 * 的显式 refresh 会命中 mutation 前的缓存响应：Computer Use 页「取消全选」时
 * 陈旧的全选载荷覆盖乐观更新，勾选「闪烁一下又弹回」。契约：`fresh: true`
 * 旁路缓存读取（仍写回缓存），供 mutation 后的显式刷新使用。
 */
describe('request dedup cache (GET TTL + fresh bypass)', () => {
  const jsonResponse = (n: number) => ({
    ok: true,
    status: 200,
    json: async () => ({ assignedAgents: Array.from({ length: n }, (_, i) => ({ id: `agt_${i}`, name: `A${i}` })) }),
  });
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    // 模块级缓存跨测试共享：显式清空，保证每个测试从冷缓存开始。
    const { invalidateApiCache } = await import('./api.ts');
    invalidateApiCache();
    fetchMock = vi.fn(async () => jsonResponse(0));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a second GET within the TTL reuses the first response (no new fetch)', async () => {
    const { api } = await import('./api.ts');
    fetchMock.mockResolvedValueOnce(jsonResponse(1));
    const p1 = api.settings.getComputerUseStatus();
    const p2 = api.settings.getComputerUseStatus();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r1).toBe(r2);
  });

  it('fresh GET bypasses the cache; later deduped reads see the fresh value', async () => {
    const { api } = await import('./api.ts');
    // mutation 前：普通 GET 缓存了 n=98 的陈旧载荷
    fetchMock.mockResolvedValueOnce(jsonResponse(98));
    const stale = await api.settings.getComputerUseStatus();
    expect(stale.assignedAgents).toHaveLength(98);

    // mutation 后的显式刷新：fresh 旁路缓存 → 真发请求 → n=0
    fetchMock.mockResolvedValueOnce(jsonResponse(0));
    const fresh = await api.settings.getComputerUseStatus(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fresh.assignedAgents).toHaveLength(0);

    // fresh 响应写回缓存：TTL 内的后续去重读拿到新值、不再发请求
    const deduped = await api.settings.getComputerUseStatus();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(deduped.assignedAgents).toHaveLength(0);
  });
});
