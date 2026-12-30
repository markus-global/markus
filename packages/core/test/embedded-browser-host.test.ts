import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { EmbeddedBrowserHost } from '../src/tools/embedded-browser-host.js';
import {
  EMBEDDED_ONLY_TOOLS,
  chooseChromeDevtoolsBackend,
  embeddedOnlyUnsupportedMessage,
  getBridgeToolDescriptors,
} from '../src/tools/markus-browser-mcp.js';

type BackendCtx = Parameters<typeof chooseChromeDevtoolsBackend>[1];

/**
 * Runs a tool call through the REAL core routing decision
 * (`chooseChromeDevtoolsBackend`) the same way `registerChromeDevtoolsLazy` does.
 * (No hand-written simulation — a copy of the routing logic is exactly what let
 * the descriptor list and the backend drift apart before.)
 */
async function callThroughRouting(
  toolName: string,
  args: Record<string, unknown>,
  opts: {
    browserMode?: BackendCtx['browserMode'];
    bridgeConnected: boolean;
    bridgeCall?: (name: string, args: Record<string, unknown>) => Promise<{ content: string; error?: string }>;
    embedded?: EmbeddedBrowserHost | null;
    npxCall?: (name: string, args: Record<string, unknown>) => Promise<string>;
  },
): Promise<string> {
  const choice = chooseChromeDevtoolsBackend(toolName, {
    browserMode: opts.browserMode ?? 'embedded',
    embeddedAvailable: !!opts.embedded?.available(),
    bridgeConnected: opts.bridgeConnected,
  });
  if (choice.kind === 'unavailable') return choice.message;
  if (choice.kind === 'embedded') {
    const result = await opts.embedded!.callTool(toolName, args);
    if (result.error) return `Error: ${result.error}`;
    return result.content;
  }
  if (choice.kind === 'bridge') {
    const result = await (opts.bridgeCall ?? (async () => ({ content: 'bridge-ok' })))(toolName, args);
    if (result.error) return `Error: ${result.error}`;
    return result.content;
  }
  const { _pageId, ...cleanArgs } = args;
  void _pageId;
  return (opts.npxCall ?? (async () => 'npx-ok'))(toolName, cleanArgs);
}

describe('embedded browser host routing', () => {
  it('exposes the same tool surface as the bridge descriptors', () => {
    const names = getBridgeToolDescriptors().map(d => d.name);
    expect(names).toContain('new_page');
    expect(names).toContain('take_snapshot');
    expect(names).toContain('navigate_page');
    expect(names).toContain('evaluate_script');
    expect(names).toContain('present_page');
  });

  it('embedded 模式下两者都在 → 内置浏览器优先（与 agent-manager 实际顺序一致，不是 bridge 优先）', async () => {
    const bridgeCall = vi.fn(async () => ({ content: 'bridge-ok' }));
    const embedded: EmbeddedBrowserHost = {
      available: () => true,
      callTool: vi.fn(async () => ({ content: 'embedded-ok' })),
    };
    const out = await callThroughRouting('list_pages', {}, {
      bridgeConnected: true,
      bridgeCall,
      embedded,
      npxCall: async () => 'npx-ok',
    });
    expect(out).toBe('embedded-ok');
    expect(embedded.callTool).toHaveBeenCalled();
    expect(bridgeCall).not.toHaveBeenCalled();
  });

  it('embedded 宿主不可用且 extension 连着 → 走 bridge', async () => {
    const bridgeCall = vi.fn(async () => ({ content: 'bridge-ok' }));
    const out = await callThroughRouting('list_pages', {}, {
      bridgeConnected: true,
      bridgeCall,
      embedded: { available: () => false, callTool: async () => ({ content: 'nope' }) },
    });
    expect(out).toBe('bridge-ok');
    expect(bridgeCall).toHaveBeenCalled();
  });

  it('system-chrome 模式 + extension 连着 → bridge（忽略 embedded）', async () => {
    const bridgeCall = vi.fn(async () => ({ content: 'bridge-ok' }));
    const out = await callThroughRouting('list_pages', {}, {
      browserMode: 'system-chrome',
      bridgeConnected: true,
      bridgeCall,
      embedded: { available: () => true, callTool: async () => ({ content: 'embedded-should-not-run' }) },
    });
    expect(out).toBe('bridge-ok');
  });

  it('uses embedded host when bridge is down', async () => {
    const embedded: EmbeddedBrowserHost = {
      available: () => true,
      callTool: vi.fn(async () => ({ content: '1: https://example.com [selected]' })),
    };
    const npxCall = vi.fn(async () => 'npx-ok');
    const out = await callThroughRouting('list_pages', {}, {
      bridgeConnected: false,
      embedded,
      npxCall,
    });
    expect(out).toContain('example.com');
    expect(embedded.callTool).toHaveBeenCalledWith('list_pages', {});
    expect(npxCall).not.toHaveBeenCalled();
  });

  it('falls back to npx when neither bridge nor embedded is available', async () => {
    const npxCall = vi.fn(async () => 'npx-ok');
    const out = await callThroughRouting('list_pages', { _pageId: 3 }, {
      bridgeConnected: false,
      embedded: { available: () => false, callTool: async () => ({ content: '' }) },
      npxCall,
    });
    expect(out).toBe('npx-ok');
    expect(npxCall).toHaveBeenCalledWith('list_pages', {});
  });

  it('system-chrome mode without extension: single "backend unavailable" text (embedded ignored)', async () => {
    const out = await callThroughRouting('list_pages', {}, {
      browserMode: 'system-chrome',
      bridgeConnected: false,
      embedded: { available: () => true, callTool: async () => ({ content: 'embedded-ok' }) },
      npxCall: async () => 'npx-ok',
    });
    expect(out).toContain('browser.mode is set to "system-chrome"');
    expect(out).toContain('(tool: list_pages)');
  });
});

describe('embedded-only tools (present_page) — 一处给 unsupported', () => {
  const unsupportedText = embeddedOnlyUnsupportedMessage('present_page');

  it('present_page 在 embedded-only 闭集里，其他 descriptor 不在', () => {
    expect(EMBEDDED_ONLY_TOOLS.has('present_page')).toBe(true);
    expect(EMBEDDED_ONLY_TOOLS.has('new_page')).toBe(false);
    expect(EMBEDDED_ONLY_TOOLS.has('take_screenshot')).toBe(false);
  });

  it('② extension 连着（默认 embedded 模式、桌面宿主不可用）→ 不是 bridge 的错误文本，而是 core 的那一句', async () => {
    const bridgeCall = vi.fn(async () => ({ content: 'bridge-should-not-be-called' }));
    const out = await callThroughRouting('present_page', { _pageId: 5 }, {
      bridgeConnected: true,
      bridgeCall,
      embedded: null,
      npxCall: async () => 'npx-should-not-be-called',
    });
    expect(out).toBe(unsupportedText);
    expect(bridgeCall).not.toHaveBeenCalled();
  });

  it('③ npx 路径（extension 未连接）→ 同一句 core 文案，不进 npx', async () => {
    const npxCall = vi.fn(async () => 'npx-should-not-be-called');
    const out = await callThroughRouting('present_page', {}, {
      bridgeConnected: false,
      embedded: { available: () => false, callTool: async () => ({ content: '' }) },
      npxCall,
    });
    expect(out).toBe(unsupportedText);
    expect(npxCall).not.toHaveBeenCalled();
  });

  it('① 桌面 embedding 可用 → 真的落到 embedded 宿主，且带上注入的 _pageId', async () => {
    const callTool = vi.fn(async () => ({ content: 'Presentation requested for https://example.com' }));
    const out = await callThroughRouting('present_page', { _pageId: 5, reason: 'see the chart' }, {
      bridgeConnected: true, // bridge 连着也必须走 embedded：present_page 只有 embedded 实现
      embedded: { available: () => true, callTool },
    });
    expect(out).toContain('Presentation requested');
    expect(callTool).toHaveBeenCalledWith('present_page', { _pageId: 5, reason: 'see the chart' });
  });

  it('system-chrome 模式下 present_page 也是那一句 —— 即使桌面宿主报告 available（生产形状）', async () => {
    // 生产里 desktop 的 available() 是常量 true（main.ts 启动即 setEmbeddedBrowserHost），
    // 所以 system-chrome 模式下 embeddedAvailable 也是 true ⇒ 只能按「可用」而不是「可广告」闸门。
    const bridgeCall = vi.fn(async () => ({ content: 'extension-should-not-be-called' }));
    const out = await callThroughRouting('present_page', {}, {
      browserMode: 'system-chrome',
      bridgeConnected: true,
      bridgeCall,
      embedded: { available: () => true, callTool: async () => ({ content: 'embedded-should-not-run' }) },
    });
    expect(out).toBe(unsupportedText);
    expect(bridgeCall).not.toHaveBeenCalled();
  });

  it('system-chrome 模式 + 宿主不可用 + extension 未连接：仍是那一句，不是 "backend unavailable" 文案', async () => {
    const out = await callThroughRouting('present_page', {}, {
      browserMode: 'system-chrome',
      bridgeConnected: false,
      embedded: { available: () => false, callTool: async () => ({ content: '' }) },
    });
    expect(out).toBe(unsupportedText);
  });

  it('文案职责写清：非阻塞、用户可能不看、不等于已展示', () => {
    const desc = getBridgeToolDescriptors().find(d => d.name === 'present_page')!.description;
    expect(desc).toMatch(/Non-blocking/i);
    expect(desc).toMatch(/may never look|does NOT mean/);
    expect(desc).toMatch(/built-in browser/);
  });

  it('navigate_page 文案说清：在 claimed 的用户 tab 上导航会动用户的页（claim=同意操作，含导航）', () => {
    const desc = getBridgeToolDescriptors().find(d => d.name === 'navigate_page')!.description;
    expect(desc).toMatch(/SHARED TAB/);
    expect(desc).toMatch(/claiming is consent to operate/i);
    expect(desc).toMatch(/new_page/);
  });
});

describe('descriptor 全集 ↔ desktop embedded backend（防假绿：加描述符不实现也能过）', () => {
  // 刻意耦合：这里读 desktop 源码。descriptor 全集在 core、实现分派在 desktop，
  // 这条门禁是两者之间的契约；任一侧改路径/改名都该把这条测试改醒（不是无声通过）。
  const backendSrc = readFileSync(
    fileURLToPath(new URL('../../desktop/src/embedded-browser-backend.ts', import.meta.url)),
    'utf8',
  );
  // 先剔掉注释：「被注释掉的 case」不算实现。
  const backendCode = backendSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

  it('每个 descriptor 名都在 desktop backend 的 dispatch 里有一个活着的 case（注释里的不算）', () => {
    const missing = getBridgeToolDescriptors()
      .map(d => d.name)
      .filter(name => !backendCode.includes(`case '${name}':`));
    expect(missing).toEqual([]);
  });

  it('未实现的名字仍落到那一条通用 unsupported（不是每个 backend 各写文案）', () => {
    expect(backendCode).toMatch(/Unsupported embedded browser tool: \$\{name\}/);
  });
});
