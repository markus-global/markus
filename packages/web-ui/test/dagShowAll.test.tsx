/**
 * 「查看所有」按钮的行为守卫（Owner 2026-12-23）。
 *
 * 用户报告的缺陷：DAG 聚焦一个需求后，**再点同一个节点只是重开弹窗**，图上没有
 * 任何一键回到「全部照常显示」的出口；手机有左上角浮动按钮，桌面没有。
 *
 * 规则（两条，一条是回归守卫）：
 *   ① 聚焦态（expandedNodeId ≠ null）⇒ 「查看所有」按钮必须出现，**不分桌面/手机**；
 *   ② 点击它 = 退出聚焦（onCollapseDAG）**且**清掉选中并关详情（onShowAll）——
 *      只清聚焦不清选中，弹窗还挂着，等于没修。
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { TaskInfo, RequirementInfo } from '../src/api.ts';

// happy-dom 的 WebSocket 会真连 :3000（api.ts 的事件流在模块加载时发起），
// 测试环境没有后端 —— 换成哑实现，吞掉 ECONNREFUSED 噪声。
class WebSocketStub {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((e: unknown) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  send() {}
  close() { this.readyState = 3; this.onclose?.(); }
}
vi.stubGlobal('WebSocket', WebSocketStub);

vi.mock('react-i18next', () => {
  const t = (key: string, second?: unknown, third?: unknown) => {
    const fallback = typeof second === 'string'
      ? second
      : ((second as { defaultValue?: string } | undefined)?.defaultValue ?? key);
    const opts = (typeof second === 'object' && second !== null ? second : third) as
      | Record<string, unknown>
      | undefined;
    return fallback.replace(/{{(\w+)}}/g, (_m, name: string) => String(opts?.[name] ?? ''));
  };
  return {
    useTranslation: () => ({ t, i18n: { language: 'zh-CN' } }),
    initReactI18next: { type: '3rdParty', init: () => {} },
  };
});

// happy-dom 没有 ResizeObserver：TaskDAG 的画布测高与主题订阅都用它。
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal('ResizeObserver', ResizeObserverStub);

import { TaskDAG } from '../src/components/TaskDAG.tsx';

const SHOW_ALL_LABEL = 'work:dag.showAll';

const req: RequirementInfo = {
  id: 'rq_a',
  title: '需求 A',
  description: '',
  status: 'in_progress',
  priority: 'medium',
  source: 'agent',
  createdBy: 'agt_x',
  taskIds: ['tsk_1'],
  createdAt: '2026-12-23T00:00:00Z',
  updatedAt: '2026-12-23T00:00:00Z',
} as unknown as RequirementInfo;

const task: TaskInfo = {
  id: 'tsk_1',
  title: '任务 1',
  description: '',
  status: 'in_progress',
  priority: 'medium',
  assignedAgentId: '',
  reviewerId: '',
  requirementId: 'rq_a',
} as unknown as TaskInfo;

function renderDag(
  props: {
    mobile?: boolean;
    focused?: boolean;
    onCollapseDAG?: () => void;
    onShowAll?: () => void;
  } = {},
) {
  const { mobile = false, focused = true, onCollapseDAG = vi.fn(), onShowAll = vi.fn() } = props;
  render(
    <TaskDAG
      tasks={[task]}
      requirements={[req]}
      agents={[]}
      users={[]}
      mobile={mobile}
      selectedReqId={req.id}
      defaultExpandedNodeId={focused ? `req-${req.id}` : undefined}
      onCollapseDAG={onCollapseDAG}
      onShowAll={onShowAll}
    />,
  );
  return { onCollapseDAG, onShowAll };
}

describe('「查看所有」按钮：聚焦态下桌面与手机都必须出现', () => {
  it('桌面聚焦态 → 出现（回归守卫：此前只在 mobile 渲染）', () => {
    renderDag({ mobile: false, focused: true });
    expect(screen.getByTitle(SHOW_ALL_LABEL)).toBeTruthy();
  });

  it('手机聚焦态 → 出现（原有行为不回归）', () => {
    renderDag({ mobile: true, focused: true });
    expect(screen.getByTitle(SHOW_ALL_LABEL)).toBeTruthy();
  });

  it('概览态（未聚焦）→ 不出现：没有东西可退出', () => {
    renderDag({ mobile: false, focused: false });
    expect(screen.queryByTitle(SHOW_ALL_LABEL)).toBeNull();
  });
});

describe('点击「查看所有」= 退出聚焦 + 清掉选中，两者缺一不可', () => {
  it('桌面：同时触发 onCollapseDAG 与 onShowAll', () => {
    const { onCollapseDAG, onShowAll } = renderDag({ mobile: false });
    fireEvent.click(screen.getByTitle(SHOW_ALL_LABEL));
    expect(onCollapseDAG).toHaveBeenCalledTimes(1);
    expect(onShowAll).toHaveBeenCalledTimes(1);
  });

  it('手机：同样两个回调都触发', () => {
    const { onCollapseDAG, onShowAll } = renderDag({ mobile: true });
    fireEvent.click(screen.getByTitle(SHOW_ALL_LABEL));
    expect(onCollapseDAG).toHaveBeenCalledTimes(1);
    expect(onShowAll).toHaveBeenCalledTimes(1);
  });
});