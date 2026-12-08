/**
 * Keyboard-focus handoff between the embedded browser guest (`WebContentsView`)
 * and the Markus shell (`BrowserWindow.webContents`).
 *
 * ── Why this is a module and not two inline `if`s ────────────────────────────
 *
 * The guest is a SEPARATE RENDERER PROCESS. Keys are delivered to whichever
 * webContents currently owns focus; no JavaScript handler in the shell can
 * intercept keys destined for the guest, and vice-versa. So the only thing that
 * can make the embedded page "stop responding to shortcuts" is losing focus.
 *
 * The old code did this on every hide:
 *
 *     if (win) win.webContents.focus();      // unconditional
 *
 * and had NO path that ever gave focus back. Hiding happens on very loose
 * triggers (an overlay opening, a one-frame 0×0 rect during layout, a page/paint
 * gate flip), so any transient hide silently parked the keyboard in the shell —
 * the page looked alive but received nothing until clicked again. That is the
 * "shortcuts work sometimes, sometimes not" report.
 *
 * Two rules, both testable without Electron:
 *   1. Hand the keyboard to the shell ONLY if the guest actually had it.
 *   2. Give it back when the view becomes visible again — but only for a
 *      transient hide (short gap), so we never steal focus back from an input
 *      the user deliberately moved into after a long modal workflow.
 */

/** A hide→show gap longer than this is treated as a user-intended detour. */
export const FOCUS_RESTORE_MAX_GAP_MS = 1500;

/**
 * Should hiding this slot move the keyboard to the shell?
 *
 * Only when the guest owned it. If the guest was not focused, the focus is
 * already somewhere legitimate (address bar, chat composer, a modal) and
 * touching it is pure regression.
 */
export function shouldHandFocusToShell(guestHadFocus: boolean): boolean {
  return guestHadFocus;
}

/**
 * Should re-showing this slot take the keyboard back into the guest?
 *
 * Requires: the guest had focus when it was hidden, the slot is actually
 * becoming visible again, and the hide was transient. A stale flag from a long
 * ago must never yank the keyboard away from whatever the user is doing now.
 */
export function shouldRestoreGuestFocus(args: {
  guestHadFocus: boolean;
  becomingVisible: boolean;
  hiddenAt: number | undefined;
  now: number;
  maxGapMs?: number;
}): boolean {
  const { guestHadFocus, becomingVisible, hiddenAt, now, maxGapMs = FOCUS_RESTORE_MAX_GAP_MS } = args;
  if (!guestHadFocus || !becomingVisible) return false;
  if (hiddenAt === undefined) return false;
  const gap = now - hiddenAt;
  // A clock skew / negative gap is not a reason to steal focus.
  if (gap < 0) return false;
  return gap <= maxGapMs;
}
