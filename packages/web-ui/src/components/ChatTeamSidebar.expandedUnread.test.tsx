/**
 * Team chat · L1 团队行未读徽标（Owner 2026-12-30）。
 *
 * 规则：
 *   - 团队**展开**：agent 未读只在各自成员行显示，团队行不再重复汇总；
 *   - 团队**收起**：团队行汇总 agent 未读 + 群聊未读；
 *   - 群聊自身未读（channelUnread）：桌面端展开态没有子行承载 → 团队行保留；
 *     移动端展开态有「团队群聊」子行承载 → 团队行不重复。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import i18n from '../i18n/index.ts';
import { SIDEBAR_UI_STORAGE_KEY } from '../lib/l1Roster.ts';

const mockState = vi.hoisted(() => ({ mobile: false }));

vi.mock('../api.ts', () => ({
  api: {
    teams: { list: () => Promise.resolve({ teams: [], ungrouped: [] }) },
    channels: { getMessages: () => Promise.resolve({ messages: [] }) },
    sessions: {
      listByAgent: () => Promise.resolve({ sessions: [], total: 0, page: 1, pageSize: 50, hasMore: false }),
      sidebarPreviews: () => Promise.resolve({ agents: {}, channels: {} }),
      getMessages: () => Promise.resolve({ messages: [], hasMore: false }),
    },
    deletionJobs: { list: () => Promise.resolve({ jobs: [] }) },
  },
  wsClient: { on: () => () => {} },
}));

vi.mock('../contexts/LayoutContext.tsx', () => ({ useLayout: () => null }));
vi.mock('../hooks/useIsMobile.ts', () => ({ useIsMobile: () => mockState.mobile }));
vi.mock('../hooks/usePageActive.ts', () => ({ usePageActive: () => true }));

import { ChatTeamSidebar } from './ChatTeamSidebar.tsx';

const TEAM = { id: 'team_1', name: 'Alpha', memberIds: ['agt_1', 'agt_2'] };
const AGENTS = [
  { id: 'agt_1', name: 'Agent One', role: 'dev', status: 'idle', teamId: 'team_1' },
  { id: 'agt_2', name: 'Agent Two', role: 'qa', status: 'idle', teamId: 'team_1' },
];

function baseProps(over: Record<string, unknown> = {}) {
  return {
    authUser: { id: 'user_1', name: 'Owner', role: 'owner' },
    agents: AGENTS,
    teams: [TEAM],
    humans: [],
    tasks: [],
    externalAgents: [],
    groupChats: [],
    chatMode: 'direct' as const,
    selectedAgent: '',
    activeChannel: '',
    activeDmUserId: '',
    onSelectAgent: () => {},
    onSelectChannel: () => {},
    onSelectDm: () => {},
    onRefreshTeams: () => {},
    onRefreshAgents: () => {},
    onRefreshGroupChats: () => {},
    onViewProfile: () => {},
    ...over,
  };
}

const teamRow = (c: HTMLElement) =>
  c.querySelector('[data-l1-nav-id="team:team_1"]') as HTMLElement | null;
const agentRow = (c: HTMLElement, id: string) =>
  c.querySelector(`[data-l1-nav-id="agent:${id}"]`) as HTMLElement | null;
const badgeText = (el: HTMLElement | null) => el?.querySelector('.bg-red-500')?.textContent ?? null;

/** happy-dom 的 global localStorage 不是真 Storage（连 removeItem 都没有）——自建内存 stub。 */
function installStorage(): void {
  const store = new Map<string, string>();
  const stub = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => { store.clear(); },
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size; },
  };
  Object.defineProperty(window, 'localStorage', { value: stub, configurable: true, writable: true });
  vi.stubGlobal('localStorage', stub);
}

describe('ChatTeamSidebar · L1 团队行未读徽标（展开不重复汇总）', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    mockState.mobile = false;
    installStorage();
  });

  it('收起态：团队行汇总 agent 未读', async () => {
    const { container } = render(
      <ChatTeamSidebar
        {...(baseProps({ unreadByAgent: new Map([['agt_1', 2], ['agt_2', 3]]) }) as any)}
      />,
    );
    await waitFor(() => expect(teamRow(container)).not.toBeNull());
    expect(badgeText(teamRow(container))).toBe('5');
    expect(agentRow(container, 'agt_1')).toBeNull();
  });

  it('展开态：团队行不显示 agent 未读，数字只在各自成员行', async () => {
    localStorage.setItem(SIDEBAR_UI_STORAGE_KEY, JSON.stringify({ expandedTeams: ['team_1'] }));
    const { container } = render(
      <ChatTeamSidebar
        {...(baseProps({ unreadByAgent: new Map([['agt_1', 2], ['agt_2', 3]]) }) as any)}
      />,
    );
    await waitFor(() => expect(agentRow(container, 'agt_1')).not.toBeNull());
    expect(badgeText(teamRow(container))).toBeNull();
    expect(badgeText(agentRow(container, 'agt_1'))).toBe('2');
    expect(badgeText(agentRow(container, 'agt_2'))).toBe('3');
  });

  it('展开态（桌面）：群聊未读仍由团队行显示，且不含 agent 未读', async () => {
    localStorage.setItem(SIDEBAR_UI_STORAGE_KEY, JSON.stringify({ expandedTeams: ['team_1'] }));
    const { container } = render(
      <ChatTeamSidebar
        {...(baseProps({
          unreadByAgent: new Map([['agt_1', 2]]),
          unreadByChannel: { 'group:team_1': 4 },
        }) as any)}
      />,
    );
    await waitFor(() => expect(agentRow(container, 'agt_1')).not.toBeNull());
    expect(badgeText(teamRow(container))).toBe('4');
  });

  it('收起态：团队行汇总 = agent 未读 + 群聊未读', async () => {
    const { container } = render(
      <ChatTeamSidebar
        {...(baseProps({
          unreadByAgent: new Map([['agt_1', 2]]),
          unreadByChannel: { 'group:team_1': 4 },
        }) as any)}
      />,
    );
    await waitFor(() => expect(teamRow(container)).not.toBeNull());
    expect(badgeText(teamRow(container))).toBe('6');
  });

  it('展开态（移动端）：群聊未读在「团队群聊」子行，团队行不重复', async () => {
    mockState.mobile = true;
    localStorage.setItem(SIDEBAR_UI_STORAGE_KEY, JSON.stringify({ expandedTeams: ['team_1'] }));
    const { container } = render(
      <ChatTeamSidebar
        {...(baseProps({
          unreadByAgent: new Map([['agt_1', 2]]),
          unreadByChannel: { 'group:team_1': 4 },
        }) as any)}
      />,
    );
    const child = () =>
      container.querySelector('[data-team-chat="team_1"]') as HTMLElement | null;
    await waitFor(() => expect(child()).not.toBeNull());
    expect(badgeText(teamRow(container))).toBeNull();
    expect(badgeText(child())).toBe('4');
    expect(badgeText(agentRow(container, 'agt_1'))).toBe('2');
  });
});
