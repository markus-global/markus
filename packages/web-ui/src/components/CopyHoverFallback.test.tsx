/**
 * W10(MB-4 + MB-1 尾部) 守卫：复制按钮触屏可达 + MarkdownMessage 消费断点 token。
 *
 * ── 这道守卫要防的是什么 ────────────────────────────────────────────────────
 * ① MB-4：inline 复制按钮回退成纯 hover 浮现（opacity-0 + group-hover only）——
 *    Android 没有 hover 状态机，按钮永远透明不可点（iOS 首次 tap 触发 :hover
 *    仅部分缓解，不可靠）。修复 = wrapper 增加 [@media(hover:none)]:opacity-100。
 *    断言读**渲染出来的 DOM**（不是源码文本）：wrapper 同时保留 opacity-0 基态
 *    （桌面 hover 语义不回归）与 hover:none 常显分支。
 * ② MB-1 尾部：useIsNarrow 不再手写 `breakpoint = 640` 字面量，默认值从
 *    lib/breakpoints.ts 的 NARROW_MAX_PX 取（第二断点轴登记入 token 模块）。
 *
 * 证伪（实测见 t7-w10-fix-report.md）：git checkout 基线 MarkdownMessage.tsx
 * → ①②均红（基线 wrapper 无 hover:none 类、useIsNarrow 手写字面量）；恢复 → 绿。
 */
import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import '../i18n/index.ts';

vi.mock('./markdown-copy.ts', () => ({
  copyPlainText: vi.fn(async () => true),
  copyAsHtml: vi.fn(async () => ({ ok: true, method: 'html' as const })),
}));

import { MarkdownMessage } from './MarkdownMessage.tsx';

const CODE = '```js\nconst x = 1;\n```\n\n正文跟随。';

describe('W10(MB-4) 复制按钮触屏可达', () => {
  it('inline 复制 wrapper 携带 @media(hover:none) 常显分支，且保留桌面 hover 语义', async () => {
    const { container } = render(<MarkdownMessage content={CODE} />);
    let cls = '';
    await vi.waitFor(() => {
      const el = container.querySelector('[class*="group-hover/md"]');
      expect(el).not.toBeNull();
      if (!el) return;
      cls = el.className;
    }, { timeout: 5000, interval: 50 });
    // 修复分支：触屏（hover:none）下常显。
    expect(cls).toContain('[@media(hover:none)]:opacity-100');
    // 回归锚：桌面 hover 浮现语义未被破坏。
    expect(cls).toContain('opacity-0');
    expect(cls).toContain('group-hover/md:opacity-100');
  });

  it('源码级：useIsNarrow 消费 NARROW_MAX_PX token，不再手写 640', () => {
    const src = readFileSync(join(__dirname, 'MarkdownMessage.tsx'), 'utf8');
    expect(src).toContain("from '../lib/breakpoints.ts'");
    expect(src).toContain('NARROW_MAX_PX');
    expect(src).not.toMatch(/breakpoint\s*=\s*640/);
  });
});