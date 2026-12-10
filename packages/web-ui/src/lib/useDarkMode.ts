import { useSyncExternalStore } from 'react';

/**
 * W15(RI-3)：明暗主题的唯读订阅点。
 *
 * 主题真值是 `<html class>`（light/dark/cyberpunk/mono…），不是任何一个组件的
 * local state。过去 MermaidBlock 已用 useSyncExternalStore 正确订阅这一事实，
 * 而 ContentRenderer 的 HtmlPreview 却在 `useMemo([content])` 里直接嗅探
 * documentElement.classList 并缓存了一份快照 —— 切主题后 iframe 保持旧配色，
 * 直到 content 变化才刷新（同一事实两种治理，RI-3）。
 *
 * 现在导出这一个 hook：任何需要「当前是否暗色」的渲染点都订阅它，
 * 主题一变（class 变更或系统 prefers-color-scheme 变更）就重渲，
 * 不再有第二份快照缓存。
 */

/** 读当前主题：light 显式浅色；dark/cyberpunk/mono 深色；未标记时跟随系统。 */
export function isDarkMode(): boolean {
  const html = document.documentElement;
  if (html.classList.contains('light')) return false;
  if (
    html.classList.contains('dark') ||
    html.classList.contains('cyberpunk') ||
    html.classList.contains('mono')
  ) {
    return true;
  }
  return !window.matchMedia('(prefers-color-scheme: light)').matches;
}

function subscribeToTheme(cb: () => void): () => void {
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  mq.addEventListener('change', cb);
  const observer = new MutationObserver(cb);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  return () => {
    mq.removeEventListener('change', cb);
    observer.disconnect();
  };
}

function getThemeSnapshot(): boolean {
  return isDarkMode();
}

/** 订阅「是否暗色」。主题变化会触发重渲（不再由组件各自缓存快照）。 */
export function useIsDarkMode(): boolean {
  return useSyncExternalStore(subscribeToTheme, getThemeSnapshot);
}
