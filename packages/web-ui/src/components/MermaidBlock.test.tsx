/**
 * W8/RI-15 — MermaidBlock「流式稳定窗口」的行为守卫。
 *
 * ── 这道守卫要防的是什么 ────────────────────────────────────────────────────
 * 流式输出时 code 逐 token 增长，半截源码几乎必然 parse error。没有稳定窗口时
 * 有两个静默退化：
 *
 *   ① 每来一个 token 就重跑一次 mermaid 渲染 —— 贵且抖；
 *   ② 每个半截 error 都翻红框 —— 红框随 token 闪烁，终态才见真错。
 *
 * 所以这里断言四件**可观测**的事：
 *   • streaming 中 code 连续变化 → 300ms 静默窗内零渲染，静默期满恰好一次、
 *     且喂给 mermaid 的是最新 code（稳定窗口语义）；
 *   • !streaming（历史消息）→ 零延迟立即渲染，不回退既有速度；
 *   • 错误降级：streaming 中出错保持 pending（spinner，无红框），
 *     终态（streaming=false）才出红框；
 *   • renderedRef 守卫：同 code 重渲不重复调 mermaid；dark 变化才允许重渲。
 *
 * harness 照抄 MarkdownCopyVariant.test.tsx：vi.mock 可控依赖 + 真实 i18n 单例。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import i18n from '../i18n/index.ts';

// vi.hoisted：vi.mock 工厂在 import 提升后、测试体之前执行，mock 函数必须先于
// 工厂存在。mermaid 是模块级 promise 缓存（mermaidPromise）的动态 import ——
// 缓存跨测试存活，但 mock 的 render/initialize 是同一组 vi.fn，计数在
// beforeEach 里清零即可，无需 resetModules。
const mermaidMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(async (_id: string, text: string) => ({
    svg: `<svg data-code="${text}"></svg>`,
  })),
}));

vi.mock('mermaid', () => ({ default: mermaidMock }));

import { MermaidBlock } from './MermaidBlock.tsx';

// Capture the real timer before fake timers are installed. Dynamic `import()`
// of Mermaid resolves through the real event loop (module transform), which
// microtask-only flushing cannot advance — keeps this suite from flaking under
// parallel CI load too.
const realSetTimeout = globalThis.setTimeout.bind(globalThis);

const CODE_A = 'graph TD;\n  A -->';
const CODE_B = 'graph TD;\n  A --> B;';

/**
 * 把 mermaid 渲染链（import → initialize → render → setState）的 microtask
 * 全部排干。fake timers 下 act 不自动等 promise 链，手动循环冲刷。
 */
async function flush() {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => { await Promise.resolve(); });
  }
  await act(async () => { await new Promise<void>((resolve) => realSetTimeout(resolve, 0)); });
}

/**
 * settle：交替推进假钟 + 排干 microtask，直到 predicate() 满足或轮数用尽。
 * 并行负载下渲染链（timer → setState → effect → import → initialize → render）
 * 跳数不定，定轮 flush 会饿死（实测：3 文件并行时 8 轮 flush 得 0 次调用）。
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
  // isDarkMode 读 documentElement.classList —— 别把上一个测试的类留给下一个。
  document.documentElement.className = '';
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('W8/RI-15 · 稳定窗口（streaming）', () => {
  it('code 连续变化 → 300ms 静默窗内零渲染；静默期满恰好一次且 code 为最新值', async () => {
    // 空 code 挂载：渲染 effect 直接跳过，mermaid 一次都不该被调。
    const { rerender } = render(<MermaidBlock code="" streaming />);
    expect(mermaidMock.render).not.toHaveBeenCalled();

    // 第一版半截源码 → 定时器 A 起算。
    rerender(<MermaidBlock code={CODE_A} streaming />);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(mermaidMock.render).not.toHaveBeenCalled();

    // 100ms 后又变 → A 的定时器被清，B 的 300ms 重新起算。
    rerender(<MermaidBlock code={CODE_B} streaming />);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(mermaidMock.render).not.toHaveBeenCalled(); // 距上次变化仅 100ms
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(mermaidMock.render).not.toHaveBeenCalled(); // 距上次变化 200ms，仍 <300ms

    // 静默期满（B 变化后满 300ms）→ 恰好一次渲染，喂的是最新 code。
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    await settle(() => mermaidMock.render.mock.calls.length >= 1);
    expect(mermaidMock.render).toHaveBeenCalledTimes(1);
    expect(mermaidMock.render.mock.calls[0]![1]).toBe(CODE_B);
  });

  it('!streaming（历史消息）→ 立即渲染，无 debounce 延迟', async () => {
    render(<MermaidBlock code={CODE_A} />);
    await flush();
    // 不推进任何 timer 就已渲染完成 —— 稳定窗口只对 streaming 生效。
    expect(mermaidMock.render).toHaveBeenCalledTimes(1);
    expect(mermaidMock.render.mock.calls[0]![1]).toBe(CODE_A);
    // 非流式路径根本不该排定时器。
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('W8/RI-15 · 错误降级', () => {
  it('streaming + parse error → 无红框，保持 pending（spinner）', async () => {
    mermaidMock.render.mockRejectedValueOnce(new Error('Parse error on line 1'));
    render(<MermaidBlock code={CODE_A} streaming />);
    await flush();

    expect(screen.queryByText(i18n.t('common:markdown.mermaidRenderError'))).toBeNull();
    expect(screen.getByText(i18n.t('common:markdown.renderingDiagram'))).toBeTruthy();
  });

  it('error && !streaming（终态）→ 红框出现', async () => {
    mermaidMock.render.mockRejectedValueOnce(new Error('Parse error on line 1'));
    const { rerender } = render(<MermaidBlock code={CODE_A} streaming />);
    await flush();
    expect(screen.queryByText(i18n.t('common:markdown.mermaidRenderError'))).toBeNull();

    // 流终了：同一 error 状态 + streaming=false → 红框才允许出现。
    rerender(<MermaidBlock code={CODE_A} streaming={false} />);
    expect(screen.getByText(i18n.t('common:markdown.mermaidRenderError'))).toBeTruthy();
    expect(screen.queryByText(i18n.t('common:markdown.renderingDiagram'))).toBeNull();
  });
});

describe('W8/RI-15 · renderedRef 守卫', () => {
  it('同 code 重渲不重复调 mermaid', async () => {
    const { rerender } = render(<MermaidBlock code={CODE_A} />);
    await flush();
    expect(mermaidMock.render).toHaveBeenCalledTimes(1);

    // 相同 props 多次重渲（例如父组件因无关状态 re-render）→ 不得再调 mermaid。
    rerender(<MermaidBlock code={CODE_A} />);
    rerender(<MermaidBlock code={CODE_A} streaming={false} />);
    await flush();
    expect(mermaidMock.render).toHaveBeenCalledTimes(1);
  });

  it('dark 翻转 → 允许重渲（守卫消费 code+dark 两者）', async () => {
    render(<MermaidBlock code={CODE_A} />);
    await settle(() => mermaidMock.render.mock.calls.length >= 1);
    expect(mermaidMock.render).toHaveBeenCalledTimes(1);

    // 主题类翻转走 useSyncExternalStore 订阅 → dark 变化 → 守卫放行重渲。
    // happy-dom 的 matchMedia 认 light（初始 dark=false），所以翻到 'dark' 类
    // 才真正改变快照；且 MutationObserver 回调经 window.setTimeout 派发 ——
    // fake timers 下必须推进时钟，否则变更通知永远排队。
    await act(async () => {
      document.documentElement.classList.add('dark');
      await vi.advanceTimersByTimeAsync(50);
    });
    // observer 派发 → external store → React 重渲 → effect → 渲染链：跳数比
    // 首渲更多，settle 有界等待（并行负载下实测会饿死定轮 flush）。
    await settle(() => mermaidMock.render.mock.calls.length >= 2);
    expect(mermaidMock.render).toHaveBeenCalledTimes(2);
  });
});
