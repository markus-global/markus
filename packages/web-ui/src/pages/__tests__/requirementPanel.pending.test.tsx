/**
 * 需求详情页「在等谁裁决」的最小守卫。
 *
 * 事故背景（2026-12-13）：面板把「等待受理人裁决」的提示只挂在
 * `needsReview = req.source === 'agent' && req.status === 'pending'` 这一支上——
 * 也就是「agent 提的、待批准的需求」。真正在等裁决的 **`review`** 状态
 * （交付已提交、等受理人裁定）页面上什么提示都没有：只有一个状态徽标，
 * 读不出「闸门在谁手里」。
 *
 * 钉死：`review` 状态必须有人称，说明在等谁。
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import enWork from '../../locales/en/work.json';
import enCommon from '../../locales/en/common.json';
import { RequirementDetailPanel } from '../Work.tsx';

beforeAll(async () => {
  // 面板挂载时会自己拉里程碑；这里只需要它不要真发网络请求。
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ milestones: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })));
  await i18next.use(initReactI18next).init({
    lng: 'en',
    fallbackLng: 'en',
    ns: ['work', 'common'],
    defaultNS: 'work',
    resources: { en: { work: enWork, common: enCommon } },
    interpolation: { escapeValue: false },
  });
});

const now = '2026-12-13T09:00:00.000Z';
const req = {
  id: 'req_1',
  title: 'T',
  description: 'D',
  status: 'review',
  priority: 'high',
  source: 'human',
  createdBy: 'user_owner',
  approvedBy: 'user_owner',
  taskIds: [] as string[],
  createdAt: now,
  updatedAt: now,
};

describe('RequirementDetailPanel — review 状态的人称', () => {
  it('review 状态说清在等谁裁决（没有动作按钮也要有人称）', () => {
    render(
      <RequirementDetailPanel
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        req={req as any}
        agents={[]}
        projects={[]}
        allTasks={[]}
        users={[{ id: 'user_owner', name: 'Jason Carter', role: 'owner' as const, orgId: 'org_1' }]}
        onClose={() => {}}
        onApprove={() => {}}
        onReject={() => {}}
        onCancel={() => {}}
        onStatusChange={() => {}}
        onRefresh={() => {}}
      />,
    );
    expect(screen.getByText(/Waiting for Jason Carter to adjudicate/i)).toBeTruthy();
  });
});
