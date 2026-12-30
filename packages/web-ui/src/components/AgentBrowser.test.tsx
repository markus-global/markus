/**
 * Agent browser lane + invites — DOM level facts.
 *
 * Guards the revised (2026-12-30) contract: viewing an agent page **reuses the
 * right-panel browser tab** (no standalone pane). An invite is a non-blocking
 * card; 查看 opens the tab bound to the agent page; closing the tab only unbinds.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { AgentBrowserLane } from './AgentBrowserLane.tsx';
import { AgentBrowserInvites } from './AgentBrowserInvites.tsx';
import { LayoutProvider, useLayout, type LayoutContextValue } from '../contexts/LayoutContext.tsx';
import {
  applyAgentBrowserOwnership,
  getAgentBrowserState,
  handleAgentBrowserPageEvent,
  requestAgentBrowserPresentation,
  resetAgentBrowserForTests,
} from '../lib/agentBrowser.ts';
import zhCommon from '../locales/zh-CN/common.json';

beforeAll(async () => {
  await i18next.use(initReactI18next).init({
    lng: 'zh-CN',
    fallbackLng: 'zh-CN',
    defaultNS: 'common',
    ns: ['common'],
    resources: { 'zh-CN': { common: zhCommon } },
    interpolation: { escapeValue: false },
  });
});

let layout: LayoutContextValue | null = null;
function Probe() { layout = useLayout(); return null; }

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
  return store;
}

beforeEach(() => {
  resetAgentBrowserForTests();
  installLocalStorage();
  layout = null;
  vi.stubGlobal('markusDesktop', {
    platform: 'darwin',
    browser: { hideAll: vi.fn(async () => ({ ok: true })), destroy: vi.fn(async () => ({ ok: true })), setBounds: vi.fn(async () => ({ ok: true })) },
  });
});

function mountLane() {
  const r = render(<LayoutProvider><Probe /><AgentBrowserLane /></LayoutProvider>);
  return { ...r, layout: () => layout };
}
function mountInvites() {
  const r = render(<LayoutProvider><Probe /><AgentBrowserInvites /></LayoutProvider>);
  return { ...r, layout: () => layout };
}

describe('AgentBrowserLane', () => {
  it('is hidden with no agent pages; shows count + page after opening the menu', () => {
    const { container, rerender } = mountLane();
    expect(container.querySelector('[data-agent-browser-lane]')).toBeNull();

    act(() => handleAgentBrowserPageEvent({ type: 'opened', browserId: 'agent_page_a', pageId: 3, url: 'https://a.test/', title: 'Page A' }));
    rerender(<LayoutProvider><Probe /><AgentBrowserLane /></LayoutProvider>);
    const lane = container.querySelector('[data-agent-browser-lane]');
    expect(lane).not.toBeNull();
    expect(lane!.textContent).toContain('Agent 浏览器 1');
    fireEvent.click(lane!.querySelector('button')!);
    expect(container.querySelector('[data-agent-browser-lane]')!.textContent).toContain('Page A');
  });

  it('查看 opens the agent page as a right-panel browser tab (reuses the panel, dedupe by browserId)', () => {
    act(() => handleAgentBrowserPageEvent({ type: 'opened', browserId: 'agent_page_a', pageId: 3, url: 'https://a.test/', title: 'Page A' }));
    const { container, layout: getLayout } = mountLane();
    fireEvent.click(container.querySelector('[data-agent-browser-lane] button')!);
    const viewBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('查看'))!;
    fireEvent.click(viewBtn);

    const l = getLayout()!;
    expect(l.rightPanelOpen).toBe(true);
    expect(l.rightPanelMode).toBe('browser');
    const tabs = l.rightPanelTabs.filter(t => t.payload.kind === 'url' && t.payload.browserId === 'agent_page_a');
    expect(tabs).toHaveLength(1);
    expect(l.rightPanel).toMatchObject({ kind: 'url', browserId: 'agent_page_a', url: 'https://a.test/' });
  });

  it('owner badge is a link to that agent\'s chat when ownership is known; Escape closes the menu', async () => {
    const { navBus } = await import('../navBus.ts');
    const { PAGE } = await import('../routes.ts');
    const spy = vi.spyOn(navBus, 'navigate');
    act(() => {
      handleAgentBrowserPageEvent({ type: 'opened', browserId: 'agent_page_a', pageId: 3, url: 'https://a.test/', title: 'Page A' });
      applyAgentBrowserOwnership({ action: 'claimed', pageId: 3, agentId: 'agt_x', agentName: '研究员' });
    });
    const { container } = mountLane();
    fireEvent.click(container.querySelector('[data-agent-browser-lane] button')!);
    const badge = [...container.querySelectorAll('[data-agent-browser-lane] [role=menu] button')]
      .find(b => b.textContent?.trim() === '研究员') as HTMLButtonElement;
    expect(badge).toBeTruthy();
    fireEvent.click(badge);
    expect(spy).toHaveBeenCalledWith(PAGE.TEAM, { agentId: 'agt_x' });

    // reopen, then Escape closes the menu (and cancels any pending confirm)
    fireEvent.click(container.querySelector('[data-agent-browser-lane] > button')!);
    const menu = container.querySelector('[data-agent-browser-lane] [role=menu]')!;
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(container.querySelector('[data-agent-browser-lane] [role=menu]')).toBeNull();
    spy.mockRestore();

    // ArrowDown moves keyboard focus to the first item
    fireEvent.click(container.querySelector('[data-agent-browser-lane] > button')!);
    const menu2 = container.querySelector('[data-agent-browser-lane] [role=menu]')!;
    fireEvent.keyDown(menu2, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(menu2.querySelector('button')!);
    fireEvent.keyDown(menu2, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(menu2.querySelectorAll('button')[1]!);
  });
});

describe('AgentBrowserInvites', () => {
  it('renders an invite card (not a modal/pane) for present_page; 查看 opens the right-panel tab', () => {
    act(() => requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 9, url: 'https://p.test/', title: 'Page P', reason: '看看这个' }));
    const { container, layout: getLayout } = mountInvites();
    const invite = container.querySelector('[data-agent-browser-invite="agent_page_p"]');
    expect(invite).not.toBeNull();
    expect(invite!.textContent).toContain('Page P');
    expect(invite!.textContent).toContain('看看这个');

    const viewBtn = [...invite!.querySelectorAll('button')].find(b => b.textContent?.includes('查看'))!;
    fireEvent.click(viewBtn);
    expect(getAgentBrowserState().invites['agent_page_p']).toBeUndefined();
    const l = getLayout()!;
    expect(l.rightPanelTabs.some(t => t.payload.kind === 'url' && t.payload.browserId === 'agent_page_p')).toBe(true);
  });

  it('忽略 drops the invite but keeps the page running in the lane', () => {
    act(() => requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 9, url: 'https://p.test/', title: 'Page P' }));
    const { container } = mountInvites();
    const invite = container.querySelector('[data-agent-browser-invite="agent_page_p"]')!;
    const dismissBtn = [...invite.querySelectorAll('button')].find(b => b.textContent?.includes('忽略'))!;
    fireEvent.click(dismissBtn);
    expect(getAgentBrowserState().invites['agent_page_p']).toBeUndefined();
    expect(getAgentBrowserState().pages['agent_page_p']).toBeDefined();
  });

  it('mobile gating (source invariant): lane/invites render desktop-only; App skips the agent-browser listeners on mobile', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const team = readFileSync(join(__dirname, '..', 'pages', 'Team.tsx'), 'utf8');
    expect(team).toMatch(/\{!isMobile && <AgentBrowserLane \/>\}/);
    expect(team).toMatch(/\{!isMobile && <AgentBrowserInvites \/>\}/);
    // The right panel (and its URL pin button) is already desktop-only.
    expect(team).toMatch(/\{!isMobile && rightPanelPayload && collapseRightPanel && \(/);
    const app = readFileSync(join(__dirname, '..', 'App.tsx'), 'utf8');
    expect(app).toMatch(/if \(isMobile\) return;\s*\n\s*const api = window\.markusDesktop\?\.browser;/);
  });

  it('invite card has only 查看/忽略 — no "always auto-open" switch; a second present_page only re-invites', () => {
    act(() => requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 9, url: 'https://p.test/', title: 'Page P' }));
    const { container, layout: getLayout } = mountInvites();
    const invite = container.querySelector('[data-agent-browser-invite="agent_page_p"]')!;
    const labels = [...invite.querySelectorAll('button')].map(b => b.textContent?.trim());
    expect(labels).toEqual(['查看', '忽略']);
    expect(getLayout()!.rightPanelOpen).toBe(false);

    act(() => requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 9, url: 'https://p.test/next', title: 'Page P2' }));
    expect(getAgentBrowserState().invites['agent_page_p']).toBeDefined();
    expect(getLayout()!.rightPanelOpen).toBe(false);
    expect(getLayout()!.rightPanelTabs.filter(t => t.payload.kind === 'url' && t.payload.browserId === 'agent_page_p')).toHaveLength(0);
  });
});

describe('AgentBrowserLane · 结束页面需确认（防误触）', () => {
  const destroyMock = () => (globalThis as unknown as { markusDesktop: { browser: { destroy: ReturnType<typeof vi.fn> } } }).markusDesktop.browser.destroy;

  it('第一次点击只展开确认条（不销毁）；取消不销毁；确认后才 destroy 并把页面从 lane 移除', () => {
    act(() => handleAgentBrowserPageEvent({ type: 'opened', browserId: 'agent_page_a', pageId: 3, url: 'https://a.test/', title: 'Page A' }));
    const { container } = mountLane();
    fireEvent.click(container.querySelector('[data-agent-browser-lane] button')!);

    // 展开菜单后 X 按钮（aria-label 结束此页面）→ 只出现确认条
    const xBtn = container.querySelector('[data-agent-browser-lane] button[aria-label="结束此页面"]') as HTMLButtonElement;
    expect(xBtn).not.toBeNull();
    fireEvent.click(xBtn);
    expect(container.querySelector('[data-agent-browser-end-confirm="agent_page_a"]')).not.toBeNull();
    expect(destroyMock()).not.toHaveBeenCalled();
    expect(getAgentBrowserState().pages['agent_page_a']).toBeDefined();

    // 取消 → 确认条消失，页面还在
    const cancelBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === '取消')!;
    fireEvent.click(cancelBtn);
    expect(container.querySelector('[data-agent-browser-end-confirm]')).toBeNull();
    expect(destroyMock()).not.toHaveBeenCalled();
    expect(getAgentBrowserState().pages['agent_page_a']).toBeDefined();

    // 再点 X → 确认 → 才销毁
    fireEvent.click(container.querySelector('[data-agent-browser-lane] button[aria-label="结束此页面"]') as HTMLButtonElement);
    const yesBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === '结束页面')!;
    fireEvent.click(yesBtn);
    expect(destroyMock()).toHaveBeenCalledWith('agent_page_a');
    expect(getAgentBrowserState().pages['agent_page_a']).toBeUndefined();
    expect(container.querySelector('[data-agent-browser-end-confirm]')).toBeNull();
  });
});
