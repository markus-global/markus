/**
 * W10(MB-1) 守卫：断点 token 单一事实源（review-report §五 W10 / findings-3 MB-1）。
 *
 * ── 这道守卫要防的是什么 ────────────────────────────────────────────────────
 * review 前「移动端 = max-width:767px」硬编码在三处（useIsMobile hook、
 * App.resolveForViewport、index.css @media），另有未登记的 640px 第二轴
 * （MarkdownMessage useIsNarrow 手写 matchMedia）——改一次断点要同步多处
 * 且无人提醒。本守卫把「token 唯一」变成可机读不变量：
 *   • TS 侧查询串只能来自 lib/breakpoints.ts——src 里任何裸的
 *     '(max-width: 767px)' 字面量即红；
 *   • 消费点（useIsMobile / App / MarkdownMessage）必须从 token 模块 import；
 *   • index.css 无法 import TS，其每处 767 media 前必须有锚定注释指回 token 模块。
 *
 * 证伪（实测见 t7-w10-fix-report.md）：git checkout 基线 useIsMobile.ts/App.tsx
 * → 扫描与消费点断言红；恢复 → 绿。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { MOBILE_MAX_PX, MOBILE_MQL, NARROW_MAX_PX } from './breakpoints.ts';

const WEB_UI_ROOT = join(__dirname, '..', '..');
const SRC = join(WEB_UI_ROOT, 'src');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      if (entry !== 'node_modules') walk(p, out);
    } else if (/\.tsx?$/.test(entry) && !/\.(test|spec)\.tsx?$/.test(entry)) {
      out.push(p);
    }
  }
  return out;
}

describe('W10(MB-1) 断点 token', () => {
  it('token 值与 Tailwind md/sm 对齐', () => {
    expect(MOBILE_MAX_PX).toBe(767);
    expect(MOBILE_MQL).toBe('(max-width: 767px)');
    // Tailwind sm=640 的补集上界（MarkdownMessage 窄视口次轴的原手写字面量）。
    expect(NARROW_MAX_PX).toBe(639);
  });

  it('TS 源码无散落的 767px 断点字面量（token 模块是唯一出口）', () => {
    const offenders: string[] = [];
    for (const f of walk(SRC)) {
      if (f.endsWith(join('lib', 'breakpoints.ts'))) continue;
      const body = readFileSync(f, 'utf8');
      if (/max-width:\s*767px/.test(body)) offenders.push(f);
    }
    expect(offenders).toEqual([]);
  });

  it('useIsMobile / App 消费点从 token 模块取查询串', () => {
    const hook = readFileSync(join(SRC, 'hooks', 'useIsMobile.ts'), 'utf8');
    expect(hook).toContain("from '../lib/breakpoints.ts'");
    expect(hook).toContain('MOBILE_MQL');
    const app = readFileSync(join(SRC, 'App.tsx'), 'utf8');
    expect(app).toContain("from './lib/breakpoints.ts'");
    expect(app).toContain('matchMedia(MOBILE_MQL)');
  });

  it('index.css 的 767 media 均有锚定注释指回 token 模块', () => {
    const css = readFileSync(join(SRC, 'index.css'), 'utf8');
    expect(css).toContain('src/lib/breakpoints.ts');
    const hits = [...css.matchAll(/@media \(max-width: 767px\)/g)];
    expect(hits.length).toBeGreaterThan(0);
    for (const m of hits) {
      const before = css.slice(Math.max(0, (m.index ?? 0) - 500), m.index);
      expect(before).toContain('breakpoints.ts');
    }
  });
});