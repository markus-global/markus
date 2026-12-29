/**
 * 统一「关注」弹窗（待办 + 历史 一个壳）的渲染守卫：
 *   · 入口决定默认 tab（initialTab）：todo = 查看全部；history = 历史按钮 / 通知点击
 *   · 待办 tab：完整队列 + 呈现层分类筛选，不重判成员
 *   · 历史 tab：复用 HistoryPanel（激活时才取数 —— 从「待办」入口进来不额外请求）
 *   · 点行 = onOpenItem；ESC / 遮罩 / X = 关闭；优先级 chip 走 i18n 键
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { AttentionCenterModal, type AttentionCenterSection } from './AttentionCenterModal.tsx';
import type { AttentionItem, AttentionKind } from '../lib/attentionQueue.ts';
import { api } from '../api.ts';

// `t` 必须是**稳定引用**：HistoryPanel 的 `loadPage` 以 `t` 为依赖，若每次渲染都换
// 新的 `t`，effect 会无限重跑（测试进程挂死）。真实 i18next 的 t 也是稳定的。
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  const t = (key: string) => key; // 工厂里只建一次 → 恒同一引用
  return {
    ...actual,
    useTranslation: () => ({ t }),
  };
});

const item = (id: string, kind: AttentionKind, over: Partial<AttentionItem> = {}): AttentionItem => ({
  id,
  kind,
  title: `title-${id}`,
  priority: 'none',
  waitingSince: '2026-12-01T00:00:00.000Z',
  waitingBasis: 'requested',
  target: { page: 'WORK', params: {} },
  isNew: false,
  ...over,
});

const items: AttentionItem[] = [
  item('new-approval', 'approval_request', { priority: 'high', isNew: true }),
  item('old-req', 'requirement_approval'),
  item('blocked', 'blocked_hold'),
  item('failed', 'task_failed'),
  item('msg', 'unread_message'),
];

let notifSpy: ReturnType<typeof vi.spyOn>;
let approvalSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  cleanup();
  vi.restoreAllMocks();
  notifSpy = vi.spyOn(api.notifications, 'list').mockResolvedValue({ notifications: [], totalCount: 0, unreadCount: 0 } as never);
  approvalSpy = vi.spyOn(api.approvals, 'list').mockResolvedValue({ approvals: [] } as never);
});

function renderModal(over: Partial<Parameters<typeof AttentionCenterModal>[0]> = {}) {
  const onClose = vi.fn();
  const onOpenItem = vi.fn();
  const props: Parameters<typeof AttentionCenterModal>[0] = {
    open: true,
    initialTab: 'todo' as AttentionCenterSection,
    items,
    now: Date.parse('2026-12-02T00:00:00.000Z'),
    onClose,
    onOpenItem,
    userId: 'u1',
    ...over,
  };
  const utils = render(<AttentionCenterModal {...props} />);
  return { ...utils, onClose, onOpenItem, props };
}

describe('AttentionCenterModal', () => {
  it('renders nothing when closed', () => {
    const { container } = render(
      <AttentionCenterModal open={false} initialTab="todo" items={items} now={0} onClose={() => {}} onOpenItem={() => {}} userId="u1" />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('opens on the todo tab from the "view all" entry and does NOT fetch history', async () => {
    const { container } = renderModal({ initialTab: 'todo' });
    expect(container.querySelector('[data-attention-center-modal]')).not.toBeNull();
    expect(container.querySelector('[data-center-tab="todo"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-attention-tab="all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-attention-row]').length).toBe(5);
    expect(container.querySelector('[data-history-panel]')?.className).toContain('hidden');
    expect(notifSpy).not.toHaveBeenCalled();
    expect(approvalSpy).not.toHaveBeenCalled();
  });

  it('opens on the history tab from the history entry and fetches on activation', async () => {
    const { container } = renderModal({ initialTab: 'history' });
    expect(container.querySelector('[data-center-tab="history"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-history-panel]')?.className).not.toContain('hidden');
    await waitFor(() => expect(notifSpy).toHaveBeenCalledWith('u1', false, { limit: 15, offset: 0 }));
    expect(approvalSpy).toHaveBeenCalled();
  });

  it('switching to history tab activates the panel and loads it', async () => {
    const { container } = renderModal({ initialTab: 'todo' });
    expect(notifSpy).not.toHaveBeenCalled();
    fireEvent.click(container.querySelector('[data-center-tab="history"]')!);
    expect(container.querySelector('[data-history-panel]')?.className).not.toContain('hidden');
    await waitFor(() => expect(notifSpy).toHaveBeenCalledTimes(1));
    // 切回待办：待办行还在
    fireEvent.click(container.querySelector('[data-center-tab="todo"]')!);
    expect(container.querySelectorAll('[data-attention-row]').length).toBe(5);
  });

  it('filters todo rows by presentation tab without re-deriving membership', () => {
    const { container } = renderModal();
    fireEvent.click(container.querySelector('[data-attention-tab="issues"]')!);
    const rows = [...container.querySelectorAll('[data-attention-row]')].map(r => r.getAttribute('data-attention-row'));
    expect(rows).toEqual(['blocked_hold', 'task_failed']);
    expect(container.querySelector('[data-attention-tab="actionable"]')!.textContent).toContain('2');
    expect(container.querySelector('[data-attention-tab="messages"]')!.textContent).toContain('1');
  });

  it('shows the localized priority key, not the raw enum value', () => {
    renderModal();
    expect(screen.getByText('common:priority.high')).toBeTruthy();
  });

  it('shows the full title (no line clamp) in a todo row', () => {
    renderModal();
    const title = screen.getByText('title-new-approval');
    expect(title.className).not.toContain('line-clamp');
    expect(title.getAttribute('title')).toBe('title-new-approval');
  });

  it('clicking a todo row closes the modal then opens the item', () => {
    const { onClose, onOpenItem } = renderModal();
    fireEvent.click(screen.getByText('title-new-approval').closest('button')!);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenItem).toHaveBeenCalledWith(items[0]);
  });

  it('Escape closes the modal', () => {
    const { onClose } = renderModal();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('re-opening with a different entry switches the default tab', () => {
    const { container, rerender, props } = renderModal({ initialTab: 'todo' });
    expect(container.querySelector('[data-center-tab="todo"]')?.getAttribute('aria-pressed')).toBe('true');
    rerender(<AttentionCenterModal {...props} open={false} />);
    rerender(<AttentionCenterModal {...props} open initialTab="history" />);
    expect(container.querySelector('[data-center-tab="history"]')?.getAttribute('aria-pressed')).toBe('true');
  });
});
