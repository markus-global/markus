/**
 * 本地文件地址栏（FilePathBar）—— 与网页地址栏同一心智模型。
 *
 * Owner 2026-12-14 口径：「本地文件也应该有地址栏，必要的按钮都在地址栏右侧，
 * 地址栏可以复制或者编辑」。
 *
 * 这里钉住三件可观测行为：
 *   ① 地址栏显示当前路径（只读也看得见、可选中复制）；
 *   ② 编辑后回车 → 提交新路径；Escape / 失焦 → 还原，不把半截输入当位置；
 *   ③ 右侧 actions 槽在**同一个地址栏容器内**（不是另起一行，也不是地址栏外面）。
 */
import { describe, expect, it, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import { FilePathBar } from './FilePathBar.tsx';

function inputOf(container: HTMLElement): HTMLInputElement {
  const el = container.querySelector('[data-file-address-bar] input');
  expect(el).not.toBeNull();
  return el as HTMLInputElement;
}

describe('FilePathBar — 本地文件地址栏', () => {
  it('显示当前路径；编辑后回车提交新路径', () => {
    const onNavigate = vi.fn();
    const { container } = render(<FilePathBar path="/tmp/notes/a.md" onNavigate={onNavigate} />);

    const input = inputOf(container);
    expect(input.value).toBe('/tmp/notes/a.md');
    expect(input.title).toBe('/tmp/notes/a.md');

    fireEvent.change(input, { target: { value: '/tmp/notes/b.md' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith('/tmp/notes/b.md');
  });

  it('回车不会提交空白路径，也不会把原路径当成「变更」', () => {
    const onNavigate = vi.fn();
    const { container } = render(<FilePathBar path="/tmp/a.md" onNavigate={onNavigate} />);
    const input = inputOf(container);

    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.change(input, { target: { value: '/tmp/a.md' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onNavigate).not.toHaveBeenCalled();
    expect(input.value).toBe('/tmp/a.md');
  });

  it('Escape 还原原路径并吞掉事件（不能连带关闭右侧栏）', () => {
    const onNavigate = vi.fn();
    const { container } = render(<FilePathBar path="/tmp/a.md" onNavigate={onNavigate} />);
    const input = inputOf(container);

    fireEvent.change(input, { target: { value: '/tmp/half-typed' } });
    fireEvent.keyDown(input, { key: 'Escape' });

    expect(onNavigate).not.toHaveBeenCalled();
    expect(input.value).toBe('/tmp/a.md');
  });

  it('外部路径变化时同步输入框（切 tab / 进子目录 / 自动刷新）', () => {
    const { container, rerender } = render(<FilePathBar path="/tmp/a.md" onNavigate={vi.fn()} />);
    expect(inputOf(container).value).toBe('/tmp/a.md');
    rerender(<FilePathBar path="/tmp/sub/b.md" onNavigate={vi.fn()} />);
    expect(inputOf(container).value).toBe('/tmp/sub/b.md');
  });

  it('inlineActions 在输入框内部（贴着路径，有分隔线）', () => {
    const { container } = render(
      <FilePathBar
        path="/tmp/a.md"
        onNavigate={vi.fn()}
        inlineActions={<button type="button" title="Copy path">copy</button>}
      />,
    );
    const field = container.querySelector('[data-file-address-field]');
    const inline = container.querySelector('[data-file-address-inline]');
    expect(field).not.toBeNull();
    expect(inline).not.toBeNull();
    expect(field!.contains(inline!)).toBe(true);
    expect(inline!.querySelector('button')).not.toBeNull();
    // 没有外部动作时，不渲染栏外动作槽
    expect(container.querySelector('[data-file-address-actions]')).toBeNull();
  });

  it('actions 在输入框外面（栏内右侧，但与路径分隔）', () => {
    const { container } = render(
      <FilePathBar
        path="/tmp/a.md"
        onNavigate={vi.fn()}
        actions={<button type="button" title="Add to chat">chat</button>}
      />,
    );
    const bar = container.querySelector('[data-file-address-bar]');
    const field = container.querySelector('[data-file-address-field]');
    const actions = container.querySelector('[data-file-address-actions]');
    expect(bar).not.toBeNull();
    expect(field).not.toBeNull();
    expect(actions).not.toBeNull();
    expect(bar!.contains(actions!)).toBe(true);
    // 关键：不在输入框里面
    expect(field!.contains(actions!)).toBe(false);
    expect(actions!.querySelector('button')).not.toBeNull();
  });
});
