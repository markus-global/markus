/**
 * 「查看全部」弹窗的渲染守卫：
 *   · 每一行都来自传入的队列（不重判成员）；
 *   · tab 只做呈现层筛选（全部 / 待你处理 / 异常 / 未读消息），计数与行数一致；
 *   · 点行 = onOpenItem（与卡片同一个动作）；ESC = 关闭；
 *   · 优先级 chip 走 i18n 键（`common:priority.high`），不再把 `high` 原样印出来。
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { AttentionQueueModal } from './AttentionQueueModal.tsx';
import type { AttentionItem, AttentionKind } from '../lib/attentionQueue.ts';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key,
    }),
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

function renderModal(over: Partial<Parameters<typeof AttentionQueueModal>[0]> = {}) {
  const onClose = vi.fn();
  const onOpenItem = vi.fn();
  const utils = render(
    <AttentionQueueModal open items={items} now={Date.parse('2026-12-02T00:00:00.000Z')} onClose={onClose} onOpenItem={onOpenItem} {...over} />,
  );
  return { ...utils, onClose, onOpenItem };
}

describe('AttentionQueueModal', () => {
  it('renders nothing when closed', () => {
    const { container } = render(
      <AttentionQueueModal open={false} items={items} now={0} onClose={() => {}} onOpenItem={() => {}} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('lists every queue row and shows per-tab counts', () => {
    const { container } = renderModal();
    expect(container.querySelectorAll('[data-attention-row]').length).toBe(5);
    expect(container.querySelector('[data-attention-tab="all"]')!.textContent).toContain('5');
    expect(container.querySelector('[data-attention-tab="actionable"]')!.textContent).toContain('2');
    expect(container.querySelector('[data-attention-tab="issues"]')!.textContent).toContain('2');
    expect(container.querySelector('[data-attention-tab="messages"]')!.textContent).toContain('1');
    // 新的那一行带标记（新项置顶是 deriveInbox 的排序，这里只认 isNew 字段）。
    expect(container.querySelector('[data-attention-new="1"]')).not.toBeNull();
  });

  it('filters by tab without re-deriving membership', () => {
    const { container } = renderModal();
    fireEvent.click(container.querySelector('[data-attention-tab="issues"]')!);
    const rows = [...container.querySelectorAll('[data-attention-row]')].map(r => r.getAttribute('data-attention-row'));
    expect(rows).toEqual(['blocked_hold', 'task_failed']);
    fireEvent.click(container.querySelector('[data-attention-tab="messages"]')!);
    expect(container.querySelectorAll('[data-attention-row]').length).toBe(1);
  });

  it('shows the localized priority key, not the raw enum value', () => {
    renderModal();
    expect(screen.getByText('common:priority.high')).toBeTruthy();
  });

  it('shows the full title (no line clamp) in the modal row', () => {
    renderModal();
    const title = screen.getByText('title-new-approval');
    expect(title.className).not.toContain('line-clamp');
    expect(title.getAttribute('title')).toBe('title-new-approval');
  });

  it('clicking a row closes the modal then opens the item', () => {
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
});
