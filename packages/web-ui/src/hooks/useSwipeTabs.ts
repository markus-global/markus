import { useRef, useCallback, type TouchEvent } from 'react';
import { ringDelta } from '../lib/navRing.ts';

interface SwipeTabsOptions {
  onSwipeOutLeft?: () => void;
  onSwipeOutRight?: () => void;
}

/**
 * Horizontal swipe between sibling tabs (task detail views, store tabs, builder tabs).
 *
 * Geometry is NOT defined here — the 50px travel threshold and 30° max vertical
 * drift come from `ringDelta` in lib/navRing, the SAME rule the top-level page
 * ring uses. MB-6: this hook used to carry a second copy of both constants
 * (SWIPE_THRESHOLD / SWIPE_ANGLE_LIMIT) plus a `scrollContainerRef` option that
 * no caller ever passed — the dead branch and the duplicate constants are gone.
 */
export function useSwipeTabs<T extends string>(
  tabs: readonly { id: T }[],
  activeTab: T,
  setActiveTab: (tab: T) => void,
  options?: SwipeTabsOptions,
) {
  const startX = useRef(0);
  const startY = useRef(0);

  const onTouchStart = useCallback((e: TouchEvent) => {
    startX.current = e.touches[0].clientX;
    startY.current = e.touches[0].clientY;
  }, []);

  const onTouchEnd = useCallback((e: TouchEvent) => {
    const dx = e.changedTouches[0].clientX - startX.current;
    const dy = e.changedTouches[0].clientY - startY.current;
    // Fraction below threshold or too vertical → 0 (no tab change).
    const dir = ringDelta(dx, dy);
    if (dir === 0) return;

    const idx = tabs.findIndex(t => t.id === activeTab);
    if (dir > 0) {
      // finger right→left advances
      if (idx < tabs.length - 1) setActiveTab(tabs[idx + 1].id);
      else options?.onSwipeOutRight?.();
    } else {
      // finger left→right steps back
      if (idx > 0) setActiveTab(tabs[idx - 1].id);
      else options?.onSwipeOutLeft?.();
    }
  }, [tabs, activeTab, setActiveTab, options]);

  return { onTouchStart, onTouchEnd };
}
