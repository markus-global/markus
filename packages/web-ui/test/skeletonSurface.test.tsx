/**
 * 守卫：加载骨架（loading skeleton）必须有自己的主题色 token，且它在每一套主题里
 * 都真的「看得见」。
 *
 * 起因（2027-01-01，Owner 报：探索页内容没加载出来时页面几乎空白，只剩几条横向占位）：
 * 骨架条用的是 `bg-surface-elevated`，而浅色主题里 surface-elevated === surface-primary
 * === oklch(1 0 0) —— 白底白条，整个加载态被渲染成一张白页（实测 computed
 * backgroundColor = oklch(1 0 0)，body 也是 oklch(1 0 0)）。
 * 根因不是某一处颜色写错，而是「骨架占位色」这个事实没有自己的 token：
 * 它既不是卡片底色，也不是输入框底色，于是借用了 surface-elevated。
 *
 * 三条断言：
 *   ① 五套主题都定义 `--color-surface-skeleton`（少一套 = 那套主题里类名静默失效）；
 *   ② 每套主题里 skeleton 与它可能落在的三个表面（primary / secondary / elevated）
 *      对比度都 ≥ 1.15 —— 不是文字可读性（骨架不是文字），是**看得见**；
 *      旧写法（skeleton = elevated）在浅色主题算出来是 1.00，必然红；
 *   ③ 骨架占位不再用 `bg-surface-elevated`（同一字符串字面量里不得同时出现
 *      `animate-pulse` 与 `bg-surface-elevated`），且 ListLoading 真的渲染成
 *      `bg-surface-skeleton`。
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { render } from '@testing-library/react';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

import { ListLoading, SectionSkeleton } from '../src/components/AsyncState.tsx';

const here = dirname(fileURLToPath(import.meta.url));
const webUiRoot = join(here, '..');
const srcDir = join(webUiRoot, 'src');
const cssPath = join(srcDir, 'index.css');

/* ── 主题解析 ─────────────────────────────────────────────────────────── */

/** 从 `selector` 的 `{` 起做花括号配平，返回块体（不含最外层花括号）。 */
function blockBody(css: string, selector: RegExp): string | null {
  const match = selector.exec(css);
  if (!match) return null;
  const open = css.indexOf('{', match.index + match[0].length - 1);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') {
      depth--;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  return null;
}

/** 五套主题：默认（dark，@theme）、light、系统 light、cyberpunk、mono。 */
const THEMES: Array<{ name: string; selector: RegExp }> = [
  { name: 'default(dark) @theme', selector: /^@theme\s*\{/m },
  { name: 'html.light', selector: /^html\.light\s*\{/m },
  { name: 'system light (@media)', selector: /^@media \(prefers-color-scheme: light\)\s*\{/m },
  { name: 'html.cyberpunk', selector: /^html\.cyberpunk\s*\{/m },
  { name: 'html.mono', selector: /^html\.mono\s*\{/m },
];

function tokenValue(body: string, token: string): string | null {
  const m = new RegExp(`--color-${token}\\s*:\\s*([^;]+);`).exec(body);
  return m ? m[1]!.trim() : null;
}

/* ── oklch → 相对亮度 → WCAG 对比度 ────────────────────────────────────── */

function oklchLuminance(value: string): number {
  const m = /oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)/.exec(value);
  if (!m) throw new Error(`unsupported colour (expected an oklch literal): ${value}`);
  const [L, C, h] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const rad = (h * Math.PI) / 180;
  const a = C * Math.cos(rad);
  const b = C * Math.sin(rad);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  const r = clamp(4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s);
  const g = clamp(-1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s);
  const bl = clamp(-0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s);
  return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
}

function contrast(fg: string, bg: string): number {
  const a = oklchLuminance(fg);
  const b = oklchLuminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const css = readFileSync(cssPath, 'utf8');

describe('骨架占位色 token', () => {
  it('五套主题都定义了 --color-surface-skeleton', () => {
    const missing: string[] = [];
    for (const theme of THEMES) {
      const body = blockBody(css, theme.selector);
      expect(body, `未找到主题块 ${theme.name}`).not.toBeNull();
      if (!tokenValue(body!, 'surface-skeleton')) missing.push(theme.name);
    }
    expect(missing).toEqual([]);
  });

  it('每套主题里 skeleton 都与它可能落在的三个表面分得开（对比度 ≥ 1.15）', () => {
    const bad: string[] = [];
    for (const theme of THEMES) {
      const body = blockBody(css, theme.selector)!;
      const skeleton = tokenValue(body, 'surface-skeleton');
      expect(skeleton, `${theme.name} 缺少 surface-skeleton`).not.toBeNull();
      for (const surface of ['surface-primary', 'surface-secondary', 'surface-elevated']) {
        const bg = tokenValue(body, surface);
        if (!bg) continue; // 主题块未覆盖该表面（继承 @theme 的值）
        const ratio = contrast(skeleton!, bg);
        if (ratio < 1.15) bad.push(`${theme.name}: skeleton vs ${surface} = ${ratio.toFixed(2)}`);
      }
    }
    // 浅色主题旧写法（skeleton = surface-elevated = oklch(1 0 0)）在这里是 1.00
    expect(bad, `骨架条与所在表面分不开（白底白条 = 加载态渲染成空白页）：\n${bad.join('\n')}`).toEqual([]);
  });

  it('浅色主题下 skeleton 不等于任何页面表面（防「白底白条」回流）', () => {
    const light = blockBody(css, /^html\.light\s*\{/m)!;
    const skeleton = tokenValue(light, 'surface-skeleton')!;
    for (const surface of ['surface-primary', 'surface-elevated']) {
      const bg = tokenValue(light, surface)!;
      expect(contrast(skeleton, bg)).toBeGreaterThanOrEqual(1.15);
    }
  });
});

/* ── 源码扫描：骨架不再用 bg-surface-elevated ─────────────────────────── */

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== 'node_modules' && entry !== 'locales') walk(full, out);
    } else if (/\.(tsx?|jsx?)$/.test(entry) && !/\.(test|spec)\.tsx?$/.test(entry)) out.push(full);
  }
  return out;
}

/** 取出源码里的字符串字面量（'…' / "…" / `…`），跳过注释。 */
function stringLiterals(src: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      let j = i + 1;
      let buf = '';
      while (j < src.length && src[j] !== quote) {
        if (src[j] === '\\') {
          buf += src[j]! + (src[j + 1] ?? '');
          j += 2;
          continue;
        }
        buf += src[j];
        j++;
      }
      out.push(buf);
      i = j + 1;
      continue;
    }
    i++;
  }
  return out;
}

describe('骨架占位不使用 surface-elevated', () => {
  it('同一字符串字面量里不得同时出现 animate-pulse 与 bg-surface-elevated', () => {
    const offenders: string[] = [];
    for (const file of walk(srcDir)) {
      const text = readFileSync(file, 'utf8');
      for (const lit of stringLiterals(text)) {
        if (lit.includes('animate-pulse') && lit.includes('bg-surface-elevated')) {
          offenders.push(relative(webUiRoot, file));
        }
      }
    }
    expect(
      offenders,
      `以下文件的骨架占位仍用 bg-surface-elevated（浅色主题下等于页面底色，看不见）：\n${[...new Set(offenders)].join('\n')}`,
    ).toEqual([]);
  });

  it('ListLoading / SectionSkeleton 渲染成 bg-surface-skeleton，而不是 bg-surface-elevated', () => {
    const a = render(<ListLoading rows={2} />);
    const bars = a.container.querySelectorAll('[class*="bg-surface-"]');
    expect(bars.length).toBeGreaterThan(0);
    for (const el of bars) {
      expect(el.className).toContain('bg-surface-skeleton');
      expect(el.className).not.toContain('bg-surface-elevated');
    }
    a.unmount();

    const b = render(<SectionSkeleton />);
    const bars2 = b.container.querySelectorAll('[class*="bg-surface-"]');
    expect(bars2.length).toBeGreaterThan(0);
    for (const el of bars2) {
      expect(el.className).toContain('bg-surface-skeleton');
      expect(el.className).not.toContain('bg-surface-elevated');
    }
    b.unmount();
  });
});
