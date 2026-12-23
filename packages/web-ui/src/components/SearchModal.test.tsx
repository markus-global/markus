/**
 * 全局搜索弹窗（Cmd+P）的「聊天记录」分类守卫。
 *
 * 事故（2026-12-23，Owner 实测）：
 *  ① 弹窗里「聊天记录」排在最前（tab 第 2 个、team 页「全部」结果第 1 个 section），
 *     Owner 判定不合理——它应是最后一个 tab / 最后一个 section。
 *  ② 「全部」里能搜出聊天记录（服务端跨会话命中），切到「聊天记录」tab 却显示
 *     「没有找到相关结果」。根因：`flatItems` 的 messages 分支只统计 localMatches
 *     （当前会话已加载消息），忽略 results.messages（服务端命中）→ 纯服务端命中时
 *     flatItems 为空 → hasResults=false → 整个结果区被空态盖掉。
 *
 * 契约：
 *  1. 「聊天记录」是最后一个分类 tab。
 *  2. team 页「全部」视图里，聊天记录 section 排最后。
 *  3. 纯服务端命中（本地无命中）时，「聊天记录」tab 必须渲染出服务端结果。
 *  4. 本地命中 + 服务端命中并存时，tab 内本地在前、服务端在后，且都渲染。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';

const apiMocks = {
  agents: { list: vi.fn() },
  tasks: { list: vi.fn() },
  requirements: { list: vi.fn() },
  projects: { list: vi.fn() },
  deliverables: { search: vi.fn() },
  teams: { list: vi.fn() },
  messages: { search: vi.fn() },
  workflows: { list: vi.fn() },
};

vi.mock('../api', () => ({ api: apiMocks }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? _key,
  }),
}));
vi.mock('../hooks/useNativeBrowserOverlay.ts', () => ({ useNativeBrowserOverlay: () => {} }));
vi.mock('./Avatar.tsx', () => ({ Avatar: () => <div data-testid="avatar" /> }));

const navigateSpy = vi.fn();
vi.mock('../navBus.ts', () => ({ navBus: { navigate: (...args: unknown[]) => navigateSpy(...args) } }));

/** 模块级 _persisted* 状态会在用例间泄漏（query/category/results），每个用例拿全新模块。 */
let SearchModal: typeof import('./SearchModal.tsx').SearchModal;

const SERVER_HIT = {
  id: 'srv_1',
  senderName: '运行时工程师',
  sessionTitle: '事件流时序',
  text: '服务端跨会话命中的契约测试文本',
  createdAt: '',
};

function stubApi(messagesResult: unknown[] = []) {
  apiMocks.agents.list.mockResolvedValue({ agents: [] });
  apiMocks.tasks.list.mockResolvedValue({ tasks: [] });
  apiMocks.requirements.list.mockResolvedValue({ requirements: [] });
  apiMocks.projects.list.mockResolvedValue({ projects: [] });
  apiMocks.deliverables.search.mockResolvedValue({ results: [] });
  apiMocks.teams.list.mockResolvedValue({ teams: [] });
  apiMocks.workflows.list.mockResolvedValue({ workflows: [] });
  apiMocks.messages.search.mockResolvedValue({ results: messagesResult });
}

async function typeQuery(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
  // 400ms 防抖 + Promise.allSettled 落定。
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
}

function tabbar(): HTMLElement {
  const allBtn = screen.getByRole('button', { name: '全部' });
  return allBtn.parentElement as HTMLElement;
}

function tabLabels(): string[] {
  return within(tabbar()).getAllByRole('button').map(b => b.textContent as string);
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.resetModules();
  ({ SearchModal } = await import('./SearchModal.tsx'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('SearchModal 聊天记录分类', () => {
  it('「聊天记录」是最后一个分类 tab', () => {
    stubApi();
    render(<SearchModal onClose={() => {}} currentPage="team" />);
    const labels = tabLabels();
    expect(labels[labels.length - 1]).toBe('聊天记录');
    expect(labels[0]).toBe('全部');
  });

  it('team 页「全部」视图里聊天记录 section 排最后', async () => {
    stubApi([SERVER_HIT]);
    apiMocks.agents.list.mockResolvedValue({
      // doSearch 按 name/role 含关键词过滤 agent——名字必须带「契约」才会出现在结果里。
      agents: [{ id: 'a1', name: '契约智能体', role: 'runtime', status: 'idle' }],
    });
    render(<SearchModal onClose={() => {}} currentPage="team" />);
    await typeQuery(screen.getByPlaceholderText(/搜索|search/i), '契约');
    const headings = screen.getAllByRole('heading').map(h => h.textContent);
    expect(headings).toContain('智能体');
    expect(headings).toContain('聊天记录');
    expect(headings.indexOf('聊天记录')).toBe(headings.length - 1);
  });

  it('纯服务端命中时，「聊天记录」tab 不再显示空态', async () => {
    stubApi([SERVER_HIT]);
    render(
      <SearchModal
        onClose={() => {}}
        currentPage="team"
        messages={[]}
        onMessageJump={vi.fn()}
        onLocalJump={vi.fn()}
      />,
    );
    await typeQuery(screen.getByPlaceholderText(/搜索|search/i), '契约');
    fireEvent.click(screen.getByRole('button', { name: '聊天记录' }));
    expect(screen.queryByText('没有找到相关结果')).toBeNull();
    expect(screen.getByText(SERVER_HIT.text)).toBeTruthy();
    expect(screen.getByText(/运行时工程师 · 事件流时序/)).toBeTruthy();
  });

  it('本地命中在前、服务端命中在后，两者都渲染', async () => {
    stubApi([SERVER_HIT]);
    const localMessages = [
      { id: 'loc_1', text: '本地已加载消息里的契约关键词' },
    ];
    render(
      <SearchModal
        onClose={() => {}}
        currentPage="team"
        messages={localMessages}
        onMessageJump={vi.fn()}
        onLocalJump={vi.fn()}
        sessionTitle="当前会话"
      />,
    );
    await typeQuery(screen.getByPlaceholderText(/搜索|search/i), '契约');
    fireEvent.click(screen.getByRole('button', { name: '聊天记录' }));
    const localRow = screen.getByText('本地已加载消息里的契约关键词');
    const serverRow = screen.getByText(SERVER_HIT.text);
    // DOM 顺序：本地命中排在服务端命中之前。
    expect(
      localRow.compareDocumentPosition(serverRow) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByText(/当前会话/)).toBeTruthy();
  });
});