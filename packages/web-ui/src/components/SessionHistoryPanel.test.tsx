/**
 * #597 — 1:1 会话历史面板的「删除会话」交互。
 *
 * 面板从 Team.tsx 抽出（内联 JSX 曾是 2200 行文件里唯一无法单测的交互块）。
 * 这里钉住：
 *   1. 每个会话行（含主会话）hover 时有删除入口；
 *   2. 点删除 → 确认弹窗（说明历史将被移除）→ confirm 才回调 onDeleteSession；
 *   3. cancel / backdrop 关闭弹窗且不回调；
 *   4. 重命名与 load more 行为在抽取后保持不变；
 *   5. 接线守卫：Team.tsx 经 handleDeleteSession 调 `api.sessions.delete`，
 *      失败路径走 error toast（`page.sessionDeleteFailed` + 'error'）。
 */
import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SessionHistoryPanel } from './SessionHistoryPanel.tsx';
import type { ChatSessionInfo } from '../api.ts';

// react-i18next 的 Provider 不在这个测试里（面板直接消费全局 i18n 实例）——
// 与 CommentInput / SearchModal 等组件测试同一口径：mock 掉 hook。
// 注意：mock 工厂里**不得** import i18n/index.ts —— 它会拉起整个 locales 字典，
// 与 @testing-library 的 happy-dom 环境叠加后 worker 挂起（实测 300s 超时）。
// 这里用「key 即文案」的轻量 mock，断言只关心 key 与插值。
vi.mock('react-i18next', () => ({
  useTranslation: (_ns?: string | string[]) => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      let out = key;
      if (opts && typeof opts === 'object') {
        for (const [k, v] of Object.entries(opts)) out += `:${k}=${String(v)}`;
      }
      return out;
    },
  }),
}));

function session(id: string, over: Partial<ChatSessionInfo> = {}): ChatSessionInfo {
  return {
    id,
    agentId: 'agt_1',
    userId: null,
    title: `Session ${id}`,
    isMain: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    lastMessageAt: '2026-12-27T10:00:00.000Z',
    ...over,
  };
}

function baseProps(over: Partial<React.ComponentProps<typeof SessionHistoryPanel>> = {}) {
  return {
    panelRef: { current: null } as React.RefObject<HTMLDivElement | null>,
    sessions: [session('cs_main', { isMain: true }), session('cs_b')],
    sessionsLoading: false,
    sessionsHasMore: false,
    sessionsLoadingMore: false,
    sessionsTotal: 2,
    renamingSessionId: null,
    renamingDraft: '',
    activeSessionId: 'cs_main',
    onClose: () => {},
    onSelectSession: () => {},
    onStartRename: () => {},
    onSubmitRename: () => {},
    onCancelRename: () => {},
    onRenameDraftChange: () => {},
    onLoadMore: () => {},
    onDeleteSession: () => {},
    ...over,
  };
}

const row = (container: HTMLElement, id: string) =>
  container.querySelector(`[data-session-row-id="${id}"]`) as HTMLElement | null;

describe('SessionHistoryPanel — 1:1 会话删除入口（#597）', () => {

  it('每个会话行（含主会话）都有删除入口', () => {
    const { container } = render(<SessionHistoryPanel {...baseProps()} />);
    for (const id of ['cs_main', 'cs_b']) {
      const r = row(container, id);
      expect(r, `row ${r ? 'exists' : 'missing'}: ${id}`).not.toBeNull();
      expect(r!.querySelector('[data-session-delete]')).not.toBeNull();
    }
  });

  it('点删除 → 确认弹窗说明历史将被移除 → confirm 回调 onDeleteSession', async () => {
    const onDeleteSession = vi.fn();
    const { container } = render(<SessionHistoryPanel {...baseProps({ onDeleteSession })} />);
    fireEvent.click(row(container, 'cs_b')!.querySelector('[data-session-delete]')!);
    const dialog = await waitFor(() => {
      const d = document.querySelector('[role="dialog"]') as HTMLElement | null;
      expect(d).not.toBeNull();
      return d!;
    });
    // 弹窗文案带会话标题，说明确认删除（key 即文案 + 插值：title=session cs_b）
    expect(dialog.textContent).toContain('Session cs_b');
    expect(dialog.textContent).toContain('modals.deleteSession.message');
    expect(dialog.textContent).toContain('title=Session cs_b');
    const confirmBtn = Array.from(dialog.querySelectorAll('button')).find(b =>
      (b.textContent ?? '').trim().toLowerCase() === 'modals.deletesession.confirm',
    ) as HTMLButtonElement;
    expect(confirmBtn).toBeTruthy();
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(onDeleteSession).toHaveBeenCalledTimes(1));
    expect(onDeleteSession.mock.calls[0]![0].id).toBe('cs_b');
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  });

  it('cancel 关闭弹窗且不回调', async () => {
    const onDeleteSession = vi.fn();
    const onCancelRename = vi.fn();
    const { container } = render(
      <SessionHistoryPanel {...baseProps({ onDeleteSession, onCancelRename })} />,
    );
    fireEvent.click(row(container, 'cs_b')!.querySelector('[data-session-delete]')!);
    const dialog = await waitFor(() => document.querySelector('[role="dialog"]') as HTMLElement);
    const cancelBtn = Array.from(dialog.querySelectorAll('button')).find(b =>
      (b.textContent ?? '').trim().toLowerCase() === 'cancel',
    ) as HTMLButtonElement;
    expect(cancelBtn).toBeTruthy();
    expect(cancelBtn).toBeTruthy();
    fireEvent.click(cancelBtn);
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    expect(onDeleteSession).not.toHaveBeenCalled();
  });

  it('重命名与 load more 抽取后行为不变', async () => {
    const onStartRename = vi.fn();
    const onLoadMore = vi.fn();
    const { container } = render(
      <SessionHistoryPanel
        {...baseProps({
          onStartRename,
          onLoadMore,
          sessionsHasMore: true,
          sessionsTotal: 9,
        })}
      />,
    );
    fireEvent.click(row(container, 'cs_b')!.querySelector('[data-session-rename]')!);
    expect(onStartRename).toHaveBeenCalledTimes(1);
    expect(onStartRename.mock.calls[0]![0].id).toBe('cs_b');
    const loadMore = container.querySelector('[data-sessions-load-more]') as HTMLButtonElement;
    expect(loadMore).toBeTruthy();
    fireEvent.click(loadMore);
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });
});

describe('接线守卫 — Team.tsx 的删除路径', () => {
  const teamSrc = readFileSync(join(__dirname, '..', 'pages', 'Team.tsx'), 'utf8');

  it('Team.tsx 挂载 SessionHistoryPanel 并把删除接到 handleDeleteSession', () => {
    expect(teamSrc).toContain("import { SessionHistoryPanel }");
    expect(teamSrc).toContain('onDeleteSession={handleDeleteSession}');
  });

  it('handleDeleteSession 调 api.sessions.delete，失败走 error toast', () => {
    expect(teamSrc).toContain('api.sessions.delete(');
    expect(teamSrc).toContain("t('page.sessionDeleteFailed'");
    // 失败 toast 必须是 error 形态（与成功 toast 区分）
    const failIdx = teamSrc.indexOf("t('page.sessionDeleteFailed'");
    const window = teamSrc.slice(failIdx, failIdx + 200);
    expect(window).toContain("'error'");
  });

  it('删除成功后无整页刷新：走本地 plan + 状态更新（不 reload 页面）', () => {
    expect(teamSrc).toContain('planSessionDeletion(');
    // 游标必须随 plan 落 state：列表缩水后不回退游标，下次 load more 会吞行
    expect(teamSrc).toContain('setSessionsPage(plan.nextSessionsPage)');
  });
});