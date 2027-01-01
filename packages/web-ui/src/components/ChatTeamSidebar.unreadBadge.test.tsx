/**
 * Team chat · L1 列表中「群聊」行的未读徽标（Owner 2026-12-17 实测）。
 *
 * 现象：群聊有新消息，L1 列表不显示未读数字。
 * 根因：L1 里其它行（团队行 / 未归属群聊行 / DM 行 / agent 行）都从 `unreadByChannel` /
 * `unreadByAgent` 渲染红点，**只有「自定义群聊」这一组行没有渲染徽标** —— 数据是有的
 * （服务端 unread_update 的 conversationKey = `channel:<channelKey>`，Team.tsx 剥掉前缀
 * 后就是这里的 key `group:custom:<id>`），只是没接。
 *
 * 这里用真实渲染钉住两件事：
 *   ① `unreadByChannel[gc.channelKey] > 0` → 该群聊行显示未读数字；
 *   ② 没有未读 → 不显示徽标（避免给所有群聊挂一个「0」）。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import i18n from '../i18n/index.ts';

vi.mock('../api.ts', () => ({
  api: {
    teams: { list: () => Promise.resolve({ teams: [], ungrouped: [] }) },
    channels: { getMessages: () => Promise.resolve({ messages: [] }) },
    sessions: {
      listByAgent: () => Promise.resolve({ sessions: [] }),
      getMessages: () => Promise.resolve({ messages: [] }),
    },
    deletionJobs: { list: () => Promise.resolve({ jobs: [] }) },
  },
  wsClient: { on: () => () => {} },
}));

vi.mock('../contexts/LayoutContext.tsx', () => ({ useLayout: () => null, useKeyboardPane: () => null }));
vi.mock('../hooks/useIsMobile.ts', () => ({ useIsMobile: () => false }));
vi.mock('../hooks/usePageActive.ts', () => ({ usePageActive: () => true }));

import { ChatTeamSidebar } from './ChatTeamSidebar.tsx';

const GC = {
  id: 'gc_1',
  name: '设计评审群',
  type: 'custom',
  channelKey: 'group:custom:gc_1',
  memberCount: 4,
};

function baseProps(over: Record<string, unknown> = {}) {
  return {
    authUser: { id: 'user_1', name: 'Owner', role: 'owner' },
    agents: [],
    teams: [],
    humans: [],
    tasks: [],
    externalAgents: [],
    groupChats: [GC],
    chatMode: 'channel' as const,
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

const drawerRow = (container: HTMLElement) =>
  container.querySelector('[data-l1-nav-id="channel:group:custom:gc_1"]') as HTMLElement | null;

describe('ChatTeamSidebar · 群聊行未读徽标', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('群聊有未读 → 该行显示未读数字', async () => {
    const { container } = render(
      <ChatTeamSidebar {...(baseProps({ unreadByChannel: { 'group:custom:gc_1': 3 } }) as any)} />,
    );
    await waitFor(() => expect(drawerRow(container)).not.toBeNull());
    const row = drawerRow(container)!;
    // 行内出现数字 3，且是红色徽标（bg-red-500）
    expect(row.textContent).toContain('3');
    expect(row.querySelector('.bg-red-500')).not.toBeNull();
  });

  it('群聊无未读 → 不显示徽标', async () => {
    const { container } = render(
      <ChatTeamSidebar {...(baseProps({ unreadByChannel: {} }) as any)} />,
    );
    await waitFor(() => expect(drawerRow(container)).not.toBeNull());
    const row = drawerRow(container)!;
    expect(row.querySelector('.bg-red-500')).toBeNull();
  });

  it('未读数是 0（key 存在但值为 0）→ 不显示徽标', async () => {
    const { container } = render(
      <ChatTeamSidebar {...(baseProps({ unreadByChannel: { 'group:custom:gc_1': 0 } }) as any)} />,
    );
    await waitFor(() => expect(drawerRow(container)).not.toBeNull());
    expect(drawerRow(container)!.querySelector('.bg-red-500')).toBeNull();
  });
});
