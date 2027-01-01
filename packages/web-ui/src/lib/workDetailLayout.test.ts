/**
 * Detail-slot gate —— 详情挂载与呈现形态的单一判据。
 *
 * History（2026-11-28 Owner 报「右侧空白列」）：旧 gate 是 `mode !== 'closed'`，
 * 于是打开项目面板时详情容器也被挂载、里面却没有任何内容。
 * 这里钉住的规则是「弹窗只有真有东西可渲染时才打开」。
 *
 * Owner 2026-12-22：右侧详情槽整体退役 —— 项目详情、任务 / 需求 / 空态详情都成为
 * 弹窗。'project' 模式随之消失；'item' / 'empty' 只决定详情是否挂载。
 *
 * Owner 2027-01-01：移动端详情改为**页内整页**（surface='page'）而不是弹窗 ——
 * 手机上弹窗也铺满全屏，但 portal 浮层会与背后列表抢手势、丢列表滚动位置。
 */
import { describe, it, expect } from 'vitest';
import { resolveDetailSlots, type RightDetailMode } from './workDetailLayout.ts';

const desktop = (mode: RightDetailMode, hasSelectedItem = false) =>
  resolveDetailSlots({ isMobile: false, mode, hasSelectedItem, mobileShowDetail: false });

const mobile = (mode: RightDetailMode, mobileShowDetail: boolean) =>
  resolveDetailSlots({ isMobile: true, mode, hasSelectedItem: false, mobileShowDetail });

describe('desktop —— item / empty 弹窗共用同一个挂载判据', () => {
  it('选中需求或任务时弹窗挂载', () => {
    expect(desktop('item', true)).toEqual({ showDetailSlot: true, surface: 'modal' });
  });

  it('mode "item" 但没有选中项时什么都不渲染（不留空弹窗）', () => {
    expect(desktop('item', false)).toEqual({ showDetailSlot: false, surface: 'none' });
  });

  it('显式空态挂载空态弹窗', () => {
    expect(desktop('empty')).toEqual({ showDetailSlot: true, surface: 'modal' });
  });

  it('closed 不挂载任何弹窗', () => {
    expect(desktop('closed')).toEqual({ showDetailSlot: false, surface: 'none' });
  });
});

describe('mobile —— mobileShowDetail 是唯一门控，形态是页内整页（不是弹窗）', () => {
  it('mobileShowDetail 为 true 时挂载，且是 page 形态', () => {
    expect(mobile('item', true)).toEqual({ showDetailSlot: true, surface: 'page' });
  });

  it('详情区关闭时不渲染', () => {
    expect(mobile('item', false)).toEqual({ showDetailSlot: false, surface: 'none' });
  });

  it('移动端永远不返回 modal 形态（避免回退成 portal 弹窗）', () => {
    for (const mode of ['closed', 'item', 'empty'] as const) {
      expect(mobile(mode, true).surface).not.toBe('modal');
      expect(mobile(mode, false).surface).not.toBe('modal');
    }
  });
});
