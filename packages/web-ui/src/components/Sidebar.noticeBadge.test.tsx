/**
 * 侧栏「概览」角标的渲染守卫（Owner 2026-12-29）：
 * 显示具体数字 —— 收起态（L0 图标栏）也不再是 `9+`，展开态不再 `99+`。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  const t = (k: string) => k;
  return { ...actual, useTranslation: () => ({ t }) };
});

vi.mock('../lib/attentionCount.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/attentionCount.ts')>();
  return {
    ...actual,
    readAttentionCount: () => 42,
    subscribeAttentionCount: () => () => {},
  };
});

import { Sidebar } from './Sidebar.tsx';

// 该 vitest 环境的全局 localStorage 只是占位对象（没有 getItem/setItem）——
// UserAccountMenu → useHubAccount 会读 hub token → 自己装一个。
const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => { store.clear(); },
});

// vite `define` 的全局（UserAccountMenu 展开态显示版本号时读它）
vi.stubGlobal('__APP_VERSION__', '0.0.0-test');

beforeEach(() => { cleanup(); store.clear(); });

describe('Sidebar notice badge', () => {
  it('collapsed rail shows the exact count (42), not "9+"', () => {
    const { container } = render(<Sidebar currentPage="home" onNavigate={() => {}} collapsed />);
    const badges = [...container.querySelectorAll('[data-sidebar-notice-badge]')];
    expect(badges.length).toBe(1);
    expect(badges[0]!.textContent).toBe('42');
    expect(container.textContent).not.toContain('9+');
  });

  it('expanded sidebar shows the exact count too', () => {
    const { container } = render(<Sidebar currentPage="home" onNavigate={() => {}} />);
    expect(container.querySelector('[data-sidebar-notice-badge]')!.textContent).toBe('42');
    expect(container.textContent).not.toContain('9+');
  });
});
