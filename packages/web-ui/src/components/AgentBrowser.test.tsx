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
    const { fileURLToPath } = await import('node:url');
    const team = readFileSync(fileURLToPath(new URL('../pages/Team.tsx', import.meta.url)), 'utf8');
    expect(team).toMatch(/\{!isMobile && <AgentBrowserLane \/>\}/);
    expect(team).toMatch(/\{!isMobile && <AgentBrowserInvites \/>\}/);
    // The right panel (and its URL pin button) is already desktop-only.
    expect(team).toMatch(/\{!isMobile && rightPanelPayload && collapseRightPanel && \(/);
    const app = readFileSync(fileURLToPath(new URL('../App.tsx', import.meta.url)), 'utf8');
    expect(app).toMatch(/if \(isMobile\) return;\s*\n\s*const api = window\.markusDesktop\?\.browser;/);
  });

  it('始终自动展示 remembers the agent; the next present_page auto-opens the panel tab', async () => {
    act(() => requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 9, url: 'https://p.test/', title: 'Page P' }));
    const { container, layout: getLayout } = mountInvites();
    const invite = container.querySelector('[data-agent-browser-invite="agent_page_p"]')!;
    const alwaysBtn = [...invite.querySelectorAll('button')].find(b => b.textContent?.includes('始终自动展示'))!;
    fireEvent.click(alwaysBtn);
    expect(getAgentBrowserState().alwaysShow.length).toBe(1);
    expect(getLayout()!.rightPanelTabs.some(t => t.payload.kind === 'url' && t.payload.browserId === 'agent_page_p')).toBe(true);

    // Second presentation from the same agent auto-opens (pendingOpenId consumed → panel tab).
    act(() => requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 9, url: 'https://p.test/next', title: 'Page P2' }));
    await waitFor(() => {
      // Same browserId dedupes to the already-open right-panel tab; the pending open was consumed.
      expect(getAgentBrowserState().pendingOpenId).toBeNull();
      expect(getLayout()!.rightPanel).toMatchObject({ kind: 'url', browserId: 'agent_page_p' });
    });
    expect(getAgentBrowserState().invites['agent_page_p']).toBeUndefined();
    expect(getAgentBrowserState().pages['agent_page_p']!.url).toBe('https://p.test/next');
  });
});
