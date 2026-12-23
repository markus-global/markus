/**
 * Detail-slot gate —— 详情弹窗挂载的单一判据。
 *
 * History（2026-11-28 Owner 报「右侧空白列」）：旧 gate 是 `mode !== 'closed'`，
 * 于是打开项目面板时详情容器也被挂载、里面却没有任何内容。
 * 这里钉住的规则是「弹窗只有真有东西可渲染时才打开」。
 *
 * Owner 2026-12-22：右侧详情槽整体退役 —— 项目详情、任务 / 需求 / 空态详情都成为
 * 弹窗。'project' 模式随之消失；'item' / 'empty' 只决定弹窗是否挂载。
 * 移动端仍由 mobileShowDetail 门控（返回键 / popstate 关弹窗）。
 */
import { describe, it, expect } from 'vitest';
import { resolveDetailSlots, type RightDetailMode } from './workDetailLayout.ts';

const desktop = (mode: RightDetailMode, hasSelectedItem = false) =>
  resolveDetailSlots({ isMobile: false, mode, hasSelectedItem, mobileShowDetail: false });

const mobile = (mode: RightDetailMode, mobileShowDetail: boolean) =>
  resolveDetailSlots({ isMobile: true, mode, hasSelectedItem: false, mobileShowDetail });

describe('desktop —— item / empty 弹窗共用同一个挂载判据', () => {
  it('选中需求或任务时弹窗挂载', () => {
    expect(desktop('item', true)).toEqual({ showDetailSlot: true });
  });

  it('mode "item" 但没有选中项时什么都不渲染（不留空弹窗）', () => {
    expect(desktop('item', false)).toEqual({ showDetailSlot: false });
  });

  it('显式空态挂载空态弹窗', () => {
    expect(desktop('empty')).toEqual({ showDetailSlot: true });
  });

  it('closed 不挂载任何弹窗', () => {
    expect(desktop('closed')).toEqual({ showDetailSlot: false });
  });
});

describe('mobile —— mobileShowDetail 是唯一门控', () => {
  it('mobileShowDetail 为 true 时挂载', () => {
    expect(mobile('item', true)).toEqual({ showDetailSlot: true });
  });

  it('详情区关闭时不渲染', () => {
    expect(mobile('item', false)).toEqual({ showDetailSlot: false });
  });
});