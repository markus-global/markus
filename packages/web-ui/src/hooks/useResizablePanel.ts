import { useState, useCallback, useEffect, useRef } from 'react';
import { resizedWidth } from '../lib/panelResize.ts';

interface UseResizablePanelOptions {
  side: 'left' | 'right';
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
  collapsedWidth?: number;
  /** 无持久化键时的初始折叠态。L0 应用侧栏传 true：Owner 2026-12-23
   *  「主侧边栏收起可以节省更多屏幕空间」——收起态是默认，logo 是唯一展开入口。 */
  defaultCollapsed?: boolean;
  storageKey: string;
}

/**
 * 同一 storageKey 的面板实例共享宽度（W30）。
 *
 * 之前只有 localStorage：每个实例在 **挂载时** 读一次初始值。团队/任务/产出
 * 三页的 L1 用同一个 key，但页面切走时组件不一定卸载、已挂载的另一个实例也不会
 * 重跑 useState 初始化 —— 结果就是“拖完切页不生效，得刷新”。
 * 这里用模块级订阅：拖拽的那一个实例广播，其他实例直接写自己的 state。
 * 广播只写 state、不再回广播，不会递归。
 */
type WidthListener = (width: number) => void;
const widthListeners = new Map<string, Set<WidthListener>>();

function broadcastWidth(storageKey: string, width: number): void {
  const set = widthListeners.get(storageKey);
  if (!set) return;
  for (const fn of set) fn(width);
}

export function useResizablePanel({
  side,
  defaultWidth,
  minWidth,
  maxWidth,
  collapsedWidth = 0,
  defaultCollapsed = false,
  storageKey,
}: UseResizablePanelOptions) {
  const [width, setWidth] = useState(() => {
    try {
      const saved = localStorage.getItem(`${storageKey}_w`);
      if (saved) return Math.max(minWidth, Math.min(maxWidth, parseInt(saved, 10)));
    } catch { /* ignore */ }
    return defaultWidth;
  });

  const [collapsed, setCollapsed] = useState(() => {
    try {
      const saved = localStorage.getItem(`${storageKey}_c`);
      // 有持久化键就尊重用户上次的选择；没有才落到 defaultCollapsed。
      if (saved !== null) return saved === '1';
    } catch { /* ignore */ }
    return defaultCollapsed;
  });

  const dragging = useRef(false);
  const minRef = useRef(minWidth);
  const maxRef = useRef(maxWidth);
  minRef.current = minWidth;
  maxRef.current = maxWidth;

  // W30：同 key 的其他实例广播宽度时，直接写自己的 state（不二次广播）
  useEffect(() => {
    let set = widthListeners.get(storageKey);
    if (!set) { set = new Set(); widthListeners.set(storageKey, set); }
    const listener: WidthListener = (w) => setWidth(w);
    set.add(listener);
    return () => { set.delete(listener); };
  }, [storageKey]);

  /** 对外暴露的写宽度：本地写 + 广播给同 key 的其他面板 */
  const setWidthShared = useCallback((next: number) => {
    setWidth(next);
    broadcastWidth(storageKey, next);
  }, [storageKey]);

  useEffect(() => {
    try { localStorage.setItem(`${storageKey}_w`, String(width)); } catch { /* ignore */ }
  }, [width, storageKey]);

  useEffect(() => {
    try { localStorage.setItem(`${storageKey}_c`, collapsed ? '1' : '0'); } catch { /* ignore */ }
  }, [collapsed, storageKey]);

  useEffect(() => {
    setWidth(w => Math.max(minWidth, Math.min(maxWidth, w)));
  }, [minWidth, maxWidth]);

  // LN-9: Pointer Events, not mouse-only — touch/pen drags now resize too, and
  // pointercancel is the backstop when the OS interrupts a touch gesture.
  const onResizeStart = useCallback((e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragging.current = true;
    const startX = e.clientX;
    const startW = width;

    const onMove = (ev: PointerEvent) => {
      if (!dragging.current) return;
      // Direction lives in lib/panelResize — the same rule the Work page's detail handler uses.
      const next = resizedWidth({ startWidth: startW, dx: ev.clientX - startX, side, min: minRef.current, max: maxRef.current });
      setWidth(next);
      // W30：拖拽中实时广播，别的页面实例立刻跟着变（不必等松开）
      broadcastWidth(storageKey, next);
    };

    const onEnd = () => {
      dragging.current = false;
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onEnd);
      document.removeEventListener('pointercancel', onEnd);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };

    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onEnd);
    document.addEventListener('pointercancel', onEnd);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }, [width, side]);

  const toggle = useCallback(() => setCollapsed(v => !v), []);

  return {
    width: collapsed ? collapsedWidth : width,
    rawWidth: width,
    collapsed,
    toggle,
    setCollapsed,
    setWidth: setWidthShared,
    onResizeStart,
  };
}
