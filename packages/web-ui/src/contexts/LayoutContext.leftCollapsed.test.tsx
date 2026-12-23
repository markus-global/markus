/**
 * L1/L2 rails 与 L0 应用侧栏是**两个不同的状态**（Owner 2026-11-27），
 * 但有一条联动（Owner 2026-12-23）：L1 **收起** ⇒ L0 图标栏跟着收起。
 *
 * 曾经的实现把它们当一个：`LayoutContext.leftCollapsed` 既驱动各页面自己的 L1/L2
 * 列表（Team 面板、Work 项目栏），又被 App 镜像进 L0 图标栏 —— 于是「用快捷键展开
 * 页面的 L1」会连带把整个应用侧栏展开。Owner 要求 L0 只认 Markus 图标那一次点击
 * （展开方向）；收起方向则相反——L1 收起的任意通道（Cmd+B、页面收起按钮、右栏
 * 空间压力）都把 L0 一起压下去，省屏幕空间。
 *
 * 这里钉住这条契约的四个可判定面：
 *   ① 页面 L1 默认**展开**，且**不读** L0 的持久化键（重启后 L1 不会继承「收起」）；
 *   ② 页面 L1 的读写**不碰** L0 的持久化键（context 内没有第二写者）；
 *   ③ L1 每次 false→true 跳变调用一次注册的钩子（App 提供 L0 写者），展开不调用；
 *   ④ 钩子边沿触发：已收起时重复写不再触发，新的收起周期再触发。
 */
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

/** L0 应用侧栏（图标栏）的持久化键，由 App.tsx 的 useResizablePanel 拥有。 */
const L0_RAIL_KEY = 'markus_sidebar_c';

describe('LayoutContext · 页面 L1/L2 rails 与 L0 图标栏解耦', () => {
  let layout: LayoutContextValue | null = null;

  function Probe() {
    layout = useLayout();
    return null;
  }

  function mount() {
    layout = null;
    render(
      <LayoutProvider>
        <Probe />
      </LayoutProvider>,
    );
  }

  beforeEach(() => { layout = null; });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('starts the page rails EXPANDED even when the L0 rail was left collapsed', () => {
    installLocalStorage({ [L0_RAIL_KEY]: '1' });
    mount();
    expect(layout!.leftCollapsed).toBe(false);
  });

  it('keeps L0 collapsed while the page rails are collapsed independently', () => {
    const store = installLocalStorage({ [L0_RAIL_KEY]: '1' });
    mount();
    act(() => layout!.setLeftCollapsed(true));
    expect(layout!.leftCollapsed).toBe(true);
    // 收起页面 L1 不是 L0 的事实来源：图标栏保持用户自己那次点击的结果。
    expect(store.get(L0_RAIL_KEY)).toBe('1');
  });

  it('never writes the L0 rail key — there is exactly one writer for it (the logo button)', () => {
    const store = installLocalStorage({ [L0_RAIL_KEY]: '0' });
    mount();
    act(() => layout!.toggleLeftCollapsed()); // 页面 L1：收起
    act(() => layout!.toggleLeftCollapsed()); // 页面 L1：展开
    expect(layout!.leftCollapsed).toBe(false);
    expect(store.get(L0_RAIL_KEY)).toBe('0');
  });
});

/**
 * Owner 2026-12-23：「无论通过何种方式收起侧边栏时，应该也收起主侧边栏；
 * 但是打开其他侧边栏时，不需要打开主侧边栏。」
 * 联动 = leftCollapsed 的 false→true 边沿调用 App 注册的钩子；展开方向不调用。
 */
describe('LayoutContext · L1 收起联动 L0 图标栏', () => {
  const FILE_A = { kind: 'file' as const, path: '/tmp/a.md', title: 'a.md' };
  let layout: LayoutContextValue | null = null;
  let hookCalls = 0;

  function Probe() {
    layout = useLayout();
    return null;
  }
  function mount(withHook: boolean) {
    layout = null;
    hookCalls = 0;
    render(
      <LayoutProvider>
        <Probe />
      </LayoutProvider>,
    );
    if (withHook) act(() => layout!.setRailsCollapseHook(() => { hookCalls += 1; }));
  }

  afterEach(() => { vi.unstubAllGlobals(); });

  it('setLeftCollapsed(true) 调用钩子一次；再展开不调用', () => {
    installLocalStorage();
    mount(true);
    act(() => layout!.setLeftCollapsed(true));
    expect(hookCalls).toBe(1);
    act(() => layout!.setLeftCollapsed(false));
    expect(hookCalls).toBe(1);
  });

  it('toggleLeftCollapsed 的每个收起边沿各触发一次', () => {
    installLocalStorage();
    mount(true);
    act(() => layout!.toggleLeftCollapsed()); // 收起
    expect(hookCalls).toBe(1);
    act(() => layout!.toggleLeftCollapsed()); // 展开
    expect(hookCalls).toBe(1);
    act(() => layout!.toggleLeftCollapsed()); // 再收起
    expect(hookCalls).toBe(2);
  });

  it('右栏空间压力压折 rails 时同样联动（任意通道）', () => {
    installLocalStorage();
    mount(true);
    act(() => layout!.openRightPanel(FILE_A));
    expect(layout!.leftCollapsed).toBe(true);
    expect(hookCalls).toBe(1);
  });

  it('已收起时重复写不再触发；新的收起周期再触发（边沿而非电平）', () => {
    installLocalStorage();
    mount(true);
    act(() => layout!.setLeftCollapsed(true));
    act(() => layout!.setLeftCollapsed(true));
    expect(hookCalls).toBe(1);
    act(() => layout!.setLeftCollapsed(false));
    act(() => layout!.setLeftCollapsed(true));
    expect(hookCalls).toBe(2);
  });

  it('未注册钩子（如右栏先于 App 挂载打开）不崩、状态照常', () => {
    installLocalStorage();
    mount(false);
    act(() => layout!.setLeftCollapsed(true));
    expect(layout!.leftCollapsed).toBe(true);
  });
});
