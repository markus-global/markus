import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  INITIAL_AUTO_HIDE_STATE,
  NAV_HIDE_AFTER_PX,
  nextAutoHideState,
  type AutoHideState,
} from './bottomNavAutoHide.ts';

const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(here, p), 'utf8');

function feed(dys: number[], startY = 300, keyboardOpen = false): AutoHideState {
  let state = INITIAL_AUTO_HIDE_STATE;
  let y = startY;
  for (const dy of dys) {
    y += dy;
    state = nextAutoHideState(state, dy, y, keyboardOpen);
  }
  return state;
}

describe('nextAutoHideState —— 同向累计位移判定（W14/LN-11）', () => {
  it('单帧大 dy 不足以隐藏：必须累计到阈值（旧 6px 单帧判定在这里会红）', () => {
    // iOS 惯性滚动典型帧：一帧就 >6px，旧实现每一帧都会翻一次可见性。
    const afterOneFrame = feed([10]);
    expect(afterOneFrame.hidden).toBe(false);
    expect(NAV_HIDE_AFTER_PX).toBeGreaterThan(6);
  });

  it('同向累计超过 32px 才隐藏', () => {
    expect(feed([10, 10, 10]).hidden).toBe(false); // 30px
    expect(feed([10, 10, 10, 5]).hidden).toBe(true); // 35px
  });

  it('方向翻转清零累计：抖动/回弹不触发隐藏', () => {
    expect(feed([10, -10, 10, -10, 10, -10]).hidden).toBe(false);
  });

  it('上滑累计触发显示，且底部不再受顶部豁免影响', () => {
    let state = feed([80]); // 已隐藏
    expect(state.hidden).toBe(true);
    state = nextAutoHideState(state, -10, 400, false);
    state = nextAutoHideState(state, -10, 390, false);
    state = nextAutoHideState(state, -10, 380, false);
    state = nextAutoHideState(state, -10, 370, false);
    expect(state.hidden).toBe(false);
  });

  it('回到顶部强制显示', () => {
    const state = nextAutoHideState({ hidden: true, accum: 0, dir: 1 }, 20, 30, false);
    expect(state.hidden).toBe(false);
  });

  it('键盘打开时暂停 auto-hide（行为保留，不是删控件）', () => {
    expect(feed([200], 400, true).hidden).toBe(false);
    const fromHidden = nextAutoHideState({ hidden: true, accum: 0, dir: 1 }, 200, 400, true);
    expect(fromHidden.hidden).toBe(false);
  });
});

describe('源码守卫：判定与样式声明只有一个来源', () => {
  it('BottomNav 不再持有 6px 阈值，消费 bottomNavAutoHide', () => {
    const nav = read('../components/BottomNav.tsx');
    expect(nav.includes('HIDE_AFTER_PX')).toBe(false);
    expect(nav.includes('nextAutoHideState')).toBe(true);
    expect(nav.includes('isVirtualKeyboardOpen')).toBe(true);
  });

  it('内滚聊天容器声明 overscroll-y-contain（MB-7）', () => {
    const team = read('../pages/Team.tsx');
    expect(team.includes('overscroll-y-contain')).toBe(true);
  });

  it('文档滚模式 body 声明 overscroll-behavior-y: contain（MB-7）', () => {
    const css = read('../index.css');
    const docBlock = css.slice(css.indexOf('html.mobile-doc-scroll body'), css.indexOf('html.mobile-doc-scroll main'));
    expect(docBlock.includes('overscroll-behavior-y: contain')).toBe(true);
  });

  it('navRing 排除 iOS 边缘手势带（MB-7）', () => {
    const ring = read('./navRing.ts');
    expect(ring.includes('isEdgeGesture(t.clientX')).toBe(true);
    expect(ring.match(/isEdgeGesture\(/g)?.length ?? 0).toBe(2); // 定义 + 调用
  });
});
