import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { useEscapeDismiss, escapeStackDepth } from './useEscapeStack.ts';

afterEach(() => {
  cleanup();
  // drain any residue so a failed assertion cannot poison the next test
  expect(escapeStackDepth()).toBe(0);
});

function fireEscape() {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
}

// W13 / LN-18 · LN-8 · LN-26 · RI-13: one Escape closes exactly ONE (top) layer.
describe('useEscapeStack', () => {
  it('dispatches Escape to the topmost overlay only', () => {
    const lower = vi.fn();
    const upper = vi.fn();
    function Probe() { useEscapeDismiss(true, lower); useEscapeDismiss(true, upper); return null; }
    render(<Probe />);
    expect(escapeStackDepth()).toBe(2);
    fireEscape();
    expect(upper).toHaveBeenCalledTimes(1);
    expect(lower).not.toHaveBeenCalled();
  });

  it('does not register while inactive', () => {
    const cb = vi.fn();
    function Probe() { useEscapeDismiss(false, cb); return null; }
    render(<Probe />);
    expect(escapeStackDepth()).toBe(0);
    fireEscape();
    expect(cb).not.toHaveBeenCalled();
  });

  it('pops on unmount so a lower layer becomes the top again', () => {
    const lower = vi.fn();
    const upper = vi.fn();
    function Probe({ showUpper }: { showUpper: boolean }) {
      useEscapeDismiss(true, lower);
      useEscapeDismiss(showUpper, upper);
      return null;
    }
    const { rerender } = render(<Probe showUpper />);
    expect(escapeStackDepth()).toBe(2);
    rerender(<Probe showUpper={false} />);
    expect(escapeStackDepth()).toBe(1);
    fireEscape();
    expect(lower).toHaveBeenCalledTimes(1);
    expect(upper).not.toHaveBeenCalled();
  });
});
