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

  it('App 内容留白 = BottomNav 实高公式（pb 含 safe-area-inset，不再是固定 pb-14）', () => {
    const app = readFileSync(join(SRC, 'App.tsx'), 'utf8');
    expect(app).toContain('pb-[calc(3.5rem+env(safe-area-inset-bottom,0px))]');
    expect(app).not.toContain("'pb-14'");
  });
});