import { useEffect } from 'react';

/**
 * 弹窗打开时锁住**所有**可能的滚动源（从 HistoryModal 原样抽出，供统一弹窗壳复用）。
 *
 * Owner 2026-11-02 第二次反馈：在内容少的 tab（如「未读」）一滚，背后 Overview 就动。
 *
 * 为什么只锁 [data-app-scroll] 不够：
 *  · 列表内容少时（scrollHeight === clientHeight）它**不再是滚动容器**，
 *    `overscroll-contain` 对一个不可滚动的元素不生效 → 滚轮直接奔父级；
 *  · 根文档也可能是滚动源（移动端骨架就是让 PageSlot 走根文档滚动），
 *    只锁页面里的那个 div 漏掉了它。
 *
 * 所以：把 html / body / 应用滚动容器全部上锁，一个不留。
 */
export function useBackgroundScrollLock(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const targets = [
      document.documentElement,
      document.body,
      document.querySelector<HTMLElement>('[data-app-scroll]'),
    ].filter((el): el is HTMLElement => !!el);
    const prev = targets.map(el => el.style.overflow);
    const prevPadding = targets.map(el => el.style.paddingRight);
    // 去掉滚动条会宽出一截，补上内边距避免整页横向跳动
    const barWidth = window.innerWidth - document.documentElement.clientWidth;
    targets.forEach((el, i) => {
      el.style.overflow = 'hidden';
      if (i === 0 && barWidth > 0) el.style.paddingRight = `${barWidth}px`;
      void prevPadding[i];
    });
    return () => {
      targets.forEach((el, i) => {
        el.style.overflow = prev[i] ?? '';
        el.style.paddingRight = prevPadding[i] ?? '';
      });
    };
  }, [active]);
}
