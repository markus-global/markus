import { useEffect, useRef } from 'react';

/**
 * A single, ordered Escape stack — "topmost overlay wins".
 *
 * W13/LN-18 / LN-8 / LN-26 / RI-13: before this, every overlay (RightPanel,
 * MobileDrawer, sidebar menus, the remember modal, …) added its OWN
 * `window.addEventListener('keydown', Escape)`. Esc therefore fired for ALL of
 * them at once — pressing Escape with a modal open on top of the right panel
 * closed BOTH layers. Order depended on mount timing, which is not a fact the
 * UI can reason about.
 *
 * This module keeps one process-wide stack. Overlays register when they become
 * active (mount / open) and unregister on close. ONE document-level capture
 * listener dispatches Escape to the topmost entry only. Because it runs in the
 * CAPTURE phase and calls `stopPropagation`, any legacy bubble-phase Escape
 * listener underneath is suppressed for that keypress — so a stack-registered
 * overlay always wins over a not-yet-migrated one, and one Escape closes exactly
 * one layer.
 */

type Handler = () => void;
interface Entry {
  id: symbol;
  handler: Handler;
}

const stack: Entry[] = [];
let bound = false;

function onKeyDownCapture(e: KeyboardEvent) {
  if (e.key !== 'Escape') return;
  const top = stack[stack.length - 1];
  if (!top) return;
  // Capture phase + stopPropagation: the keypress is consumed by the topmost
  // overlay and never reaches bubble-phase listeners of lower layers.
  e.preventDefault();
  e.stopPropagation();
  top.handler();
}

/**
 * Register `onDismiss` as the top of the Escape stack while `active` is true.
 * The handler is read through a ref, so a fresh closure each render never
 * re-registers (registration is keyed only on `active`).
 */
export function useEscapeDismiss(active: boolean, onDismiss: () => void): void {
  const handlerRef = useRef(onDismiss);
  handlerRef.current = onDismiss;

  useEffect(() => {
    if (!active) return;
    if (!bound) {
      document.addEventListener('keydown', onKeyDownCapture, true);
      bound = true;
    }
    const id = Symbol('escape-stack-entry');
    stack.push({ id, handler: () => handlerRef.current() });
    return () => {
      const i = stack.findIndex(x => x.id === id);
      if (i >= 0) stack.splice(i, 1);
    };
  }, [active]);
}

/** Number of overlays currently on the stack (for tests / diagnostics). */
export function escapeStackDepth(): number {
  return stack.length;
}
