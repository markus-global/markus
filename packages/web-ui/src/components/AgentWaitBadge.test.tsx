/**
 * R9-3 · DOM 级取证：默认界面必须回答「在等什么、最迟什么时候回来」，
 * 无截止时间的等待必须显式标红为「无限期等待」，且默认**不露出订阅 id**。
 *
 * 断言用 `data-*` 结构事实（`data-agent-wait` / `data-wait-expires-at`），
 * 不用文案字面量 —— 否则测试会成为第二作者，文案一改就假红。
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import React from 'react';
import { fireEvent, render } from '@testing-library/react';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { AgentWaitBadge } from './AgentWaitBadge.tsx';
import { AgentWaitPanel } from './AgentWaitPanel.tsx';
import type { AgentWaitRecord, AgentWaitSummary } from '../api.ts';
import zhCommon from '../locales/zh-CN/common.json';

beforeAll(async () => {
  await i18next.use(initReactI18next).init({
    lng: 'zh-CN',
    fallbackLng: 'zh-CN',
    defaultNS: 'common',
    ns: ['common'],
    resources: { 'zh-CN': { common: zhCommon } },
    interpolation: { escapeValue: false },
  });
});

function wait(over: Partial<AgentWaitSummary> = {}): AgentWaitSummary {
  return {
    condition: { sourceType: 'task_status_update' },
    expiresAt: '2026-12-04T20:00:00.000Z',
    unbounded: false,
    since: '2026-12-04T12:00:00.000Z',
    supersededCount: 0,
    note: '等审批结果',
    ...over,
  };
}

function record(over: Partial<AgentWaitRecord> = {}): AgentWaitRecord {
  return {
    id: 'sub_mx44f0x2_2',
    condition: { sourceType: 'human_chat' },
    since: '2026-12-04T12:00:00.000Z',
    expiresAt: '2026-12-04T20:00:00.000Z',
    unbounded: false,
    once: true,
    note: '等审批结果',
    ...over,
  };
}

describe('AgentWaitBadge — 一眼层（信息按钮）', () => {
  it('有截止时间：按钮本身不带长文案，信息在悬停提示里，点击回调被调用', () => {
    const onClick = vi.fn();
    const { container } = render(<AgentWaitBadge wait={wait()} onClick={onClick} />);
    const el = container.querySelector('[data-agent-wait]')!;
    expect(el.tagName).toBe('BUTTON');
    expect(el.getAttribute('data-agent-wait')).toBe('bounded');
    expect(el.getAttribute('data-wait-expires-at')).toBe('2026-12-04T20:00:00.000Z');
    expect(el.getAttribute('data-wait-has-note')).toBe('true');
    // 悬停提示 = 同一句「在等什么 · 最迟何时」，但它不进 header 的可见文本。
    const tip = el.getAttribute('title');
    expect(tip).toBeTruthy();
    expect(el.getAttribute('aria-label')).toBe(tip);
    expect((el.textContent || '').trim()).toBe('');
    fireEvent.click(el);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('无截止时间：标红，且不显示任何假的时间点', () => {
    const { container } = render(<AgentWaitBadge wait={wait({ expiresAt: null, unbounded: true })} />);
    const el = container.querySelector('[data-agent-wait]')!;
    expect(el.getAttribute('data-agent-wait')).toBe('unbounded');
    expect(el.getAttribute('data-wait-expires-at')).toBe('');
    expect(el.className).toContain('red');
    expect(el.getAttribute('title')).toBeTruthy();
  });

  it('不在等待 → 什么都不渲染（不能给空闲 agent 编一条等待）', () => {
    const { container } = render(<AgentWaitBadge wait={null} />);
    expect(container.querySelector('[data-agent-wait]')).toBeNull();
    expect(container.textContent).toBe('');
  });

  it('Owner 12-22：human_chat 有截止 = 默认待命废话 → 徽标隐藏', () => {
    const { container } = render(<AgentWaitBadge wait={wait({ condition: { sourceType: 'human_chat' } })} />);
    expect(container.querySelector('[data-agent-wait]')).toBeNull();
  });

  it('human_chat 但无限期 → 仍渲染（响亮契约不降级）', () => {
    const { container } = render(
      <AgentWaitBadge wait={wait({ condition: { sourceType: 'human_chat' }, expiresAt: null, unbounded: true })} />,
    );
    expect(container.querySelector('[data-agent-wait]')!.getAttribute('data-agent-wait')).toBe('unbounded');
  });
});

describe('AgentWaitPanel — 展开层 + 原始层', () => {
  it('展开层给出原因/条件/最迟时间/升级路径，同源取自后端 deadline', () => {
    const { container } = render(<AgentWaitPanel wait={wait()} records={[record()]} />);
    const panel = container.querySelector('[data-agent-wait-panel]')!;
    expect(panel.getAttribute('data-agent-wait-panel')).toBe('bounded');
    expect(panel.querySelector('[data-wait-field="what"]')!.textContent).toContain('等审批结果');
    // The condition is one named mailbox type — its own copy, interpolated with the
    // backend's `sourceType`. ("任意新消息" is gone with the deleted catch-all variant:
    // its locale key `conditionMailboxAny` no longer exists.)
    expect(panel.querySelector('[data-wait-field="condition"]')!.textContent).toContain('任务状态变化');
    expect(panel.querySelector('[data-wait-field="deadline"]')!.textContent).not.toBe('');
    expect(panel.querySelector('[data-wait-field="escalation"]')!.textContent).not.toBe('');
  });

  it('证伪：把后端 deadline 改坏，界面读数随之变化（不是硬编码/第二套判据）', () => {
    const a = render(<AgentWaitPanel wait={wait()} records={[record()]} />);
    const b = render(
      <AgentWaitPanel
        wait={wait({ expiresAt: '2026-12-07T09:15:00.000Z' })}
        records={[record({ expiresAt: '2026-12-07T09:15:00.000Z' })]}
      />,
    );
    const da = a.container.querySelector('[data-wait-field="deadline"]')!.textContent;
    const db = b.container.querySelector('[data-wait-field="deadline"]')!.textContent;
    expect(da).not.toBe(db);
  });

  it('Owner 12-22：human_chat 有截止的面板整体隐藏；未知源回退原始插值', () => {
    const hidden = render(<AgentWaitPanel wait={wait({ condition: { sourceType: 'human_chat' } })} records={[record()]} />);
    expect(hidden.container.querySelector('[data-agent-wait-panel]')).toBeNull();
    const shown = render(
      <AgentWaitPanel wait={wait({ condition: { sourceType: 'weird_type' } })} records={[record({ condition: { sourceType: 'weird_type' } })]} />,
    );
    expect(shown.container.querySelector('[data-wait-field="condition"]')!.textContent).toContain('weird_type');
  });

  it('原始层列出订阅记录，但默认界面不出现订阅 id', () => {
    const { container } = render(
      <AgentWaitPanel wait={wait()} records={[record(), record({ id: 'sub_other_9', note: '旧等待' })]} />,
    );
    const raw = container.querySelector('[data-wait-raw]')!;
    expect(raw).not.toBeNull();
    expect(container.querySelectorAll('[data-wait-record]').length).toBe(2);
    // 结构事实：id 从未进入 DOM
    expect(container.innerHTML).not.toContain('sub_mx44f0x2_2');
    expect(container.innerHTML).not.toContain('sub_other_9');
  });

  it('无截止时间：面板标红且升级路径说明「不会自动唤醒」', () => {
    const { container } = render(
      <AgentWaitPanel
        wait={wait({ expiresAt: null, unbounded: true })}
        records={[record({ expiresAt: null, unbounded: true })]}
      />,
    );
    const panel = container.querySelector('[data-agent-wait-panel]')!;
    expect(panel.getAttribute('data-agent-wait-panel')).toBe('unbounded');
    expect(panel.textContent).toContain('无截止时间');
    expect(panel.className).toContain('red');
  });
});
