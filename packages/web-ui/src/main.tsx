import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './i18n/index.ts';
import { App } from './App.tsx';
import { LayoutProvider } from './contexts/LayoutContext.tsx';
import './index.css';
// 自托管 UI 字体（与 index.css 的 --font-sans 配套，缘由见那里的注释）：
//   Inter Variable — 西文。原先走 fonts.googleapis.com 的 CDN，国内 / 离线拉不到；
//                    用 opsz.css 保留 opsz 轴（原设计就是 Inter:opsz,wght）。
//                    CSS 只有 ~5KB；带 unicode-range，浏览器只下当前字符命中的切片（latin ~75KB）。
import '@fontsource-variable/inter/opsz.css';
import { installAnimationBudget } from './animationBudget.ts';

// 中文（Noto Sans SC Variable）只在非 macOS 上加载：macOS 有 PingFang SC 用不上它。
// 它是 103 条 unicode-range 的 @font-face（gzip 后 ~60KB），静态 import 会把 macOS 的
// 首屏 CSS 也撑大；动态 import 让 Vite 把它拆成独立 CSS chunk，macOS 一次都不下。
// 非 macOS（Windows 无 PingFang，系统回退的微软雅黑只有 400/700 两档字重）在这里拉。
if (!navigator.platform.toUpperCase().includes('MAC')) {
  void import('@fontsource-variable/noto-sans-sc/wght.css');
}

// Pause all CSS animations while the window is hidden/unfocused — see
// animationBudget.ts for the measurements behind this.
installAnimationBudget();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <LayoutProvider>
      <App />
    </LayoutProvider>
  </StrictMode>,
);
