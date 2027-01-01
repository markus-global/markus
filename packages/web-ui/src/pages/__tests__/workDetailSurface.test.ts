/**
 * 移动端任务 / 需求详情 = 页内整页，不是弹窗（Owner 2027-01-01）。
 *
 * 为什么：手机上弹窗也铺满全屏（和页面同一个效果），但 portal 浮层会让手势 /
 * 滚动与背后的待办列表打架（内容没滚、外面的列表反而被滚了），退出后列表滚动
 * 位置还丢。这里钉住三件结构性事实（行为判据在 lib/workDetailLayout.test.ts，
 * 真实渲染在真机 / 移动端视口验证）：
 *   1. 详情弹窗（DetailModalShell）只在桌面 modal 分支挂载；
 *   2. 移动端渲染页内整页容器（data-work-detail-page），不进 portal；
 *   3. 列表只隐藏不卸载，且滚动位置被记录、退出详情时恢复。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(resolve(here, '../Work.tsx'), 'utf8');

describe('移动端详情是页内整页（不是弹窗）', () => {
  it('DetailModalShell 只在 surface === modal 分支挂载', () => {
    expect(src).toContain("{surface === 'modal' && (\n        <DetailModalShell");
    expect(src).not.toContain('{showDetailSlot && selectedTask ? (');
  });

  it('移动端页内整页容器存在，且不是 portal 弹窗', () => {
    const i = src.indexOf("{surface === 'page' && (");
    expect(i).toBeGreaterThan(-1);
    const modalAt = src.indexOf("{surface === 'modal'", i);
    expect(modalAt).toBeGreaterThan(i);
    const block = src.slice(i, modalAt);
    expect(block).toContain('data-work-detail-page');
    expect(block).toContain('{detailBody}');
    expect(block).not.toContain('createPortal(');
    expect(block).not.toContain('DetailModalShell');
  });

  it('列表在详情打开时只隐藏不卸载（保住列表状态与 DOM）', () => {
    expect(src).toContain("style={surface === 'page' ? { display: 'none' } : undefined}");
  });

  it('列表滚动位置被记录，退出详情时恢复', () => {
    expect(src).toContain('listScrollYRef');
    expect(src).toContain('window.scrollTo(0, mobileShowDetail ? 0 : listScrollYRef.current)');
  });
});
