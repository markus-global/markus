import { describe, expect, it } from 'vitest';
import { resolveToolPageId } from './embedded-browser-args.js';

describe('embedded browser · 页面参数语义（present_page 的 pageId vs 注入的 _pageId）', () => {
  it('双跑 ①：显式 pageId 优先（agent 点名了某页，即使会话当前页是另一页）', () => {
    // wrapToolHandlers 注入了 _pageId=5（会话当前页），agent 要展示 pageId=2
    expect(resolveToolPageId({ pageId: 2, _pageId: 5, reason: 'look' })).toBe(2);
  });

  it('双跑 ②：省略 pageId 时用注入的 _pageId（= 本会话当前页）', () => {
    expect(resolveToolPageId({ _pageId: 5, reason: 'look' })).toBe(5);
  });

  it('两者都没有 → undefined（交回 resolveEmbeddedBrowserId 的默认兜底）', () => {
    expect(resolveToolPageId({ reason: 'look' })).toBeUndefined();
  });

  it('非数字 / NaN 不被当成页码（不静默转 0）', () => {
    expect(resolveToolPageId({ pageId: '2', _pageId: Number.NaN })).toBeUndefined();
    expect(resolveToolPageId({ pageId: Number.NaN, _pageId: 7 })).toBe(7);
    expect(resolveToolPageId({ pageId: null, _pageId: 7 })).toBe(7);
  });

  it('语义单一：present_page 不另立 _pageId 例外（同一函数同时服务 resolvePageArgs 与 list_pages 选中标记）', async () => {
    // 源码不变量：backend 里不再有各自写的 pageId ?? _pageId
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(fileURLToPath(new URL('./embedded-browser-backend.ts', import.meta.url)), 'utf8');
    expect(src).not.toMatch(/args\.pageId\s*\?\?\s*args\._pageId/);
    expect(src).not.toMatch(/args\._pageId\s*\?\?\s*args\.pageId/);
    expect(src).toContain("resolveToolPageId(args)");
  });
});
