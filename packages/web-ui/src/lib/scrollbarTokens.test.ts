/**
 * 滚动条颜色守卫 —— theme() 会把颜色烧成构建期常量，浅色主题下变炭黑粗条。
 *
 * 事故（Owner 2026-12-23 Windows 截图）：全局滚动条规则写的是
 * `theme(--color-border-default)`，构建后变成 `#242528`（@theme 的深色值）
 * 烧死在 CSS 里 —— 浅色主题下两条未挂类名的滚动条都是炭黑粗条 + 箭头。
 * 修法：滚动条颜色一律 `var(--color-*)`，走 :root / html.light 运行时级联。
 *
 * 这里钉住两件事：
 *   ① index.css 的滚动条相关规则里不再出现 `theme(--color-`（颜色全走 var）；
 *   ② 全局兜底 `* { scrollbar-width: thin }` 存在（忽略 ::-webkit-scrollbar-*
 *      伪元素的引擎也拿到细滚动条，而不是 17px 经典粗条带箭头）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(join(here, '..', 'index.css'), 'utf-8');

/** 抽出所有滚动条相关规则块（选择器含 scrollbar 的 rule）。 */
function scrollbarRules(text: string): string[] {
  const rules: string[] = [];
  const re = /([^{}]*scrollbar[^{}]*)\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) rules.push(`${m[1]}{${m[2]}}`);
  return rules;
}

describe('index.css 滚动条规则', () => {
  it('滚动条颜色不再用 theme()（构建期烧死深色值，浅色主题变炭黑）', () => {
    const offenders = scrollbarRules(css).filter(r => /theme\(--color-/.test(r));
    expect(offenders, `theme() in scrollbar rules: ${offenders.join(' | ')}`).toEqual([]);
  });

  it('全局兜底 * { scrollbar-width: thin } 存在', () => {
    expect(css).toMatch(/\*\s*\{\s*scrollbar-width:\s*thin;\s*\}/);
  });

  it('html 的 scrollbar-color 走 var()（跟随当前主题）', () => {
    expect(css).toMatch(/html\s*\{[^}]*scrollbar-color:\s*var\(--color-border-default\)/);
  });
});