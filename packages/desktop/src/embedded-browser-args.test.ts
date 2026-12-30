import { describe, expect, it } from 'vitest';
import { pageIdTypeError, postClosePageId, requireToolPageId, resolveToolPageId } from './embedded-browser-args.js';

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

  it('pageId 传成字符串 → 明确类型错误，而不是 “Page N not found”（后者会被 browser-session 当成 stale page 报「closed externally」）', () => {
    const err = pageIdTypeError({ pageId: '5' });
    expect(err).toMatch(/pageId must be a number/);
    expect(err).not.toMatch(/not found/i);
    expect(pageIdTypeError({ pageId: 5 })).toBeNull();
    expect(pageIdTypeError({ pageId: 5, _pageId: 7 })).toBeNull();
    expect(pageIdTypeError({ _pageId: 7 })).toBeNull();
    expect(pageIdTypeError({})).toBeNull();
    expect(pageIdTypeError({ pageId: Number.NaN })).toMatch(/pageId must be a number/);
  });

  it('select_page / close_page / resolvePageArgs 都在用 pageId 之前先过 pageIdTypeError（源码不变量）', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(fileURLToPath(new URL('./embedded-browser-backend.ts', import.meta.url)), 'utf8');
    expect(src.match(/pageIdTypeError\(args\)/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    // 每次 `args.pageId as number` 之前都已过类型校验
    const castIdx = src.indexOf('args.pageId as number');
    expect(castIdx).toBeGreaterThan(0);
    expect(src.lastIndexOf('pageIdTypeError(args)', castIdx)).toBeGreaterThan(0);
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

  it('requireToolPageId：显式 pageId → 注入的 _pageId；都没有就是会话级报错（不回退全局 selected page）', () => {
    expect(requireToolPageId({ pageId: 3 })).toEqual({ ok: true, pageId: 3 });
    expect(requireToolPageId({ pageId: 3, _pageId: 9 })).toEqual({ ok: true, pageId: 3 });
    expect(requireToolPageId({ _pageId: 4 })).toEqual({ ok: true, pageId: 4 });

    const miss = requireToolPageId({});
    expect(miss.ok).toBe(false);
    if (!miss.ok) expect(miss.message).toMatch(/No page given for this session/);
    // 类型错（字符串）视作「没有可用的页」→ 同样是报错，而不是悄悄用全局页
    expect(requireToolPageId({ pageId: '5' }).ok).toBe(false);
  });

  it('backend 源码不变量：resolvePageArgs 走 requireToolPageId，不再用 resolveEmbeddedBrowserId(undefined) 的全局回退', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(fileURLToPath(new URL('./embedded-browser-backend.ts', import.meta.url)), 'utf8');
    expect(src).toMatch(/requireToolPageId\(args\)/);
    expect(src).not.toMatch(/resolveEmbeddedBrowserId\(\s*undefined\s*\)/);
    expect(src).not.toMatch(/p\.selected\b/);
  });

  it('postClosePageId：close_page 的返回列表标「关掉之后」的当前页 —— 显式 pageId 是刚被销毁的页，不算', async () => {
    expect(postClosePageId({ pageId: 1, _pageId: 2 })).toBe(2);
    // 关掉的是最后一页 → 没有剩余当前页 → 一个都不标
    expect(postClosePageId({ pageId: 1 })).toBeUndefined();
    expect(postClosePageId({})).toBeUndefined();
    expect(postClosePageId({ _pageId: '2' })).toBeUndefined();
    expect(postClosePageId({ _pageId: Number.NaN })).toBeUndefined();

    // 源码不变量：close_page 用 postClosePageId，不再用 callersPageId(args)
    // （对 close_page 来说那会解析成刚关掉的 pageId → 列表永远没有 [selected]）
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(fileURLToPath(new URL('./embedded-browser-backend.ts', import.meta.url)), 'utf8');
    const closeCase = src.slice(src.indexOf("case 'close_page':"), src.indexOf("case 'list_pages':"));
    expect(closeCase).toContain('formatPageList(postClosePageId(args))');
    expect(closeCase).not.toContain('callersPageId(args)');
  });
});
