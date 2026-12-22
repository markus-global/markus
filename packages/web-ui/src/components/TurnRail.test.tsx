import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { TurnRail } from './TurnRail.tsx';
import { buildChatTurns } from '../lib/chatTurns.ts';

const turnMessages = [
  { id: 'u1', sender: 'user', text: '第一个问题' },
  { id: 'a1', sender: 'agent', text: '第一个回答' },
  { id: 'u2', sender: 'user', text: '第二个问题' },
  { id: 'a2', sender: 'agent', text: '第二个回答的内容很长很长' },
  { id: 'u3', sender: 'user', text: '第三个问题' },
  { id: 'a3', sender: 'agent', text: '第三个回答' },
];

describe('TurnRail —— 轮次导航轨', () => {
  it('少于两轮不渲染轨道', () => {
    const turns = buildChatTurns(turnMessages.slice(0, 2));
    const { container } = render(
      <TurnRail turns={turns} activeIndex={0} onSelect={() => {}} labelFor={(n) => `第 ${n} 轮`} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('每轮一个刻度，当前轮次带 aria-current', () => {
    const turns = buildChatTurns(turnMessages);
    const { container } = render(
      <TurnRail turns={turns} activeIndex={1} onSelect={() => {}} labelFor={(n) => `第 ${n} 轮`} />,
    );
    const ticks = container.querySelectorAll('[data-turn-tick]');
    expect(ticks.length).toBe(3);
    expect(ticks[1]!.getAttribute('aria-current')).toBe('true');
    expect(ticks[0]!.getAttribute('aria-current')).toBeNull();
    expect(ticks[2]!.getAttribute('aria-label')).toBe('第 3 轮');
  });

  it('点击刻度触发 onSelect（带上该轮数据）', () => {
    const turns = buildChatTurns(turnMessages);
    const onSelect = vi.fn();
    const { container } = render(
      <TurnRail turns={turns} activeIndex={0} onSelect={onSelect} labelFor={(n) => `第 ${n} 轮`} />,
    );
    fireEvent.click(container.querySelectorAll('[data-turn-tick]')[2]!);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]![0]).toMatchObject({ anchorMessageId: 'u3', question: '第三个问题' });
  });

  it('悬停显示浮窗：用户问题一行 + agent 回答三行（line-clamp-3）', () => {
    const turns = buildChatTurns(turnMessages);
    const { container } = render(
      <TurnRail turns={turns} activeIndex={0} onSelect={() => {}} labelFor={(n) => `第 ${n} 轮`} />,
    );
    expect(container.querySelector('[data-turn-rail-popover]')).toBeNull();
    fireEvent.mouseEnter(container.querySelectorAll('[data-turn-tick]')[1]!);
    const pop = container.querySelector('[data-turn-rail-popover]');
    expect(pop).toBeTruthy();
    expect(pop!.textContent).toContain('第二个问题');
    expect(pop!.textContent).toContain('第二个回答的内容很长很长');
    // 用户问题那行是 truncate（单行）；回答那块是 line-clamp-3（三行）
    const q = pop!.querySelector('.truncate');
    expect(q?.textContent).toBe('第二个问题');
    expect(pop!.querySelector('.line-clamp-3')?.textContent).toBe('第二个回答的内容很长很长');
    // 移出轨道 → 浮窗消失
    fireEvent.mouseLeave(container.querySelector('[data-turn-rail]')!);
    expect(container.querySelector('[data-turn-rail-popover]')).toBeNull();
  });

  it('轮次很多时刻度不被压扁：固定 14px 间距、轨道封顶 320px、内部可上下滚动', () => {
    const many = Array.from({ length: 60 }, (_, i) => [
      { id: `u${i}`, sender: 'user' as const, text: `问题 ${i}` },
      { id: `a${i}`, sender: 'agent' as const, text: `回答 ${i}` },
    ]).flat();
    const turns = buildChatTurns(many);
    const { container } = render(
      <TurnRail turns={turns} activeIndex={0} onSelect={() => {}} labelFor={(n) => `第 ${n} 轮`} />,
    );
    const nav = container.querySelector('[data-turn-rail]') as HTMLElement;
    // 封顶高度（不再随轮次数无限拉长）
    expect(nav.style.height).toBe('320px');
    // 滚动容器
    const scroller = container.querySelector('[data-turn-rail-scroll]') as HTMLElement;
    expect(scroller.className).toContain('overflow-y-auto');
    // 内部内容按固定 14px/轮 撑开（60×14=840 > 320 → 需要滚）
    const inner = scroller.firstElementChild as HTMLElement;
    expect(inner.style.height).toBe(`${60 * 14}px`);
    // 每条刻度都是 14px 高（未被压缩）
    const ticks = container.querySelectorAll('[data-turn-tick]');
    expect((ticks[0] as HTMLElement).style.top).toBe('0px');
    expect((ticks[1] as HTMLElement).style.top).toBe('14px');
    expect((ticks[59] as HTMLElement).style.top).toBe(`${59 * 14}px`);
  });

  it('maxHeight 由可用纵向空间决定：矮窗口轨道随之变矮；空间不够就不画轨', () => {
    const many = Array.from({ length: 60 }, (_, i) => [
      { id: `u${i}`, sender: 'user' as const, text: `问题 ${i}` },
      { id: `a${i}`, sender: 'agent' as const, text: `回答 ${i}` },
    ]).flat();
    const turns = buildChatTurns(many);
    const { container, rerender } = render(
      <TurnRail turns={turns} activeIndex={0} onSelect={() => {}} labelFor={(n) => `第 ${n} 轮`} maxHeight={140} />,
    );
    const nav = container.querySelector('[data-turn-rail]') as HTMLElement;
    expect(nav.style.height).toBe('140px');

    // 可用高度不足以画轨（<48px）→ 什么都不渲染，绝不溢出盖到输入框上
    rerender(<TurnRail turns={turns} activeIndex={0} onSelect={() => {}} labelFor={(n) => `第 ${n} 轮`} maxHeight={40} />);
    expect(container.querySelector('[data-turn-rail]')).toBeNull();
  });

  it('浮窗是纯展示（pointer-events-none），不抢刻度 hover', () => {
    const turns = buildChatTurns(turnMessages);
    const { container } = render(
      <TurnRail turns={turns} activeIndex={0} onSelect={() => {}} labelFor={(n) => `第 ${n} 轮`} />,
    );
    fireEvent.mouseEnter(container.querySelectorAll('[data-turn-tick]')[0]!);
    const pop = container.querySelector('[data-turn-rail-popover]')!;
    expect(pop.className).toContain('pointer-events-none');
  });
});
