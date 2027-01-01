/**
 * 浮窗夹在聊天区里（Owner 2026-12-28：浮窗伸进右栏会被 Electron 原生
 * WebContentsView 盖住；把原生视图隐藏又来一次「右栏黑屏」）。
 * 这里钉住几何判据：浮窗右缘永远不越过右栏左缘。
 */
import { describe, it, expect } from 'vitest';
import {
  POPOVER_MARGIN,
  horizontalBoundsFor,
  placeFloatingDialog,
  placeAnchoredPopup,
} from './floatingPaneBounds.ts';

describe('floatingPaneBounds — 浮窗不出聊天区', () => {
  it('右栏开着：右界 = 右栏左缘 - 间距', () => {
    expect(horizontalBoundsFor(700, 1200)).toEqual({ minLeft: 8, maxRight: 692 });
  });

  it('右栏没开 / 量不到无效值：右界 = 视口右缘 - 间距', () => {
    expect(horizontalBoundsFor(null, 1200)).toEqual({ minLeft: 8, maxRight: 1192 });
    expect(horizontalBoundsFor(0, 1200)).toEqual({ minLeft: 8, maxRight: 1192 });
    expect(horizontalBoundsFor(Number.NaN, 1200)).toEqual({ minLeft: 8, maxRight: 1192 });
    expect(horizontalBoundsFor(5000, 1200)).toEqual({ minLeft: 8, maxRight: 1192 });
  });

  it('锚点靠右时浮窗向左挪，不越过右栏左缘', () => {
    const bounds = horizontalBoundsFor(700, 1200);
    const { left, width } = placeFloatingDialog(760, 380, bounds);
    expect(width).toBe(380);
    expect(left + width).toBeLessThanOrEqual(700 - POPOVER_MARGIN);
    expect(left).toBe(692 - 380);
  });

  it('锚点在聊天区中部时以锚点为中心', () => {
    const bounds = horizontalBoundsFor(900, 1200);
    const { left, width } = placeFloatingDialog(400, 300, bounds);
    expect(width).toBe(300);
    expect(left).toBe(250);
  });

  it('聊天区比浮窗还窄时收窄浮窗宽度并贴左缘，不溢出', () => {
    const bounds = horizontalBoundsFor(250, 1200); // 可用宽度 234
    const { left, width } = placeFloatingDialog(400, 380, bounds);
    expect(width).toBe(234);
    expect(left).toBe(8);
    expect(left + width).toBe(242);
  });

  it('锚点在左边界外时贴左缘', () => {
    const bounds = horizontalBoundsFor(null, 1200);
    const { left } = placeFloatingDialog(-50, 300, bounds);
    expect(left).toBe(8);
  });
});

describe('placeAnchoredPopup — 右缘锚定菜单两侧都不溢出（移动端模型选择器）', () => {
  it('390 屏 + 按钮右缘 303：夹到左边距 8，不再落到 3px', () => {
    const bounds = horizontalBoundsFor(null, 390);
    const { left, width } = placeAnchoredPopup(303, 300, bounds);
    expect(width).toBe(300);
    expect(left).toBe(8);
    expect(left + width).toBeLessThanOrEqual(390 - POPOVER_MARGIN);
  });

  it('360 屏（事故尺寸）：左侧不溢出', () => {
    const bounds = horizontalBoundsFor(null, 360);
    const { left, width } = placeAnchoredPopup(273, 300, bounds);
    expect(left).toBe(POPOVER_MARGIN);
    expect(left + width).toBeLessThanOrEqual(360 - POPOVER_MARGIN);
  });

  it('放得下时右对齐按钮右缘', () => {
    const bounds = horizontalBoundsFor(700, 1200);
    const { left, width } = placeAnchoredPopup(640, 300, bounds);
    expect(width).toBe(300);
    expect(left).toBe(340);
  });

  it('按钮右缘越过右界时往左夹进 bounds（不伸进右栏）', () => {
    const bounds = horizontalBoundsFor(700, 1200);
    const { left, width } = placeAnchoredPopup(900, 300, bounds);
    expect(width).toBe(300);
    expect(left + width).toBeLessThanOrEqual(700 - POPOVER_MARGIN);
  });

  it('可用宽度小于首选宽度时收窄并贴左缘', () => {
    const bounds = horizontalBoundsFor(null, 280); // 可用 264
    const { left, width } = placeAnchoredPopup(250, 300, bounds);
    expect(width).toBe(264);
    expect(left).toBe(POPOVER_MARGIN);
    expect(left + width).toBe(280 - POPOVER_MARGIN);
  });
});
