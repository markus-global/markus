# Windows 字体渲染修复（2026-12-30）

Owner 反馈：Windows 桌面端「特别丑，尤其是字体」（附截图：浅色主题、150% 缩放）。

## 根因（四条，都能在代码里对上）

1. `--font-sans` 只写了 macOS 的字体（`SF Pro Display / SF Pro Text / Inter /
   ui-sans-serif / system-ui / -apple-system`），**没有 Windows 西文族，也没有任何中文族**。
   macOS 命中 PingFang SC；Windows 掉到 Segoe UI + Chromium 隐式中文回退（微软雅黑）。
2. Inter 走 `fonts.googleapis.com` 的 CDN —— 国内网络 / 离线桌面端拉不到，Windows 上
   连西文都不是设计用的 Inter。
3. 字重台阶对不上：全站 `font-medium`(500) / `font-semibold`(600)；PingFang SC 有
   400/500/600/700，微软雅黑只有 400/700 → 500 掉回 400（强调消失）、600 落到 700（粗黑块）。
4. 中文大量 8/9/10px 小字（侧栏收起态标签 9px），叠加 `-webkit-font-smoothing: antialiased`
   在 Windows 无效（仍 ClearType 子像素：橙/蓝彩边 + 非整数缩放发虚）。

## 改了什么

| # | 改动 | 位置 |
|---|---|---|
| ① | 字体栈按平台写全：西文在前（Inter Variable → Segoe UI）、中文在后（PingFang SC → Noto Sans SC Variable → 微软雅黑兜底） | `packages/web-ui/src/index.css` `--font-sans` |
| ② | 自托管 Inter Variable（`@fontsource-variable/inter/opsz.css`，保留 opsz 轴）与 Noto Sans SC Variable（`wght.css`，100–900 可变字重）；删除 index.html 的 Google Fonts 外链 | `packages/web-ui/src/main.tsx`、`index.html`、`package.json` |
| ③ | 中文 Noto 的 103 条 @font-face（gzip ~57KB）**只在非 macOS 动态 import**：macOS 有 PingFang SC 用不上，不该付首屏 CSS 的代价 | `main.tsx` |
| ④ | 桌面端 win32 加 `app.commandLine.appendSwitch('disable-lcd-text')` → 灰度抗锯齿（与 macOS 一致）；app ready 之前调用 | `packages/desktop/src/font-rendering.ts` + `main.ts` |
| ⑤ | 字号地板：`text-[8px] / [9px] / [10px]` 三档统一抬到 11px（未分层规则盖过 `@layer utilities`，一处生效，不改 ~790 个调用点） | `index.css` 末尾 |

## 守卫测试

- `packages/web-ui/test/fontStack.test.ts`：字体栈含 Windows / CJK / 自托管族且顺序正确；
  自托管族名与 `@font-face` 声明一致；main.tsx 引入；index.html 无 Google 外链；字号地板存在。
- `packages/desktop/src/font-rendering.test.ts`：仅 win32 打开开关；switch 名正确；
  main.ts 在 `app.whenReady()` 之前接线。

## 验证读数（2026-12-30，macOS 机器；Windows 未实测）

- `npm run typecheck` ✓（`tsc -b && tsc --noEmit -p packages/web-ui`）
- `npm run test:web-ui`：2713 passed / 3 skipped ✓；`npm run guard` ✓；
  `npm run security:guard` ✓；`packages/desktop` node 测试 149 passed ✓
- 构建产物：主 CSS 233.97→238.63KB（gzip 32.2→33.9KB，+1.7KB）；
  Noto CSS 独立 chunk 148.31KB（gzip 57.47KB，macOS 不下载）；woff2 共 126 个 / 9.9MB。
- 真实页面（vite dev 8901 + 本地 8056 后端，1400×900@2x）：
  - 侧栏收起态标签 computed font-size = 11px（原 9px）。
  - macOS 上 `document.fonts` 中无 Noto 记录（动态 import 未触发，0 请求）。
  - 强制把 `--font-sans` 换成 Windows 解析链后，Noto 16 个切片 loaded，截图与
    PingFang 版逐像素对比仅字体差异、无截断/溢出。
- 未验证：真机 Windows 的 ClearType 关闭效果与 125%/150% 缩放观感 —— 需要 Owner 在
  Windows 上跑一次确认。
