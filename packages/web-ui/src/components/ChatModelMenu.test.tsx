/**
 * 输入框模型菜单的读写契约守卫。
 *
 * 事故（2026-11-22，Owner 实测）：给 agent 绑定模型后重启，直接打开 Team Chat，
 * 输入框显示全局默认模型，且设置页里的绑定**也被持久覆写**成「跟随全局」。
 * 根因：菜单把「绑定模型不在当前已加载目录里」当成「绑定永久失效」，在挂载期
 * 调用 onSelect(fallback, 'global', { resetCurrentAgent: true }) 把用户绑定写掉。
 * 而目录是最终一致的（启动冷窗口 / Hub 刷新返回部分目录，实测 739→66→0 波动），
 * 读侧缓存未命中绝不能触发对事实源的写。先开设置页会 force 刷新共享缓存，
 * 恰好掩盖了这个窗口 —— 所以「先开设置页就正常」。
 *
 * 契约：
 *  1. 读路径永不写：目录缺失/部分加载时，不得调用 onSelect，不得改全局路由。
 *  2. 标签显示权威绑定（GET /api/agents/:id 的 effectiveModel），不受目录成员资格 gating。
 *  3. 只有用户显式选择才写（agent / global 两个 scope 的载荷形状钉死）。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ChatModelMenu, applyChatModelSelection, type ChatModelSelection } from './ChatModelMenu.tsx';
import { __resetAgentModelSignalsForTests, onAgentModelChanged } from '../lib/agentModelSignals.ts';

const updateConfig = vi.fn(async () => ({ ok: true }));
const updateRouting = vi.fn(async () => ({ ok: true }));
const fetchLlmSettings = vi.fn();
const invalidateLlmSettings = vi.fn();

vi.mock('../api', () => ({
  api: {
    agents: { updateConfig: (...args: unknown[]) => updateConfig(...(args as [])) },
    settings: { updateRouting: (...args: unknown[]) => updateRouting(...(args as [])) },
  },
}));
vi.mock('../lib/llmSettingsCache', () => ({
  fetchLlmSettings: (...args: unknown[]) => fetchLlmSettings(...(args as [])),
  invalidateLlmSettings: () => invalidateLlmSettings(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  }),
}));

const BOUND: ChatModelSelection = { provider: 'markus', model: 'qwen/qwen4-max' };
const GLOBAL: ChatModelSelection = { provider: 'markus', model: 'deepseek/deepseek-v4-flash' };

/** 部分目录：markus 只有 deepseek，没有 agent 绑定的 qwen —— 冷窗口真实形状。 */
const PARTIAL_CATALOG = {
  defaultProvider: 'markus',
  routingDefaultModel: GLOBAL,
  providers: {
    markus: {
      displayName: 'Markus', enabled: true, configured: true,
      model: GLOBAL.model,
      models: [{ id: GLOBAL.model, name: 'DeepSeek V4 Flash' }],
    },
  },
};
const FULL_CATALOG = {
  ...PARTIAL_CATALOG,
  providers: {
    markus: {
      ...PARTIAL_CATALOG.providers.markus,
      models: [
        { id: GLOBAL.model, name: 'DeepSeek V4 Flash' },
        { id: BOUND.model, name: 'Qwen4 Max' },
      ],
    },
  },
};

/** fetchLlmSettings 返回的目录快照，用例可在挂载前改写。
 * 必须立即 resolve：打开菜单会再次触发 loadModels，悬挂 Promise 会把菜单冻在 Loading。 */
let catalogPayload: unknown = PARTIAL_CATALOG;

beforeEach(() => {
  vi.clearAllMocks();
  __resetAgentModelSignalsForTests();
  catalogPayload = PARTIAL_CATALOG;
  fetchLlmSettings.mockImplementation(() => Promise.resolve(catalogPayload));
});

/** 挂载并 flush loadModels 的微任务与全部派生效应。 */
async function mountAndLoad(props: Partial<Parameters<typeof ChatModelMenu>[0]> = {}) {
  const onSelect = vi.fn();
  render(<ChatModelMenu value={BOUND} agentId="agt_1" onSelect={onSelect} {...props} />);
  await act(async () => {});
  await act(async () => {});
  return onSelect;
}

describe('ChatModelMenu 读路径永不写（事故回归）', () => {
  it('绑定模型不在部分目录里：不得重置绑定，标签仍显示权威绑定', async () => {
    const onSelect = await mountAndLoad();
    expect(onSelect).not.toHaveBeenCalled();
    expect(updateConfig).not.toHaveBeenCalled();
    expect(updateRouting).not.toHaveBeenCalled();
    // 标签 = 绑定本身（short id），不是全局默认
    expect(screen.getByRole('button', { name: 'qwen4-max' })).toBeTruthy();
  });

  it('value=null（跟随全局）：标签显示全局默认，且无写', async () => {
    const onSelect = await mountAndLoad({ value: null });
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'deepseek-v4-flash' })).toBeTruthy();
  });

  it('绑定模型在完整目录里：正常显示，无写', async () => {
    catalogPayload = FULL_CATALOG;
    const onSelect = vi.fn();
    render(<ChatModelMenu value={BOUND} agentId="agt_1" onSelect={onSelect} />);
    await act(async () => {});
    await act(async () => {});
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'qwen4-max' })).toBeTruthy();
  });

  it('sticky 全局默认不在目录里：读路径不得改写全局路由（后端 GET 独占 healing）', async () => {
    catalogPayload = {
      ...PARTIAL_CATALOG,
      routingDefaultModel: { provider: 'markus', model: 'ghost/removed-model' },
    };
    const onSelect = vi.fn();
    render(<ChatModelMenu value={null} agentId="agt_1" onSelect={onSelect} />);
    await act(async () => {});
    await act(async () => {});
    expect(updateRouting).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe('ChatModelMenu 显式用户选择仍是唯一写入口', () => {
  it('agent scope（默认）：点击模型行恰好触发一次 onSelect(sel, agent)', async () => {
    const onSelect = await mountAndLoad();
    fireEvent.click(screen.getByRole('button', { name: 'qwen4-max' })); // 打开菜单
    fireEvent.click(await screen.findByText(GLOBAL.model));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(GLOBAL, 'agent');
  });

  it('global scope：拨动开关后点击，onSelect(sel, global)', async () => {
    const onSelect = await mountAndLoad();
    fireEvent.click(screen.getByRole('button', { name: 'qwen4-max' }));
    fireEvent.click(await screen.findByRole('switch', { name: 'Apply to global' }));
    fireEvent.click(await screen.findByText(GLOBAL.model));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(GLOBAL, 'global');
  });
});

describe('applyChatModelSelection 载荷形状', () => {
  it('agent scope：custom 绑定原样落库并广播变更', async () => {
    const seen: string[] = [];
    onAgentModelChanged(id => seen.push(id));
    await applyChatModelSelection(BOUND, 'agent', 'agt_1');
    expect(updateConfig).toHaveBeenCalledWith('agt_1', {
      llmConfig: { modelMode: 'custom', primary: 'markus', defaultModel: 'qwen/qwen4-max' },
    });
    expect(seen).toEqual(['agt_1']);
  });

  it('global scope：显式清绑定必须发 defaultModel:null（不是 undefined），并更新全局路由', async () => {
    await applyChatModelSelection(GLOBAL, 'global', 'agt_1');
    expect(updateConfig).toHaveBeenCalledWith('agt_1', {
      llmConfig: { modelMode: 'default', primary: '', defaultModel: null },
    });
    expect(updateRouting).toHaveBeenCalledWith({
      defaultProvider: 'markus',
      routingDefaultModel: GLOBAL,
    });
    expect(invalidateLlmSettings).toHaveBeenCalled();
  });
});

/**
 * 移动端模型浮窗不溢屏（Owner 2027-01-01）：旧实现 `absolute right-0 w-[300px]`
 * 在 360 屏上左缘落到 -27px，左侧文字被裁。现在按 fixed 定位 + 两侧夹。
 */
describe('ChatModelMenu 浮窗几何：两侧都在屏幕内', () => {
  const trigRect = (right: number, top: number) => ({
    left: right - 110, right, top, bottom: top + 24, width: 110, height: 24, x: right - 110, y: top,
    toJSON: () => ({}),
  }) as DOMRect;

  it('360 屏：左缘 = 8（不下溢），右缘不越界', async () => {
    await mountAndLoad();
    const trigger = screen.getByRole('button', { name: 'qwen4-max' });
    vi.spyOn(trigger.parentElement!, 'getBoundingClientRect').mockReturnValue(trigRect(273, 760));
    const prevWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const prevHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    Object.defineProperty(window, 'innerWidth', { value: 360, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    try {
      fireEvent.click(trigger);
      const menu = document.querySelector<HTMLElement>('[data-model-menu]');
      expect(menu).toBeTruthy();
      const left = parseFloat(menu!.style.left);
      const width = parseFloat(menu!.style.width);
      expect(left).toBeGreaterThanOrEqual(8);
      expect(left + width).toBeLessThanOrEqual(360 - 8);
      expect(parseFloat(menu!.style.bottom)).toBeGreaterThan(0);
    } finally {
      if (prevWidth) Object.defineProperty(window, 'innerWidth', prevWidth);
      if (prevHeight) Object.defineProperty(window, 'innerHeight', prevHeight);
    }
  });
});

/**
 * 软键盘弹起后浮窗留在可见视口内（Owner 2027-01-01）：点浮窗里的搜索框 →
 * visualViewport 缩小 → 触发按钮被键盘盖住，浮窗必须改贴键盘上沿，输入内容可见。
 */
describe('ChatModelMenu 软键盘：浮窗始终整块落在可见视口内', () => {
  function fakeVisualViewport(init: { height: number; offsetTop: number }) {
    const listeners = new Map<string, Set<() => void>>();
    return {
      height: init.height,
      offsetTop: init.offsetTop,
      width: 390,
      addEventListener: (t: string, cb: () => void) => {
        if (!listeners.has(t)) listeners.set(t, new Set());
        listeners.get(t)!.add(cb);
      },
      removeEventListener: (t: string, cb: () => void) => { listeners.get(t)?.delete(cb); },
      dispatch: (t: string) => { for (const cb of [...(listeners.get(t) ?? [])]) cb(); },
    };
  }

  it('键盘弹起（可视视口 0..460）：贴键盘上沿；收起后回到按钮上方', async () => {
    const vv = fakeVisualViewport({ height: 844, offsetTop: 0 });
    const prevVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const prevW = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const prevH = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
    try {
      await mountAndLoad();
      const trigger = screen.getByRole('button', { name: 'qwen4-max' });
      vi.spyOn(trigger.parentElement!, 'getBoundingClientRect').mockReturnValue({
        left: 193, right: 303, top: 798, bottom: 822, width: 110, height: 24, x: 193, y: 798,
        toJSON: () => ({}),
      } as DOMRect);
      fireEvent.click(trigger);
      let menu = document.querySelector<HTMLElement>('[data-model-menu]')!;
      expect(menu).toBeTruthy();
      expect(parseFloat(menu.style.bottom)).toBe(844 - 798 + 8);
      expect(parseFloat(menu.style.maxHeight)).toBe(360);

      vv.height = 460; // 键盘弹起
      act(() => { vv.dispatch('resize'); });
      menu = document.querySelector<HTMLElement>('[data-model-menu]')!;
      const bottom = parseFloat(menu.style.bottom);
      const maxH = parseFloat(menu.style.maxHeight);
      expect(844 - bottom).toBeLessThanOrEqual(460 - 8); // 下缘在键盘上沿之上
      expect(844 - bottom - maxH).toBeGreaterThanOrEqual(8); // 上缘不出屏
      expect(maxH).toBe(360);

      vv.height = 844; // 键盘收起
      act(() => { vv.dispatch('resize'); });
      menu = document.querySelector<HTMLElement>('[data-model-menu]')!;
      expect(parseFloat(menu.style.bottom)).toBe(844 - 798 + 8);
    } finally {
      if (prevVV) Object.defineProperty(window, 'visualViewport', prevVV);
      else delete (window as unknown as Record<string, unknown>)['visualViewport'];
      if (prevW) Object.defineProperty(window, 'innerWidth', prevW);
      if (prevH) Object.defineProperty(window, 'innerHeight', prevH);
    }
  });

  it('可视视口很矮（横屏/大键盘 260px）：maxHeight 收窄到可见区，顶部搜索框仍可见', async () => {
    const vv = fakeVisualViewport({ height: 844, offsetTop: 0 });
    const prevVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const prevW = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const prevH = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
    try {
      await mountAndLoad();
      const trigger = screen.getByRole('button', { name: 'qwen4-max' });
      vi.spyOn(trigger.parentElement!, 'getBoundingClientRect').mockReturnValue({
        left: 193, right: 303, top: 798, bottom: 822, width: 110, height: 24, x: 193, y: 798,
        toJSON: () => ({}),
      } as DOMRect);
      fireEvent.click(trigger);
      vv.height = 260;
      act(() => { vv.dispatch('resize'); });
      const menu = document.querySelector<HTMLElement>('[data-model-menu]')!;
      expect(parseFloat(menu.style.maxHeight)).toBe(260 - 16);
      expect(844 - parseFloat(menu.style.bottom)).toBe(260 - 8);
    } finally {
      if (prevVV) Object.defineProperty(window, 'visualViewport', prevVV);
      else delete (window as unknown as Record<string, unknown>)['visualViewport'];
      if (prevW) Object.defineProperty(window, 'innerWidth', prevW);
      if (prevH) Object.defineProperty(window, 'innerHeight', prevH);
    }
  });
});
