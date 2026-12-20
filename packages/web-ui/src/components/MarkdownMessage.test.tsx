/**
 * W8 稳定窗口 — MarkdownMessage 行为守卫（RI-2 / RI-11① / RI-1）。
 *
 * ── 这道守卫要防的是什么 ────────────────────────────────────────────────────
 * 流式 delta 逐 token 喂全管线（katex/highlight）：半截公式与代码每 token
 * 闪动；memo 比较器缺 streaming 位 → 终态不重渲、永远补不全；未闭合
 * <thinking> 尾巴当正文重解析 → 闭合标签一到就跳进 <details>。还有一条
 * 接线事实：streaming 必须从调用点经 hook 的 code 覆写走进 Mermaid ——
 * 否则图组件的稳定窗口形同虚设（类型检查照样绿）。
 *
 * 所以这里断言五件**可观测**的事：
 *   • 轻管线：streaming 中无 .katex / .hljs，终态补全；
 *   • memo 比较器的 streaming 位：同内容 streaming true→false 必须触发重渲；
 *   • think 成对抽取（既有语义不回归）；
 *   • 流式未闭合尾巴归 thinking 桶（不再正文↔details 跳）；
 *   • mermaid 接线集成：streaming 抵达 MermaidBlock（debounce 证明）。
 *
 * harness 照抄 MarkdownCopyVariant.test.tsx / MermaidBlock.test.tsx：
 * vi.mock 可控依赖 + 真实 i18n 单例。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act } from '@testing-library/react';
import i18n from '../i18n/index.ts';

// vi.hoisted：vi.mock 工厂在 import 提升后、测试体之前执行，mock 函数必须先于
// 工厂存在。mermaid 是模块级 promise 缓存的动态 import —— 计数在 beforeEach 清零。
const mermaidMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(async (_id: string, text: string) => ({
    svg: `<svg data-code="${text}"></svg>`,
  })),
}));

vi.mock('mermaid', () => ({ default: mermaidMock }));

import { MarkdownMessage } from './MarkdownMessage.tsx';

// Capture the real timer before fake timers are installed. Dynamic `import()`
// of Mermaid resolves through the real event loop (module transform), which
// microtask-only flushing cannot advance — this was the CI flake under load.
const realSetTimeout = globalThis.setTimeout.bind(globalThis);

const MATH = '能量公式 $E=mc^2$ 成立。';
const CODE_FENCE = '```js\nconst x = 1;\n```';

/** 把 mermaid 渲染链（import → initialize → render → setState）的 microtask 全部排干。 */
async function flush() {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => { await Promise.resolve(); });
  }
  // Let the real module loader/transform settle (fake timers do not advance it).
  await act(async () => { await new Promise<void>((resolve) => realSetTimeout(resolve, 0)); });
}

/**
 * settle：交替推进假钟 + 排干 microtask，直到 predicate() 满足或轮数用尽。
 * 并行负载下渲染链（timer → setState → effect → import → initialize → render）
 * 跳数不定，定轮 flush 会饿死（MermaidBlock.test.tsx 实测同病灶）。
 */
async function settle(predicate: () => boolean, maxRounds = 40) {
  for (let i = 0; i < maxRounds; i += 1) {
    if (predicate()) return;
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    await flush();
  }
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  mermaidMock.initialize.mockClear();
  mermaidMock.render.mockClear();
  document.documentElement.className = '';
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('W8 · 轻管线（streaming 稳定窗口）', () => {
  it('streaming 中无 .katex / .hljs —— 半截公式与代码不逐 token 闪；终态补全', () => {
    const both = `${MATH}\n\n${CODE_FENCE}`;
    const { container, rerender } = render(<MarkdownMessage content={both} streaming />);
    expect(container.querySelector('.katex')).toBeNull();
    expect(container.querySelector('.hljs')).toBeNull();

    // 终态：全管线补全 —— katex 与 highlight 都必须在位。
    rerender(<MarkdownMessage content={both} />);
    expect(container.querySelector('.katex')).toBeTruthy();
    expect(container.querySelector('.hljs')).toBeTruthy();
  });

  it('memo 比较器 streaming 位：同内容 streaming true→false 必须重渲（补全路径）', () => {
    const { container, rerender } = render(<MarkdownMessage content={MATH} streaming />);
    expect(container.querySelector('.katex')).toBeNull();
    rerender(<MarkdownMessage content={MATH} />);
    // 比较器缺 streaming 位 → memo 吞掉这次重渲 → katex 永不出现 → 红。
    expect(container.querySelector('.katex')).toBeTruthy();
  });
});

describe('W8 · think 抽取（RI-1）', () => {
  it('成对块：thinking 进 details、正文留在正文（既有语义不回归）', () => {
    const { container } = render(<MarkdownMessage content="<thinking>inner thought</thinking>visible body" />);
    const details = container.querySelector('details');
    expect(details).toBeTruthy();
    expect(details!.textContent).toContain('inner thought');
    expect(container.textContent).toContain('visible body');
  });

  it('streaming 未闭合尾巴：归 thinking 桶，不再当正文重解析', () => {
    const { container } = render(<MarkdownMessage content="body so far<thinking>partial thought" streaming />);
    // 尾巴归桶 → details 出现（预览即该尾巴）；闭合到达时不再跳。
    const details = container.querySelector('details');
    expect(details).toBeTruthy();
    expect(details!.textContent).toContain('partial thought');
  });

  it('终态未闭合标记：归入 details，尾巴不进正文（W42 语义修正）', () => {
    // W8 当时的约定是「尾巴留在正文（剥离语义不变）」—— 但后端正常输出一定会
    // 闭合标签，出现未闭合只能是流被中断 / 报错 / 触顶，那一帧把半截推理当正文
    // 渲染，就是「私密推理漏成正式答复」。改为一律归桶：内容不丢（details 里还在），
    // 但不能占正文位置。
    const { container } = render(<MarkdownMessage content="body so far<thinking>partial thought" />);
    const details = container.querySelector('details');
    expect(details).not.toBeNull();
    // 内容没丢：折叠区里仍能看到
    expect(details?.textContent).toContain('partial thought');
    // 正文里不得出现未闭合标签本身
    expect(container.textContent).not.toContain('<thinking>');
  });
});

describe('W8 · mermaid 接线集成（hook code 覆写注入 streaming）', () => {
  const FENCE_V1 = '```mermaid\ngraph TD;\n  A -->\n```';
  const FENCE_V2 = '```mermaid\ngraph TD;\n  A --> B;\n```';

  it('streaming 抵达 MermaidBlock：code 变化被 debounce（接线断 → 立即渲 → 红）', async () => {
    const { rerender } = render(<MarkdownMessage content={FENCE_V1} streaming />);
    await settle(() => mermaidMock.render.mock.calls.length >= 1);
    // 挂载首渲（stableCode 初始 = code，首帧零 debounce —— 子契约）。
    expect(mermaidMock.render).toHaveBeenCalledTimes(1);

    // code 变化 → streaming debounce 生效 → 150ms 内不得重渲。
    rerender(<MarkdownMessage content={FENCE_V2} streaming />);
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(mermaidMock.render).toHaveBeenCalledTimes(1);

    // 静默期满 → 恰一次重渲，喂的是最新 code。
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    await settle(() => mermaidMock.render.mock.calls.length >= 2);
    expect(mermaidMock.render).toHaveBeenCalledTimes(2);
    expect(mermaidMock.render.mock.calls[1]![1]).toBe('graph TD;\n  A --> B;');
  });
});
