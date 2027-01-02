/**
 * W10(MB-2/MB-8) 守卫：视口单位统一 + 虚拟键盘几何兜底。
 *
 * ── 这道守卫要防的是什么 ────────────────────────────────────────────────────
 * ① `100vh` 回潮：移动浏览器里 100vh 含被地址栏占据的区域，弹出菜单/浮层会
 *    溢出到浏览器 chrome 之下；dvh/vh 混用是渐进迁移留下的半程（review MB-2）。
 * ② visualViewport 兜底缺失：旧 iOS Safari 未落地 interactive-widget=resizes-content，
 *    dvh 不随键盘收缩 → 聚焦的 composer 被键盘盖住且无补偿。
 * ③ App 内容留白回退成固定 pb-14：不含 safe-area-inset，带 home indicator 的
 *    iPhone 上文档滚到底时最后一行落在底栏垫高区被遮（review MB-8）。
 *
 * 证伪（实测见 t7-w10-fix-report.md）：git checkout 基线 Team.tsx /
 * ChatTeamSidebar.tsx / App.tsx → 接线、dvh、留白公式断言红；恢复 → 绿。
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { attachKeyboardInsetGuard } from './keyboardInset.ts';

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

describe('W10(MB-2) visualViewport 键盘兜底', () => {
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).visualViewport;
  });

  it('聚焦期间监听 visualViewport resize 并把元素滚回可视区（block nearest）', () => {
    const handlers = new Map<string, EventListener>();
    const vv = {
      addEventListener: vi.fn((type: string, fn: EventListener) => { handlers.set(type, fn); }),
      removeEventListener: vi.fn((type: string) => { handlers.delete(type); }),
    };
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });

    const el = document.createElement('textarea');
    el.scrollIntoView = vi.fn();

    const detach = attachKeyboardInsetGuard(el);
    expect(vv.addEventListener).toHaveBeenCalledWith('resize', expect.any(Function));

    // 触发一次键盘几何变化 → 元素被滚回可视区。
    const onResize = handlers.get('resize');
    expect(onResize).toBeDefined();
    onResize!(new Event('resize'));
    expect(el.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });

    detach();
    expect(vv.removeEventListener).toHaveBeenCalledWith('resize', expect.any(Function));
    expect(handlers.size).toBe(0);
  });

  it('visualViewport 不存在（桌面/极旧浏览器）时返回 no-op cleanup，零副作用', () => {
    delete (window as unknown as Record<string, unknown>).visualViewport;
    const el = document.createElement('div');
    el.scrollIntoView = vi.fn();
    const detach = attachKeyboardInsetGuard(el);
    expect(() => detach()).not.toThrow();
    expect(el.scrollIntoView).not.toHaveBeenCalled();
  });
});

/**
 * 去掉 TS/TSX 的注释，让下面的「不得出现某个类名」断言只看真代码。
 * 注释里写「别再写回 h-14」是解释，不是违规；不剥注释会把解释当违规。
 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter(line => !/^\s*\/\//.test(line))
    .join('\n');
}

describe('W10(MB-2/MB-8) 源码扫描', () => {
  it('TSX 无 calc(100vh-…) 残留（弹出菜单/浮层统一 dvh）', () => {
    const offenders: string[] = [];
    for (const f of walk(SRC)) {
      if (!/\.tsx$/.test(f)) continue;
      if (readFileSync(f, 'utf8').includes('calc(100vh-')) offenders.push(f);
    }
    expect(offenders).toEqual([]);
  });

  it('Team composer 聚焦接线 attachKeyboardInsetGuard（focus attach / blur+unmount detach）', () => {
    const team = readFileSync(join(SRC, 'pages', 'Team.tsx'), 'utf8');
    expect(team).toContain('attachKeyboardInsetGuard');
    expect(team).toContain('onFocus={handleComposerFocus}');
    expect(team).toContain('onBlur={handleComposerBlur}');
  });

  it('App 留白与 BottomNav 总高同源：都只用 index.css 的 --bottom-nav-height（公式只定义一次）', () => {
    const app = stripComments(readFileSync(join(SRC, 'App.tsx'), 'utf8'));
    const nav = stripComments(readFileSync(join(SRC, 'components', 'BottomNav.tsx'), 'utf8'));
    const css = readFileSync(join(SRC, 'index.css'), 'utf8');

    // ① 公式的唯一定义：3.5rem（tab 行）+ env(safe-area-inset-bottom)。
    const defs = css.match(/--bottom-nav-height:\s*calc\(3\.5rem \+ env\(safe-area-inset-bottom, 0px\)\);/g) ?? [];
    expect(defs).toHaveLength(1);

    // ② 两个消费方都吃变量，没有第二份手抄的公式。
    expect(app).toContain('pb-[var(--bottom-nav-height)]');
    expect(app).not.toContain("'pb-14'");
    expect(app).not.toContain('3.5rem+env(');

    // ③ nav 的总高必须含 inset：`h-14`（= 固定 56px）在 border-box 下会被
    //    .safe-area-bottom 的 padding 吃掉，总高恒 56 ⇒ tab 被压扁 + 底部空一条。
    expect(nav).toContain('h-[var(--bottom-nav-height)]');
    expect(nav).toContain('safe-area-bottom');
    expect(nav).not.toContain('h-14');
    expect(nav).not.toContain('3.5rem+env(');
  });
});