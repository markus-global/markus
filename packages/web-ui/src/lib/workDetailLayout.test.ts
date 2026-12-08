/**
 * Detail-slot gate —— 右侧详情槽的单一判据。
 *
 * History（2026-11-28 Owner 报「右侧空白列」）：旧 gate 是 `mode !== 'closed'`，
 * 于是打开**左侧**的项目面板时右侧容器也被挂载、里面却没有任何内容。
 * 这里钉住的规则是「槽位只有真有东西可渲染时才打开」。
 *
 * W54（Owner 2026-12-08）：项目详情从主体**左侧**独立槽位搬到**右侧**，
 * 与需求/任务详情同一个落点 —— 所以现在只剩一个槽位，
 * 断言也从「左右两个 slot 互斥」变成「一个 slot 覆盖三种 mode」。
 */
import { describe, it, expect } from 'vitest';
import { resolveDetailSlots, type RightDetailMode } from './workDetailLayout.ts';

const desktop = (mode: RightDetailMode, hasSelectedItem = false, hasProject = true) =>
  resolveDetailSlots({ isMobile: false, mode, hasSelectedItem, hasProject, mobileShowDetail: false });

const mobile = (mode: RightDetailMode, mobileShowDetail: boolean, hasProject = true) =>
  resolveDetailSlots({ isMobile: true, mode, hasSelectedItem: false, hasProject, mobileShowDetail });

describe('desktop —— 项目 / 需求任务 / 空态共用同一个右侧详情槽', () => {
  it('打开项目详情时右侧槽打开（不再占用左侧，也不再是空白列）', () => {
    expect(desktop('project')).toEqual({ showDetailSlot: true });
  });

  it('选中需求或任务时右侧槽打开', () => {
    expect(desktop('item', true)).toEqual({ showDetailSlot: true });
  });

  it('mode "item" 但没有选中项时什么都不渲染（不留空容器）', () => {
    expect(desktop('item', false)).toEqual({ showDetailSlot: false });
  });

  it('显式空态仍然占槽位', () => {
    expect(desktop('empty')).toEqual({ showDetailSlot: true });
  });

  it('closed 不打开任何槽位', () => {
    expect(desktop('closed')).toEqual({ showDetailSlot: false });
  });

  it('project 模式但没有解析出项目时什么都不渲染', () => {
    expect(desktop('project', false, false)).toEqual({ showDetailSlot: false });
  });
});

describe('mobile —— 单一详情槽', () => {
  it('项目详情在显示时使用这个槽位', () => {
    expect(mobile('project', true)).toEqual({ showDetailSlot: true });
  });

  it('详情区关闭时不渲染', () => {
    expect(mobile('project', false)).toEqual({ showDetailSlot: false });
  });
});
