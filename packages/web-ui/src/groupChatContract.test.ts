/**
 * `groupChats.update` 的 owner 写契约。
 *
 * 群负责人：创建时 POST 必带 ownerId；创建后修改走 `PATCH /group-chats/:id { ownerId }`。
 * 这里钉死**载荷形状**，防止前端悄悄省略 `ownerId`（省略 = 后端不改 → 用户以为改了其实没改）：
 *  - 设置：body 必须含 `{ ownerId: string }`
 *  - 清空：body 必须含 `{ ownerId: null }`（显式 null，不是缺字段）
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.hoisted(() => {
  (globalThis as unknown as { window: unknown }).window = {
    __MARKUS_HUB_BASE_URL__: '',
    location: { origin: 'http://localhost' },
  } as unknown as Window & typeof globalThis;
  return true;
});

type Call = { url: string; init: RequestInit };

describe('groupChats.update — owner 写契约', () => {
  let calls: Call[];
  beforeEach(() => {
    calls = [];
    (globalThis as unknown as { fetch: unknown }).fetch = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return { ok: true, json: async () => ({ ok: true, ownerId: null }) } as unknown as Response;
    });
  });

  it('设置 owner → PATCH /group-chats/:id，body 含 ownerId', async () => {
    const { api } = await import('./api.ts');
    await api.groupChats.update('gc1', { ownerId: 'agt_x' });
    const call = calls.find(c => c.url.includes('/group-chats/gc1'));
    expect(call).toBeTruthy();
    expect(call!.init.method).toBe('PATCH');
    expect(JSON.parse(String(call!.init.body))).toEqual({ ownerId: 'agt_x' });
  });

  it('清空 owner → body 显式含 ownerId: null（不是省略字段）', async () => {
    const { api } = await import('./api.ts');
    await api.groupChats.update('gc1', { ownerId: null });
    const call = calls.find(c => c.url.includes('/group-chats/gc1'));
    expect(call).toBeTruthy();
    expect(JSON.parse(String(call!.init.body))).toEqual({ ownerId: null });
  });
});
