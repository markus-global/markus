/**
 * W14 / RI-17 等价证据（Deliverables）：列表读失败时，页面必须只渲染错误条，
 * **不能同时**渲染「暂无交付物」空态。
 *
 * 为什么用组件级渲染而不是源码断言：源码里有 `<InlineError>` 并不代表空态被收口
 * ——第 6 轮打回正是这个缺陷在 3/3 源码守卫全绿下活了下来。所以这里真的把页面渲染
 * 出来、真的让 `api.deliverables.search` reject，然后读 DOM 判断两件事同时成立：
 *   A) 错误可见（[role="alert"]，文案里带注入的 message）；
 *   B) 空态不出现（既没有 `empty.title`/`empty.noResults` 键原文，也没有中文文案）。
 *
 * 真机 8057 侧该页停在详情预览态（`Deliverables.tsx:332` 的 `if (previewMode) return;`
 * 让 `refresh()` 不执行），fetch 注入 hits 恒为 0 —— 所以这里 mock 掉外围依赖，
 * 用渲染读数作等价证据（reviewer 第 5 轮已明确接受这种口径）。
 */
import { describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';

vi.mock('../../api.ts', () => ({
  api: {
    deliverables: {
      search: () => Promise.reject(new Error('W14 injected failure')),
      checkHealth: () => Promise.resolve({ missingFileIds: [] }),
    },
    projects: { list: () => Promise.resolve({ projects: [] }) },
    agents: { list: () => Promise.resolve({ agents: [] }) },
    teams: { list: () => Promise.resolve({ teams: [] }) },
    users: { list: () => Promise.resolve({ users: [] }) },
    system: { info: () => Promise.resolve({ dataDir: '/tmp' }) },
  },
  wsClient: { on: () => () => {} },
  getHubToken: () => null,
  hubApi: { getUrl: () => '' },
}));

vi.mock('../../contexts/LayoutContext.tsx', () => ({
  useLayout: () => ({}),
  useKeyboardPane: () => ({ keyboardPane: 'content', setKeyboardPane: () => {} }),
}));

vi.mock('../../hooks/useResizablePanel.ts', () => ({
  useResizablePanel: () => ({
    width: 384,
    rawWidth: 384,
    collapsed: false,
    toggle: () => {},
    setCollapsed: () => {},
    setWidth: () => {},
    onResizeStart: () => {},
  }),
}));

vi.mock('../../hooks/useIsMobile.ts', () => ({ useIsMobile: () => false }));
vi.mock('../../hooks/usePageActive.ts', () => ({ usePageActive: () => true }));
vi.mock('../../navBus.ts', () => ({ navBus: { navigate: () => {}, on: () => () => {} } }));
vi.mock('../../lib/deliverableShare.ts', () => ({
  createDeliverableShareService: () => ({
    list: () => Promise.resolve([]),
    save: () => Promise.resolve(),
    remove: () => Promise.resolve(),
  }),
  canShareDeliverableFormat: () => false,
}));

import { DeliverablesPage } from '../Deliverables.tsx';

/** happy-dom + Node 实验性 localStorage 会互相抢占 → 自建 stub（同 LayoutContext.history.test.tsx）。 */
function installLocalStorage() {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size; },
  });
}

describe('Deliverables 错误分支渲染（W14 / RI-17）', () => {
  it('读失败 → 只渲染错误条，空态不同屏', async () => {
    installLocalStorage();
    const { container } = render(<DeliverablesPage />);

    // A) 错误可见
    await waitFor(
      () => {
        expect(container.querySelectorAll('[role="alert"]').length).toBeGreaterThan(0);
      },
      { timeout: 4000 },
    );

    const text = container.textContent || '';
    expect(text, '错误文案必须透出真实 message').toContain('W14 injected failure');

    // B) 空态不出现（i18n 未初始化时是键原文，初始化时是中文文案，两种都算同屏缺陷）
    expect(text, '读失败时不得同时渲染空态').not.toMatch(/empty\.(title|noResults)/);
    expect(text, '读失败时不得同时渲染空态').not.toContain('暂无交付物');
  });
});
