import { createContext, useContext, useSyncExternalStore } from 'react';
// W10(MB-1)：断点查询统一取自 token 模块，本地不再保留字面量副本。
import { MOBILE_MQL } from '../lib/breakpoints.ts';
// W15(MB-9)：Electron 桌面壳的窄窗仍是桌面语义（窗口可被拖到 <768px 宽），
// 但断点判定会把它当手机——命中移动分支（全屏抽屉、底部导航、无 rail）。
// 决策收口在 useIsMobile 一处，21 个消费点无需各自嗅探 isElectron()。
import { isElectron } from './useElectron.ts';

let mql: MediaQueryList | null = null;

function getMql(): MediaQueryList {
  if (!mql) mql = window.matchMedia(MOBILE_MQL);
  return mql;
}

function subscribe(cb: () => void): () => void {
  const q = getMql();
  q.addEventListener('change', cb);
  return () => q.removeEventListener('change', cb);
}

function getSnapshot(): boolean {
  return getMql().matches;
}

function getServerSnapshot(): boolean {
  return false;
}

export const ForceDesktopContext = createContext(false);

export function useIsMobile(): boolean {
  const forceDesktop = useContext(ForceDesktopContext);
  const mediaResult = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  // MB-9 单一判定点：显式 forceDesktop（Showcase 等）与 Electron 桌面壳同义。
  // 消费方永远拿不到「Electron 里的移动分支」；普通浏览器窄视口行为不变。
  return forceDesktop || isElectron() ? false : mediaResult;
}