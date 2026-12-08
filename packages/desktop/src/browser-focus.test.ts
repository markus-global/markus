import { describe, it, expect } from 'vitest';
import {
  FOCUS_RESTORE_MAX_GAP_MS,
  shouldHandFocusToShell,
  shouldRestoreGuestFocus,
} from './browser-focus.js';

/**
 * These assertions guard the ONE rule that decides whether the embedded browser
 * (a separate renderer behind a WebContentsView) keeps receiving keystrokes.
 *
 * A regression here is invisible to type checks and to the web-ui test suite —
 * it shows up as "my shortcuts work, then stop working, then work again",
 * because focus silently parked in the shell and nothing gave it back.
 */
describe('shouldHandFocusToShell', () => {
  it('does not touch focus when the guest was not focused', () => {
    // The address bar / chat composer / a modal legitimately owns the keyboard.
    // Pulling focus to the shell here is the old unconditional-focus regression.
    expect(shouldHandFocusToShell(false)).toBe(false);
  });

  it('hands focus back only when the guest actually owned it', () => {
    expect(shouldHandFocusToShell(true)).toBe(true);
  });
});

describe('shouldRestoreGuestFocus', () => {
  const base = { guestHadFocus: true, becomingVisible: true, hiddenAt: 1000, now: 1200 };

  it('restores focus after a transient hide (overlay / one-frame 0×0 rect)', () => {
    expect(shouldRestoreGuestFocus(base)).toBe(true);
  });

  it('never restores when the guest never had focus', () => {
    expect(shouldRestoreGuestFocus({ ...base, guestHadFocus: false })).toBe(false);
  });

  it('only acts on the hidden → visible edge, not on every bounds sync', () => {
    // sync() runs on every scroll/resize; restoring on a steady-state sync would
    // fight the user's current focus target on every frame.
    expect(shouldRestoreGuestFocus({ ...base, becomingVisible: false })).toBe(false);
  });

  it('does not steal focus back after a long detour (user moved on)', () => {
    expect(
      shouldRestoreGuestFocus({ ...base, now: 1000 + FOCUS_RESTORE_MAX_GAP_MS + 1 }),
    ).toBe(false);
  });

  it('treats the gap boundary as still transient', () => {
    expect(
      shouldRestoreGuestFocus({ ...base, now: 1000 + FOCUS_RESTORE_MAX_GAP_MS }),
    ).toBe(true);
  });

  it('ignores a stale flag with no hide timestamp', () => {
    expect(shouldRestoreGuestFocus({ ...base, hiddenAt: undefined })).toBe(false);
  });

  it('does not steal focus on clock skew (negative gap)', () => {
    expect(shouldRestoreGuestFocus({ ...base, now: 900 })).toBe(false);
  });
});
