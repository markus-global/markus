import { describe, it, expect, afterEach } from 'vitest';
import { memo } from 'react';
import { render, cleanup } from '@testing-library/react';
import { useStableCallback } from './useStableCallback.ts';

afterEach(cleanup);

describe('useStableCallback', () => {
  it('keeps one identity across re-renders while running the latest closure', () => {
    const captured: Array<() => string> = [];
    function Probe({ value }: { value: string }) {
      const read = useStableCallback(() => value);
      captured.push(read);
      return null;
    }
    const { rerender } = render(<Probe value="a" />);
    rerender(<Probe value="b" />);
    rerender(<Probe value="c" />);

    expect(captured.length).toBe(3);
    expect(captured[1]).toBe(captured[0]);
    expect(captured[2]).toBe(captured[0]);
    // the first closure (still the same function) sees the LATEST value
    expect(captured[0]!()).toBe('c');
  });

  it('does not break a React.memo boundary when a parent array is replaced', () => {
    let childRenders = 0;
    const Child = memo(function Child({ onClick }: { onClick: () => void }) {
      childRenders += 1;
      void onClick;
      return null;
    });
    function Parent({ items }: { items: string[] }) {
      // Same shape as Team.tsx: a callback that *reads* `agents` (a fresh array
      // on every refresh) used to depend on it, so its identity changed too.
      const onMention = useStableCallback(() => items.length);
      return <Child onClick={onMention} />;
    }
    const { rerender } = render(<Parent items={['a']} />);
    expect(childRenders).toBe(1);
    rerender(<Parent items={['a', 'b']} />);
    rerender(<Parent items={['a', 'b', 'c']} />);
    expect(childRenders).toBe(1);
  });
});
