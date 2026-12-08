import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ScrollToBottomAffordance } from './ScrollToBottomAffordance.tsx';

const base = {
  show: true,
  newMsgCount: 0,
  label: '回到最新',
  newMsgLabel: '3 条新消息',
  onClick: () => {},
};

/**
 * 「回到底部」的可见性组件测试。
 * 可见性本身由 shouldShowScrollAffordance（纯函数，见 lib/chatScrollFollow.test.ts）决定；
 * 这里守住「show 开关真的翻译成有没有按钮」以及文案/点击接线 —— 旧实现里按钮散落在
 * Team.tsx 内联 JSX，只能靠整页渲染才能测，因此没有这个守卫。
 */
describe('ScrollToBottomAffordance —— 恢复入口可见性组件测试', () => {
  it('show=false 时不渲染任何东西（跟随中 / 内容不可滚动）', () => {
    const { container } = render(<ScrollToBottomAffordance {...base} show={false} />);
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
    expect(container.firstChild).toBeNull();
  });

  it('show=true 渲染按钮（用户接管时的恢复入口）', () => {
    render(<ScrollToBottomAffordance {...base} />);
    expect(screen.getByTestId('scroll-to-bottom')).toBeTruthy();
  });

  it('点击按钮触发 onClick（恢复跟随）', () => {
    const onClick = vi.fn();
    render(<ScrollToBottomAffordance {...base} onClick={onClick} />);
    fireEvent.click(screen.getByTestId('scroll-to-bottom'));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('newMsgCount > 0 显示新消息文案，否则显示「回到底部」', () => {
    const { rerender } = render(<ScrollToBottomAffordance {...base} newMsgCount={0} />);
    expect(screen.getByTestId('scroll-to-bottom').textContent).toBe('回到最新');
    rerender(<ScrollToBottomAffordance {...base} newMsgCount={3} />);
    expect(screen.getByTestId('scroll-to-bottom').textContent).toBe('3 条新消息');
  });
});
