import { describe, expect, it, vi } from 'vitest';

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
 * #597 真机事故回归：`DELETE /api/sessions/:id` 按规范回 **204 无 body**
 * （org-manager `json(res, 204, {})` 走 bodyless 分支）。通用 `request()`
 * 此前无条件 `res.json()` —— 204 上抛 "Unexpected end of JSON input"，
 * 删除在 UI 上表现为「失败 toast」而服务端其实已删。
 */
describe('request() 对 204 无 body 响应（#597）', () => {
  it('sessions.delete 在 204 上 resolve 而不是抛 JSON 解析错', async () => {
    const { api } = await import('./api.ts');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    await expect(api.sessions.delete('cs_x')).resolves.toBeUndefined();
    vi.unstubAllGlobals();
  });

  it('204 之外的 JSON body 响应不受影响', async () => {
    const { api } = await import('./api.ts');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));
    await expect(api.settings.getOrg()).resolves.toEqual({ ok: true });
    vi.unstubAllGlobals();
  });
});

/**
 * 批量批准不得替用户选「立即运行定时任务」（Owner 2026-12-29 事故）：
 * 预检与确认两个请求都不得带 `runNow`，否则服务端会把定时任务立刻开跑。
 */
describe('approveTasksBulk 请求体不带 runNow', () => {
  it('dryRun 预检与确认请求都没有 runNow 字段', async () => {
    const { api } = await import('./api.ts');
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) =>
      Response.json({ approved: [], skipped: [], failed: [] }));
    vi.stubGlobal('fetch', fetchMock);

    await api.requirements.approveTasksBulk('req_1', { dryRun: true });
    await api.requirements.approveTasksBulk('req_1');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      const body = JSON.parse(String((call[1] as RequestInit).body)) as Record<string, unknown>;
      expect(body).not.toHaveProperty('runNow');
    }
    vi.unstubAllGlobals();
  });
});
