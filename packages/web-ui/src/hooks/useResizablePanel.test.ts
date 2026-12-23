/**
 * Direction behaviour of the shared resize implementation.
 *
 * `useResizablePanel` is where the sidebar and (after the resize-direction fix) the Work page's
 * detail panels get their width math from. The bug it was fixed for: a panel anchored on the left
 * inherited the right-anchored formula, so dragging the split moved the opposite way.
 *
 * These assertions are behavioural: they drive real pointer events through the hook and read the
 * resulting width, so swapping the sign back to the buggy form turns them red.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useResizablePanel } from './useResizablePanel.ts';

/** The only surface these tests need; typed to match the hook so the fake event is honest. */
type ResizeHandle = { onResizeStart: (e: ReactPointerEvent) => void };

/** happy-dom PointerEvent support varies; the hook only reads clientX/button, so a
 *  plain Event carrying clientX is enough to drive it (LN-9: pointer, not mouse). */
function pointerEvent(type: string, clientX: number): Event {
  const ev = new Event(type);
  Object.defineProperty(ev, 'clientX', { value: clientX });
  return ev;
}

function drag(getHandle: () => ResizeHandle, fromX: number, toX: number) {
  act(() => {
    getHandle().onResizeStart({
      preventDefault() { /* noop */ }, clientX: fromX, button: 0,
    } as unknown as ReactPointerEvent);
    document.dispatchEvent(pointerEvent('pointermove', toX));
    document.dispatchEvent(pointerEvent('pointerup', toX));
  });
}

describe('useResizablePanel — drag direction follows the anchored side', () => {
  it('a LEFT-anchored panel grows when the pointer moves right', () => {
    const { result } = renderHook(() => useResizablePanel({
      side: 'left', defaultWidth: 400, minWidth: 320, maxWidth: 900, storageKey: 'test_left_grow',
    }));
    const get = (): ResizeHandle => result.current;
    drag(get, 500, 560);
    expect(result.current.width).toBe(460);
  });

  it('a LEFT-anchored panel shrinks when the pointer moves left', () => {
    const { result } = renderHook(() => useResizablePanel({
      side: 'left', defaultWidth: 400, minWidth: 320, maxWidth: 900, storageKey: 'test_left_shrink',
    }));
    const get = (): ResizeHandle => result.current;
    drag(get, 500, 440);
    expect(result.current.width).toBe(340);
  });

  it('a RIGHT-anchored panel keeps the opposite sense (unchanged behaviour)', () => {
    const { result } = renderHook(() => useResizablePanel({
      side: 'right', defaultWidth: 400, minWidth: 320, maxWidth: 900, storageKey: 'test_right',
    }));
    const get = (): ResizeHandle => result.current;
    drag(get, 500, 440);
    expect(result.current.width).toBe(460);
  });
});

describe('useResizablePanel — defaultCollapsed 初始折叠态', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  /**
   * 初始折叠态（Owner 2026-12-23）：L0 应用侧栏传 `defaultCollapsed: true`——
   * 收起是默认态，logo 是唯一展开入口；有持久化键时尊重用户上次的选择。
   */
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

  it('无持久化键时按 defaultCollapsed 初始化', () => {
    installLocalStorage();
    const { result } = renderHook(() => useResizablePanel({
      side: 'left', defaultWidth: 160, minWidth: 140, maxWidth: 400,
      collapsedWidth: 64, defaultCollapsed: true, storageKey: 'test_dc_none',
    }));
    expect(result.current.collapsed).toBe(true);
    expect(result.current.width).toBe(64);
  });

  it('有持久化键时尊重用户选择（覆盖 defaultCollapsed）', () => {
    installLocalStorage({ test_dc_saved_c: '0' });
    const { result } = renderHook(() => useResizablePanel({
      side: 'left', defaultWidth: 160, minWidth: 140, maxWidth: 400,
      collapsedWidth: 64, defaultCollapsed: true, storageKey: 'test_dc_saved',
    }));
    expect(result.current.collapsed).toBe(false);
  });

  it('未传 defaultCollapsed 时保持展开（其余面板行为不变）', () => {
    installLocalStorage();
    const { result } = renderHook(() => useResizablePanel({
      side: 'left', defaultWidth: 160, minWidth: 140, maxWidth: 400, storageKey: 'test_dc_undef',
    }));
    expect(result.current.collapsed).toBe(false);
  });
});
