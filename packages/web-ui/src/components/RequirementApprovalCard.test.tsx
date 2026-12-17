/**
 * 聊天气泡底部的需求卡片（RequirementApprovalCard）—— 必须按**真实需求状态**渲染动作。
 *
 * 事故（Owner 2026-12-17 实测）：需求在 `review`（评审中）时，卡片仍画成「待审批」并给出
 * 批准 / 拒绝按钮。根因：`REQ_STATUS_TO_CARD_STATE` 漏了 `review` / `blocked` / `failed`，
 * 兜底 `?? 'pending'` 把未知状态当成了待审批（点批准后端也 400：approveRequirement 只认 pending）。
 *
 * 这里钉住四件事：
 *   ① 只有 `pending` 才有 批准 / 拒绝；
 *   ② `review` 给的是「通过评审 / 退回修改」，分别调 updateStatus('completed') / updateStatus('in_progress')；
 *   ③ 表外状态（遗留 pending_review / approved 等）与拉取失败 → `unknown`（无动作按钮），绝不回退 pending；
 *   ④ WS 状态变化后按钮跟着换。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import i18n from '../i18n/index.ts';

const INFO = { requirementId: 'req_1234abcd', title: '把登录页改成暗色' };

const reqGet = vi.fn();
const reqApprove = vi.fn();
const reqReject = vi.fn();
const reqUpdateStatus = vi.fn();
const wsHandlers = new Map<string, (e: { payload: Record<string, unknown> }) => void>();

vi.mock('../api.ts', () => ({
  api: {
    requirements: {
      get: (...a: unknown[]) => reqGet(...a),
      approve: (...a: unknown[]) => reqApprove(...a),
      reject: (...a: unknown[]) => reqReject(...a),
      updateStatus: (...a: unknown[]) => reqUpdateStatus(...a),
    },
  },
  wsClient: {
    on: (evt: string, fn: (e: { payload: Record<string, unknown> }) => void) => {
      wsHandlers.set(evt, fn);
      return () => { wsHandlers.delete(evt); };
    },
  },
}));

import { RequirementApprovalCard } from './ExecutionTimeline.tsx';

const req = (status: string) => ({ requirement: { id: INFO.requirementId, status, title: INFO.title } });
const t = (key: string) => i18n.t(`common:${key}`);

const approveBtn = () => screen.queryByRole('button', { name: t('approve') });
const rejectBtn = () => screen.queryByRole('button', { name: t('reject') });
const reviewBox = () => document.querySelector('[data-req-review-actions]');

async function renderWith(status: string) {
  reqGet.mockReset();
  reqGet.mockResolvedValue(req(status));
  const view = render(<RequirementApprovalCard info={INFO} />);
  await waitFor(() => expect(reqGet).toHaveBeenCalledWith(INFO.requirementId));
  // 等 fetch 的 then 落地（状态标签出现 / 动作区出现）
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
  return view;
}

describe('RequirementApprovalCard — 需求卡片按真实状态渲染', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    reqGet.mockReset();
    reqApprove.mockReset();
    reqReject.mockReset();
    reqUpdateStatus.mockReset();
    wsHandlers.clear();
  });

  it('pending：只有它显示「批准 / 拒绝」', async () => {
    await renderWith('pending');
    expect(approveBtn()).not.toBeNull();
    expect(rejectBtn()).not.toBeNull();
    expect(reviewBox()).toBeNull();
  });

  it('review（评审中）：给「通过评审 / 退回修改」，不再出现批准 / 拒绝', async () => {
    await renderWith('review');
    expect(reviewBox()).not.toBeNull();
    expect(screen.getByRole('button', { name: t('execution.card.reviewAccept') })).toBeTruthy();
    expect(screen.getByRole('button', { name: t('execution.card.reviewSendBack') })).toBeTruthy();
    expect(approveBtn()).toBeNull();
    expect(rejectBtn()).toBeNull();
    // 状态标签是「评审中」
    expect(screen.getByText(t('execution.card.inReview'))).toBeTruthy();
  });

  it('评审态 · 通过评审：确认后调用 updateStatus(completed)，动作区消失', async () => {
    reqUpdateStatus.mockResolvedValue(req('completed'));
    await renderWith('review');

    fireEvent.click(screen.getByRole('button', { name: t('execution.card.reviewAccept') }));
    const confirmBtn = document.querySelector('[data-confirm-button]') as HTMLButtonElement;
    expect(confirmBtn).not.toBeNull();
    await act(async () => { fireEvent.click(confirmBtn); });

    expect(reqUpdateStatus).toHaveBeenCalledWith(INFO.requirementId, 'completed');
    expect(reqApprove).not.toHaveBeenCalled();
    await waitFor(() => expect(reviewBox()).toBeNull());
    expect(screen.getByText(t('execution.card.completed'))).toBeTruthy();
  });

  it('评审态 · 退回修改：确认后调用 updateStatus(in_progress)，交回执行者', async () => {
    reqUpdateStatus.mockResolvedValue(req('in_progress'));
    await renderWith('review');

    fireEvent.click(screen.getByRole('button', { name: t('execution.card.reviewSendBack') }));
    const confirmBtn = document.querySelector('[data-confirm-button]') as HTMLButtonElement;
    await act(async () => { fireEvent.click(confirmBtn); });

    expect(reqUpdateStatus).toHaveBeenCalledWith(INFO.requirementId, 'in_progress');
    await waitFor(() => expect(reviewBox()).toBeNull());
    expect(screen.getByText(t('execution.card.inProgress'))).toBeTruthy();
  });

  it.each(['in_progress', 'blocked', 'failed', 'completed', 'rejected', 'cancelled', 'archived'])(
    '%s：无任何动作按钮（不能借 pending 的批准/拒绝）',
    async (status) => {
      await renderWith(status);
      expect(approveBtn()).toBeNull();
      expect(rejectBtn()).toBeNull();
      expect(reviewBox()).toBeNull();
    },
  );

  it('表外状态（遗留 pending_review / approved）→ unknown：无动作按钮，不伪装成待审批', async () => {
    await renderWith('approved');
    expect(approveBtn()).toBeNull();
    expect(rejectBtn()).toBeNull();
    expect(reviewBox()).toBeNull();
    expect(screen.getByText('approved')).toBeTruthy();
  });

  it('拉取状态失败 → unknown：无动作按钮（绝不回退成 pending）', async () => {
    reqGet.mockReset();
    reqGet.mockRejectedValue(new Error('network down'));
    render(<RequirementApprovalCard info={INFO} />);
    await waitFor(() => expect(reqGet).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    expect(approveBtn()).toBeNull();
    expect(rejectBtn()).toBeNull();
    expect(reviewBox()).toBeNull();
  });

  it('WS 状态变化：pending → review 时按钮随之切换', async () => {
    await renderWith('pending');
    expect(approveBtn()).not.toBeNull();

    const handler = wsHandlers.get('requirement:updated');
    expect(handler).toBeTruthy();
    await act(async () => {
      handler!({ payload: { id: INFO.requirementId, status: 'review' } });
    });

    expect(approveBtn()).toBeNull();
    expect(rejectBtn()).toBeNull();
    expect(reviewBox()).not.toBeNull();
    expect(screen.getByRole('button', { name: t('execution.card.reviewAccept') })).toBeTruthy();
  });
});
