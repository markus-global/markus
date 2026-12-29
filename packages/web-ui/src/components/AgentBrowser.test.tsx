/**
 * Agent browser lane + viewer pane — DOM level facts.
 *
 * Guards the P2/P3 contract:
 *  - an agent page only appears in the lane (never opens the right panel);
 *  - an invite is a non-blocking card; accept binds the standalone viewer pane;
 *  - closing the viewer only unbinds (the page stays in the lane);
 *  - the pane is independent of the right panel (its own data-agent-browser-pane node).
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import React from 'react';
import { fireEvent, render } from '@testing-library/react';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { AgentBrowserLane } from './AgentBrowserLane.tsx';
import { AgentBrowserViewer } from './AgentBrowserViewer.tsx';
import {
  closeAgentBrowserView,
  getAgentBrowserState,
  handleAgentBrowserPageEvent,
  openAgentBrowserView,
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

beforeEach(() => {
  resetAgentBrowserForTests();
  // Non-Electron fallback path for EmbeddedBrowser (no window.markusDesktop).
  vi.stubGlobal('markusDesktop', undefined);
});

describe('AgentBrowserLane', () => {
  it('is hidden with no agent pages, shows count + page once one exists', () => {
    const { container, rerender } = render(<AgentBrowserLane />);
    expect(container.querySelector('[data-agent-browser-lane]')).toBeNull();

    handleAgentBrowserPageEvent({ type: 'opened', browserId: 'agent_page_a', pageId: 3, url: 'https://a.test/', title: 'Page A' });
    rerender(<AgentBrowserLane />);
    const lane = container.querySelector('[data-agent-browser-lane]');
    expect(lane).not.toBeNull();
    expect(lane!.textContent).toContain('Agent 浏览器 1');
    fireEvent.click(lane!.querySelector('button')!);
    expect(container.querySelector('[data-agent-browser-lane]')!.textContent).toContain('Page A');
  });

  it('clicking View binds the standalone viewer without touching the right panel', () => {
    handleAgentBrowserPageEvent({ type: 'opened', browserId: 'agent_page_a', pageId: 3, url: 'https://a.test/', title: 'Page A' });
    const { container } = render(<AgentBrowserLane />);
    fireEvent.click(container.querySelector('[data-agent-browser-lane] button')!);
    const viewBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('查看'))!;
    fireEvent.click(viewBtn);
    expect(getAgentBrowserState().viewingId).toBe('agent_page_a');
  });
});

describe('AgentBrowserViewer', () => {
  it('renders an invite card (not a pane) for present_page; View binds the pane', () => {
    requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 9, url: 'https://p.test/', title: 'Page P', reason: '看看这个' });
    const { container } = render(<AgentBrowserViewer />);
    const invite = container.querySelector('[data-agent-browser-invite="agent_page_p"]');
    expect(invite).not.toBeNull();
    expect(invite!.textContent).toContain('Page P');
    expect(invite!.textContent).toContain('看看这个');
    expect(container.querySelector('[data-agent-browser-pane]')).toBeNull();

    const viewBtn = [...invite!.querySelectorAll('button')][0]!;
    fireEvent.click(viewBtn);
    expect(getAgentBrowserState().viewingId).toBe('agent_page_p');
  });

  it('dismiss drops the invite but keeps the page running in the lane', () => {
    requestAgentBrowserPresentation({ browserId: 'agent_page_p', pageId: 9, url: 'https://p.test/', title: 'Page P' });
    const { container } = render(<AgentBrowserViewer />);
    const invite = container.querySelector('[data-agent-browser-invite="agent_page_p"]')!;
    const dismissBtn = [...invite.querySelectorAll('button')].find(b => b.textContent?.includes('忽略'))!;
    fireEvent.click(dismissBtn);
    expect(getAgentBrowserState().invites['agent_page_p']).toBeUndefined();
    expect(getAgentBrowserState().pages['agent_page_p']).toBeDefined();
    expect(getAgentBrowserState().viewingId).toBeNull();
  });

  it('shows the standalone pane when viewing; closing it only unbinds', () => {
    handleAgentBrowserPageEvent({ type: 'opened', browserId: 'agent_page_a', pageId: 3, url: 'https://a.test/', title: 'Page A' });
    openAgentBrowserView('agent_page_a');
    const { container } = render(<AgentBrowserViewer />);
    const pane = container.querySelector('[data-agent-browser-pane="agent_page_a"]');
    expect(pane).not.toBeNull();
    expect(container.querySelector('[data-agent-browser-resize]')).not.toBeNull();

    closeAgentBrowserView();
    expect(getAgentBrowserState().viewingId).toBeNull();
    expect(getAgentBrowserState().pages['agent_page_a']).toBeDefined();
  });
});
