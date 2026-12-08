/**
 * W14 / RI-17 等价证据：AuditFacts 的**错误分支**必须渲染 InlineError + 重试，而不是回落空态。
 *
 * 为什么用组件级测试而不是只要源码断言：
 *   真机 8057 侧该页取数受 role 门禁 / 已有缓存影响，注入的 window.fetch 命中 0 次
 *   （见 t10-w14-round5-recheck-report.md「真机不可达证据链」）。reviewer 明确：
 *   「不许用『代码分支存在』当读数」——所以这里真的把页面渲染出来，读 DOM。
 *
 * 判据（任一为假即红）：
 *   1) 请求失败时出现 data-testid="audit-facts-error" 容器；
 *   2) 错误文案透出真实 message（不是被吞成空态）；
 *   3) 容器内有可点的重试按钮。
 */
import { describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';

vi.mock('../../api.ts', () => ({
  api: {
    tasks: { list: () => Promise.resolve({ tasks: [] }) },
    requirements: { list: () => Promise.resolve({ requirements: [] }) },
    agents: { list: () => Promise.resolve({ agents: [] }) },
    deliverables: { search: () => Promise.resolve({ results: [], total: 0 }) },
  },
  factsAudit: {
    // 这一句就是「后端故障」：必须被页面接住并呈现，不能被吞成「没有记录」。
    list: () => Promise.reject(new Error('W14 injected failure')),
  },
}));

import AuditFactsPage from '../AuditFacts.tsx';

const authUser = { id: 'human_test', name: 'tester', role: 'owner' } as never;

describe('AuditFacts 错误分支渲染（W14 / RI-17）', () => {
  it('取数失败 → 渲染错误容器 + 真实错误文案 + 重试按钮（不是空态）', async () => {
    const { container } = render(<AuditFactsPage role="owner" authUser={authUser} />);

    await waitFor(
      () => {
        expect(container.querySelector('[data-testid="audit-facts-error"]')).not.toBeNull();
      },
      { timeout: 3000 },
    );

    const box = container.querySelector('[data-testid="audit-facts-error"]')!;
    expect(box.textContent || '').toContain('W14 injected failure');
    const buttons = Array.from(box.querySelectorAll('button'));
    expect(buttons.length).toBeGreaterThan(0);
  });
});
