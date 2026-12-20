/**
 * W1+W2 守卫（2026-12-06 review）：布局折叠态单 owner + RightPanel 单状态机。
 *
 * 钉住三张转移表的可判定面：
 *  ① rails 两层（userIntent × spacePressure）——面板开=压、面板关=还原、
 *     手动 Cmd+B 折叠不被背后推翻、面板开着时用户展开不被后续 open 再压回（LN-4/LN-7/LN-12）；
 *  ② RightPanel 转移收口——toggle 折叠/还原保留同一 tab（stash）、另一模式展示时
 *     Cmd+L 是切换而非压折、openRightPanel 按 payload key 去重（LN-1）；
 *  ③ StrictMode 下转移无双写（LN-2：updater 内副作用的竞态面）+ 持久化携带
 *     折叠池 stash，重载可还原（LN-3）。
 *
 * 证伪方式：对 acb9b829 的旧实现跑本文件应红（close 不还原 / open 再压回 /
 * panelMinWidthFor 不存在）。
 */
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, act } from '@testing-library/react';
import { LayoutProvider, useLayout, type LayoutContextValue } from './LayoutContext.tsx';

/** happy-dom + Node 的实验性 localStorage 会互相抢占 → 自建 stub。 */
function installLocalStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size; },
  });
  return store;
}

const PANEL_KEY = 'markus_right_panel_v1';

let layout: LayoutContextValue | null = null;
function Probe() { layout = useLayout(); return null; }
function mount(opts: { strict?: boolean } = {}) {
  layout = null;
  const tree = (
    <LayoutProvider>
      <Probe />
    </LayoutProvider>
  );
  render(opts.strict ? <StrictMode>{tree}</StrictMode> : tree);
}

const FILE_A = { kind: 'file' as const, path: '/tmp/a.md', title: 'a.md' };
const FILE_B = { kind: 'file' as const, path: '/tmp/b.md', title: 'b.md' };

describe('LayoutContext · rails 两层：userIntent × spacePressure（W1）', () => {
  beforeEach(() => { installLocalStorage(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('panel open takes the space → rails collapse; panel close restores them', () => {
    mount();
    act(() => layout!.openRightPanel(FILE_A));
    expect(layout!.leftCollapsed).toBe(true);
    act(() => layout!.closeRightPanel());
    expect(layout!.leftCollapsed).toBe(false);
  });

  it('manual Cmd+B collapse survives panel open+close (never undone behind the back)', () => {
    mount();
    act(() => layout!.setLeftCollapsed(true));
    act(() => layout!.openRightPanel(FILE_A));
    act(() => layout!.closeRightPanel());
    expect(layout!.leftCollapsed).toBe(true);
  });

  it('user expand during an open panel is not fought by later opens (LN-4)', () => {
    mount();
    act(() => layout!.openRightPanel(FILE_A));
    act(() => layout!.setLeftCollapsed(false)); // 用户显式展开 → 压力解除
    expect(layout!.leftCollapsed).toBe(false);
    act(() => layout!.openRightPanel(FILE_B)); // 面板仍开 → 不得再压回
    expect(layout!.leftCollapsed).toBe(false);
  });

  it('collapseRightPanelOnly restores the rails (LN-7: 关面板无人还原)', () => {
    mount();
    act(() => layout!.openRightPanel(FILE_A));
    act(() => layout!.collapseRightPanelOnly());
    expect(layout!.rightPanelOpen).toBe(false);
    expect(layout!.leftCollapsed).toBe(false);
  });

  /**
   * 回归：右栏每次刷新都自己开回来（Owner 2026-12-08）。
   *
   * 旧实现只折叠 `state.mode` 那个池，另一个模式继续 tabs>0 / collapsed=false。
   * 而 `mode` 本身也被持久化 —— 刷新后 `panelOpenIn()` 看的就是 mode 那一池，
   * 于是右栏自己开回来。真机快照：{mode:'terminal', terminalTabs:10,
   * terminalCollapsed:false, browserCollapsed:true}。
   *
   * 判据：关闭是**一个**事实 —— 两个池都必须折叠。
   */
  it('关闭面板时两个模式一起折叠（否则另一池会让它在刷新后自己开回来）', () => {
    mount();
    act(() => layout!.openRightPanel(FILE_A));              // browser 池有 tab
    act(() => layout!.switchRightPanelMode('terminal'));     // terminal 池也被 ensurePoolOpen 造出 tab
    act(() => layout!.switchRightPanelMode('browser'));      // 回到 browser 再关
    act(() => layout!.collapseRightPanelOnly());

    expect(layout!.rightPanelOpen).toBe(false);
    const saved = JSON.parse(localStorage.getItem(PANEL_KEY)!) as {
      browserCollapsed: boolean; terminalCollapsed: boolean;
    };
    expect(saved.browserCollapsed).toBe(true);
    // 旧实现这里是 false（terminal 不是当时激活的模式）→ 刷新即重新打开
    expect(saved.terminalCollapsed).toBe(true);
  });

  /**
   * 回归：Owner 2026-12-08「是不是要 Cmd+L 和 Cmd+J 都关才有效？」。
   *
   * 同一个 bug 的第二条通道：右上角 × 走 `collapse`，而两个快捷键走
   * `toggleMode`，它的关闭分支只 `collapsePool(currentPool)` —— 于是
   * 「Cmd+J 关掉终端」之后浏览器池仍活着，用户被迫再按 Cmd+L 才关干净。
   * 判据：关的是**这块面板**，不是那一个模式；任一快捷键一次即整体关闭。
   */
  it('Cmd+J 关掉终端时浏览器池一起折叠（不必再按 Cmd+L）', () => {
    mount();
    act(() => layout!.openRightPanel(FILE_A));            // browser 池有 tab
    act(() => layout!.switchRightPanelMode('terminal'));  // terminal 池被 ensure，mode=terminal
    expect(layout!.rightPanelMode).toBe('terminal');

    act(() => layout!.toggleTerminalPanel());             // Cmd+J → 关
    expect(layout!.rightPanelOpen).toBe(false);

    const saved = JSON.parse(localStorage.getItem(PANEL_KEY)!) as {
      browserCollapsed: boolean; terminalCollapsed: boolean;
    };
    expect(saved.browserCollapsed).toBe(true);
    // 旧实现这里是 false → 再刷新，mode 一翻转浏览器池就把面板顶开
    expect(saved.terminalCollapsed).toBe(true);
  });

  it('Cmd+L 关掉浏览器时终端池一起折叠（不必再按 Cmd+J）', () => {
    mount();
    act(() => layout!.openRightPanel(FILE_A));
    act(() => layout!.switchRightPanelMode('terminal'));
    act(() => layout!.switchRightPanelMode('browser'));
    expect(layout!.rightPanelMode).toBe('browser');

    act(() => layout!.toggleRightPanel());                // Cmd+L → 关
    expect(layout!.rightPanelOpen).toBe(false);

    const saved = JSON.parse(localStorage.getItem(PANEL_KEY)!) as {
      browserCollapsed: boolean; terminalCollapsed: boolean;
    };
    expect(saved.browserCollapsed).toBe(true);
    expect(saved.terminalCollapsed).toBe(true);
  });

  it('关掉之后重开只还原该模式，不把另一个池连坐打开', () => {
    mount();
    act(() => layout!.openRightPanel(FILE_A));
    act(() => layout!.switchRightPanelMode('terminal'));
    const termId = layout!.rightPanelTabs[0]!.id;

    act(() => layout!.toggleTerminalPanel());             // 关（两个池都折叠）
    expect(layout!.rightPanelOpen).toBe(false);

    act(() => layout!.toggleTerminalPanel());             // 再开 → 只还原终端
    expect(layout!.rightPanelMode).toBe('terminal');
    expect(layout!.rightPanelOpen).toBe(true);
    expect(layout!.rightPanelTabs[0]!.id).toBe(termId);

    // 浏览器池仍然折叠着：stash 保留（会话没丢），但没有可见 tab
    const saved = JSON.parse(localStorage.getItem(PANEL_KEY)!) as {
      browserCollapsed: boolean; browserTabs: unknown[];
    };
    expect(saved.browserCollapsed).toBe(true);
    expect(saved.browserTabs).toHaveLength(1);
  });

  it('closing the last tab closes the panel and restores the rails', () => {
    mount();
    act(() => layout!.openRightPanel(FILE_A));
    act(() => layout!.closeRightPanelTab(layout!.rightPanelTabs[0]!.id));
    expect(layout!.rightPanelOpen).toBe(false);
    expect(layout!.leftCollapsed).toBe(false);
  });

  it('toggle collapse → the pool is stashed, and expand restores the SAME tab', () => {
    mount();
    act(() => layout!.openRightPanel(FILE_A));
    const firstId = layout!.rightPanelTabs[0]!.id;
    act(() => layout!.toggleRightPanel()); // 折叠（tabs 入 stash）
    expect(layout!.rightPanelOpen).toBe(false);
    expect(layout!.rightPanelTabs).toHaveLength(0);
    act(() => layout!.toggleRightPanel()); // 还原
    expect(layout!.rightPanelOpen).toBe(true);
    expect(layout!.rightPanelTabs[0]!.id).toBe(firstId);
  });
});

describe('LayoutContext · RightPanel 单状态机（W2）', () => {
  beforeEach(() => { installLocalStorage(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('Cmd+L on an empty app creates a blank browser tab', () => {
    mount();
    act(() => layout!.toggleRightPanel());
    expect(layout!.rightPanelMode).toBe('browser');
    expect(layout!.rightPanelOpen).toBe(true);
    expect(layout!.rightPanelTabs).toHaveLength(1);
    expect(layout!.rightPanelTabs[0]!.payload.kind).toBe('url');
  });

  it('Cmd+L while terminal shows switches to browser without collapsing the terminal', () => {
    mount();
    act(() => layout!.toggleTerminalPanel());
    const termId = layout!.rightPanelTabs[0]!.id;
    act(() => layout!.toggleRightPanel()); // 另一模式展示 → 切换 + ensure，不压折终端
    expect(layout!.rightPanelMode).toBe('browser');
    expect(layout!.rightPanelOpen).toBe(true);
    act(() => layout!.toggleTerminalPanel()); // 切回终端
    expect(layout!.rightPanelMode).toBe('terminal');
    expect(layout!.rightPanelOpen).toBe(true);
    expect(layout!.rightPanelTabs[0]!.id).toBe(termId);
  });

  it('StrictMode: repeated toggles land exactly where they should (no updater double-write)', () => {
    mount({ strict: true });
    act(() => layout!.toggleRightPanel()); // open
    act(() => layout!.toggleRightPanel()); // collapse
    act(() => layout!.toggleRightPanel()); // restore
    expect(layout!.rightPanelOpen).toBe(true);
    expect(layout!.rightPanelTabs).toHaveLength(1);
    expect(layout!.leftCollapsed).toBe(true); // 面板开着 → rails 受压折叠
    expect(layout!.rightPanelTabs[0]!.payload.kind).toBe('url');
  });

  it('openRightPanel dedupes by payload key and activates the existing tab', () => {
    mount();
    act(() => layout!.openRightPanel(FILE_A));
    act(() => layout!.openRightPanel(FILE_A));
    expect(layout!.rightPanelTabs).toHaveLength(1);
    expect(layout!.activeRightPanelTabId).toBe(layout!.rightPanelTabs[0]!.id);
  });

  it('updateRightPanelBrowserTab renames the visible tab', () => {
    mount();
    act(() => layout!.openRightPanel({ kind: 'url', url: 'https://a.example', title: 'A', browserId: 'eb_x' }));
    act(() => layout!.updateRightPanelBrowserTab('eb_x', { title: 'A2', url: 'https://a.example/2' }));
    const tab = layout!.rightPanelTabs.find(t => t.payload.kind === 'url')!;
    if (tab.payload.kind !== 'url') throw new Error('expected a url tab');
    expect(tab.payload.url).toBe('https://a.example/2');
    expect(tab.title).toBe('A2');
  });

  it('persisted snapshot carries the collapsed pool stash; reload restores it (LN-3)', () => {
    mount();
    act(() => layout!.toggleRightPanel()); // open blank
    act(() => layout!.toggleRightPanel()); // collapse → stash
    const saved = JSON.parse(localStorage.getItem(PANEL_KEY)!) as Record<string, unknown>;
    expect(saved.browserCollapsed).toBe(true);
    expect(saved.browserTabs).toHaveLength(1);
    expect(saved.mode).toBe('browser');

    layout = null;
    render(
      <LayoutProvider>
        <Probe />
      </LayoutProvider>,
    );
    act(() => layout!.toggleRightPanel()); // 还原 stash
    expect(layout!.rightPanelOpen).toBe(true);
    expect(layout!.rightPanelTabs).toHaveLength(1);
  });
});

describe('LayoutContext · 启动默认不显示右侧栏（Owner 2026-12-19）', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('上次退出时右侧栏开着 → 重新挂载后不显示、L1 不被压折；tab 留在 stash，Cmd+L 一次恢复', () => {
    installLocalStorage({
      [PANEL_KEY]: JSON.stringify({
        mode: 'browser',
        browserTabs: [{ id: 't1', title: 'a.md', payload: { kind: 'file', path: '/tmp/a.md', title: 'a.md' } }],
        browserActiveId: 't1',
        terminalTabs: [],
        terminalActiveId: null,
        browserCollapsed: false,
        terminalCollapsed: false,
      }),
    });
    mount();
    expect(layout!.rightPanelOpen).toBe(false);
    expect(layout!.rightPanelTabs).toHaveLength(0);
    expect(layout!.leftCollapsed).toBe(false); // 落地就是 L1 + 聊天区
    act(() => layout!.toggleRightPanel());
    expect(layout!.rightPanelOpen).toBe(true);
    expect(layout!.rightPanelTabs).toHaveLength(1);
    expect(layout!.rightPanelTabs[0]!.payload.kind).toBe('file');
  });

  it('上次退出时终端池开着 → 同样不显示；Cmd+J 恢复原终端 tab', () => {
    installLocalStorage({
      [PANEL_KEY]: JSON.stringify({
        mode: 'terminal',
        browserTabs: [],
        browserActiveId: null,
        terminalTabs: [{ id: 'tt1', title: 'shell', cwd: '/tmp' }],
        terminalActiveId: 'tt1',
        browserCollapsed: false,
        terminalCollapsed: false,
      }),
    });
    mount();
    expect(layout!.rightPanelOpen).toBe(false);
    expect(layout!.leftCollapsed).toBe(false);
    act(() => layout!.toggleTerminalPanel());
    expect(layout!.rightPanelOpen).toBe(true);
    expect(layout!.rightPanelTabs).toHaveLength(1);
    expect(layout!.rightPanelTabs[0]!.payload.kind).toBe('terminal');
  });
});