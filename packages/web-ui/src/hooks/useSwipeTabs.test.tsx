import { describe, it, expect, vi } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import { useSwipeTabs } from './useSwipeTabs.ts';

afterEach(() => cleanup());

const TAB = { id: 'a' };

// Minimal host component: exposes the gesture handlers so the test can drive them.
let handlers: ReturnType<typeof useSwipeTabs> | null = null;
function Probe({ onAdvance }: { onAdvance: () => void }) {
  handlers = useSwipeTabs([{ id: 'a' }, { id: 'b' }, { id: 'c' }], TAB.id, onAdvance);
  return null;
}

function touchStart(x: number, y: number) {
  act(() => handlers!.onTouchStart({ touches: [{ clientX: x, clientY: y }] } as never));
}
function touchEnd(x: number, y: number) {
  act(() => handlers!.onTouchEnd({ changedTouches: [{ clientX: x, clientY: y }] } as never));
}

describe('useSwipeTabs', () => {
  it('advances past the shared threshold (dx = -60 → next tab)', () => {
    const onAdvance = vi.fn();
    render(<Probe onAdvance={onAdvance} />);
    touchStart(100, 100);
    touchEnd(40, 100);
    expect(onAdvance).toHaveBeenCalledTimes(1);
  });

  it('ignores a swipe shorter than the shared 50px threshold (dx = -45 → none)', () => {
    const onAdvance = vi.fn();
    render(<Probe onAdvance={onAdvance} />);
    touchStart(100, 100);
    touchEnd(55, 100);
    expect(onAdvance).not.toHaveBeenCalled();
  });

  it('ignores a gesture that is too vertical (> 30°)', () => {
    const onAdvance = vi.fn();
    render(<Probe onAdvance={onAdvance} />);
    touchStart(100, 100);
    touchEnd(40, 260); // dx 60, dy 160 → angle ≈ 69°
    expect(onAdvance).not.toHaveBeenCalled();
  });

  it('does not define a dead scrollContainerRef option (MB-6)', () => {
    const src = readFileSync(join(__dirname, 'useSwipeTabs.ts'), 'utf8');
    // The removed option must not exist as an identifier/declaration; a comment may still mention it.
    expect(src).not.toMatch(/scrollContainerRef\s*[?:]/);
    expect(src).not.toMatch(/options\.scrollContainerRef/);
    // geometry comes from the single owner, not a local copy
    expect(src).toContain("from '../lib/navRing.ts'");
    expect(src).toContain('ringDelta');
  });
});
