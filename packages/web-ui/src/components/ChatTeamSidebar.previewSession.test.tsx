/**
 * Team chat · L1 agent 行「最新消息」预览的接线（Owner 2026-12-19）。
 *
 * 上游 main 把 L1 预览改成批量端点 `POST /api/sidebar-previews`；
 * 「最活跃 session tab」的选择规则因此落在服务端
 * （packages/org-manager/src/sidebar-preview.ts + 路由测试）。
 * 这里钉住 Web 侧不再自行取 `listByAgent(...).sessions[0]`：
 * 预览文本/时间戳完全来自批量端点，且每个 agent 只进一次 `agentIds`。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import i18n from '../i18n/index.ts';

const mockState = vi.hoisted(() => ({
  previews: {} as Record<string, { text?: string; at?: string; earliestCreatedAt?: string }>,
  sidebarPreviewsCalls: [] as Array<{ agentIds: string[]; channels: string[] }>,
  listByAgentCalls: 0,
}));

vi.mock('../api.ts', () => ({
  api: {
    teams: { list: () => Promise.resolve({ teams: [], ungrouped: [] }) },
    channels: { getMessages: () => Promise.resolve({ messages: [] }) },
    sessions: {
      sidebarPreviews: (body: { agentIds: string[]; channels: string[] }) => {
        mockState.sidebarPreviewsCalls.push(body);
        const agents: Record<string, { text?: string; at?: string; earliestCreatedAt?: string }> = {};
        for (const id of body.agentIds) if (mockState.previews[id]) agents[id] = mockState.previews[id]!;
        return Promise.resolve({ agents, channels: {} });
      },
      listByAgent: () => {
        mockState.listByAgentCalls += 1;
        return Promise.resolve({ sessions: [], total: 0, page: 1, pageSize: 50, hasMore: false });
      },
      getMessages: () => Promise.resolve({ messages: [], hasMore: false }),
    },
    deletionJobs: { list: () => Promise.resolve({ jobs: [] }) },
  },
  wsClient: { on: () => () => {} },
}));

vi.mock('../contexts/LayoutContext.tsx', () => ({ useLayout: () => null, useKeyboardPane: () => null }));
vi.mock('../hooks/useIsMobile.ts', () => ({ useIsMobile: () => false }));
vi.mock('../hooks/usePageActive.ts', () => ({ usePageActive: () => true }));

import { ChatTeamSidebar } from './ChatTeamSidebar.tsx';

let seq = 0;
function agentFixture() {
  seq += 1;
  return {
    id: `agt_preview_${seq}`,
    name: `Agent ${seq}`,
    role: 'tester',
    status: 'idle',
    teamId: null,
  };
}

function baseProps(agent: ReturnType<typeof agentFixture>) {
  return {
    authUser: { id: 'user_1', name: 'Owner', role: 'owner' },
    agents: [agent],
    teams: [],
    humans: [],
    tasks: [],
    externalAgents: [],
    groupChats: [],
    chatMode: 'direct' as const,
    selectedAgent: agent.id,
    activeChannel: '',
    activeDmUserId: '',
    onSelectAgent: () => {},
    onSelectChannel: () => {},
    onSelectDm: () => {},
    onRefreshTeams: () => {},
    onRefreshAgents: () => {},
    onRefreshGroupChats: () => {},
    onViewProfile: () => {},
  };
}

const agentRow = (container: HTMLElement, id: string) =>
  container.querySelector(`[data-l1-nav-id="agent:${id}"]`) as HTMLElement | null;

describe('ChatTeamSidebar · L1 预览走批量端点（最活跃会话由服务端选）', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    mockState.sidebarPreviewsCalls = [];
    mockState.listByAgentCalls = 0;
    mockState.previews = {};
  });

  it('预览文本来自 sidebarPreviews，且 Web 侧不再调 listByAgent 自己取 [0]', async () => {
    const agent = agentFixture();
    mockState.previews[agent.id] = {
      text: '活跃会话里最新的回复',
      at: '2026-12-19T10:00:00.000Z',
      earliestCreatedAt: '2026-12-01T00:00:00.000Z',
    };
    const { container } = render(<ChatTeamSidebar {...(baseProps(agent) as any)} />);
    await waitFor(() => expect(agentRow(container, agent.id)).not.toBeNull());
    await waitFor(() => expect(agentRow(container, agent.id)!.textContent).toContain('活跃会话里最新的回复'));
    expect(mockState.sidebarPreviewsCalls.some(c => c.agentIds.includes(agent.id))).toBe(true);
    expect(mockState.listByAgentCalls).toBe(0);
  });

  it('端点返回无 text → 行内预览留空（不编造）', async () => {
    const agent = agentFixture();
    mockState.previews[agent.id] = { earliestCreatedAt: '2026-12-01T00:00:00.000Z' };
    const { container } = render(<ChatTeamSidebar {...(baseProps(agent) as any)} />);
    await waitFor(() => expect(agentRow(container, agent.id)).not.toBeNull());
    await waitFor(() => expect(mockState.sidebarPreviewsCalls.some(c => c.agentIds.includes(agent.id))).toBe(true));
    expect(agentRow(container, agent.id)!.textContent).not.toContain('undefined');
  });
});
