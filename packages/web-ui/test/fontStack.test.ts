/**
 * 守卫：UI 字体栈 / 自托管字体 / 字号地板 —— Windows 观感（2026-12-30）。
 *
 * 起因（Owner 报：Windows 上「特别丑，尤其是字体」）：
 *  - `--font-sans` 只写了 macOS 的 SF Pro；Windows 没有 → 掉到 Segoe UI + 系统
 *    中文回退的微软雅黑（只有 400/700 两档字重，500/600 的层级直接塌掉）；
 *  - Inter 从 fonts.googleapis.com 的 CDN 拉 → 国内网络 / 离线桌面端拉不到；
 *  - 中文大量 9/10px 小字；微软雅黑 + ClearType 子像素在 150% 缩放下又糊又带彩边。
 *
 * 这条守卫锁住四件事（每一条挂掉，Windows 观感就退回原样）：
 *  1. `--font-sans` 同时列出 Windows 西文族、中文族、自托管族，且**西文在前、中文在后**；
 *  2. 自托管字体确实被 main.tsx import，且族名与 @font-face 声明的族名一致
 *     （写错族名 = 字体静默不生效，只有眼睛能发现）；
 *  3. index.html 不得再有 Google Fonts 外链（离线 / 国内会挂）；
 *  4. 字号地板：9px / 10px 两档被抬到 11px。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webUiRoot = join(here, '..');

const indexCss = readFileSync(join(webUiRoot, 'src', 'index.css'), 'utf8');
const indexHtml = readFileSync(join(webUiRoot, 'index.html'), 'utf8');
const mainTsx = readFileSync(join(webUiRoot, 'src', 'main.tsx'), 'utf8');
const pkg = JSON.parse(readFileSync(join(webUiRoot, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>;
};

/** `--font-sans` 的值（声明跨多行，按 `;` 收口）。 */
function fontSansDecl(): string {
  const m = /--font-sans:\s*([^;]+);/.exec(indexCss);
  if (!m) throw new Error('index.css 里找不到 --font-sans 声明');
  return m[1]!;
}

describe('UI 字体栈（跨平台）', () => {
  const stack = fontSansDecl();

  it('列出 Windows 西文 / 各平台中文 / 自托管三族的字体族', () => {
    for (const family of [
      "'SF Pro Display'",        // macOS 西文
      "'Inter Variable'",        // 自托管西文（Windows / Linux）
      "'Segoe UI'",              // Windows 西文兜底
      "'PingFang SC'",           // macOS 中文
      "'Noto Sans SC Variable'", // 自托管中文（Windows / Linux）
      "'Microsoft YaHei UI'",    // Windows 中文兜底
    ]) {
      expect(stack, `--font-sans 缺字体族 ${family}`).toContain(family);
    }
  });

  it('顺序：西文族在前、中文族在后，通用族（system-ui）只在最后兜底', () => {
    const at = (s: string) => stack.indexOf(s);
    // 西文：SF Pro → Inter Variable → Segoe UI（system-ui 之前）
    expect(at("'SF Pro Display'")).toBeLessThan(at("'Inter Variable'"));
    expect(at("'Inter Variable'")).toBeLessThan(at("'Segoe UI'"));
    // 中文族必须排在 system-ui 之前 —— 否则 Windows 会在 system-ui 上被系统
    // fallback 截走（微软雅黑），自托管的中文字体永远用不上。
    expect(at("'PingFang SC'")).toBeGreaterThan(at("'Segoe UI'"));
    expect(at("'PingFang SC'")).toBeLessThan(at('system-ui'));
    expect(at("'Noto Sans SC Variable'")).toBeGreaterThan(at("'PingFang SC'"));
    expect(at("'Noto Sans SC Variable'")).toBeLessThan(at('system-ui'));
    // 微软雅黑只能当兜底（在自托管中文之后）
    expect(at("'Microsoft YaHei UI'")).toBeGreaterThan(at("'Noto Sans SC Variable'"));
  });

  it('自托管字体的族名与 @font-face 声明的族名一致（写错 = 静默不生效）', () => {
    const interCss = readFileSync(
      join(webUiRoot, 'node_modules', '@fontsource-variable', 'inter', 'opsz.css'), 'utf8');
    const notoCss = readFileSync(
      join(webUiRoot, 'node_modules', '@fontsource-variable', 'noto-sans-sc', 'wght.css'), 'utf8');
    expect(interCss).toContain("font-family: 'Inter Variable'");
    expect(notoCss).toContain("font-family: 'Noto Sans SC Variable'");
    expect(stack).toContain("'Inter Variable'");
    expect(stack).toContain("'Noto Sans SC Variable'");
  });

  it('字体由本地依赖提供（package.json）并被 main.tsx 引入', () => {
    expect(pkg.dependencies?.['@fontsource-variable/inter']).toBeTruthy();
    expect(pkg.dependencies?.['@fontsource-variable/noto-sans-sc']).toBeTruthy();
    expect(mainTsx).toContain("import '@fontsource-variable/inter/opsz.css'");
    // 中文那 103 条 @font-face（~60KB gzip）只在非 macOS 上动态 import ——
    // macOS 有 PingFang SC，不该为它付首屏 CSS 的代价。
    expect(mainTsx).toContain("await import('@fontsource-variable/noto-sans-sc/wght.css')".replace('await ', 'void '));
    expect(mainTsx).toMatch(/if \(!navigator\.platform\.toUpperCase\(\)\.includes\('MAC'\)\)/);
  });

  it('index.html 不再有任何 Google Fonts 外链（离线 / 国内拉不到）', () => {
    // 注释里可以提这件事（说明为什么删），但真正会发请求的标签里不能有。
    const markup = indexHtml.replace(/<!--[\s\S]*?-->/g, '');
    expect(markup).not.toContain('fonts.googleapis.com');
    expect(markup).not.toContain('fonts.gstatic.com');
  });

  it('字号地板：text-[8px] / text-[9px] / text-[10px] 三档被抬到 11px', () => {
    // 规则必须在（未分层 CSS，天然盖过 @layer utilities 里的 Tailwind 工具类）
    const at = indexCss.indexOf('.text-\\[8px\\]');
    expect(at, 'index.css 里找不到字号地板规则（8/9/10px → 11px）').toBeGreaterThan(-1);
    const block = indexCss.slice(at, at + 200);
    expect(block).toContain('.text-\\[9px\\]');
    expect(block).toContain('.text-\\[10px\\]');
    expect(block).toContain('font-size: 11px');
  });
});
