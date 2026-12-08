import { describe, it, expect } from 'vitest';
import { guestShortcutIntent, type GuestShortcutInput } from './guest-shortcuts.js';

/**
 * These assertions guard the chords the shell must keep even while the embedded
 * browser (a separate renderer behind a WebContentsView) owns the keyboard.
 *
 * The regression they were written for: Cmd+L opens the browser panel. Opening
 * it moves focus into the guest — so from then on Cmd+L went to the PAGE and the
 * shell never saw it. The panel could be opened with a shortcut but not closed
 * with the same shortcut.
 */
const base: GuestShortcutInput = {
  type: 'keyDown',
  key: '',
  meta: true,
  control: false,
  alt: false,
  shift: false,
};

const mac = (key: string, over: Partial<GuestShortcutInput> = {}) =>
  guestShortcutIntent({ ...base, key, ...over }, 'darwin');

const win = (key: string, over: Partial<GuestShortcutInput> = {}) =>
  guestShortcutIntent({ ...base, key, meta: false, control: true, ...over }, 'win32');

describe('panel toggles stay with the shell', () => {
  it('claims Cmd+L in the guest so the panel can be closed again', () => {
    expect(mac('l')).toBe('toggle-browser-panel');
  });

  it('claims Cmd+J in the guest for the terminal panel', () => {
    expect(mac('j')).toBe('toggle-terminal-panel');
  });

  it('is case-insensitive (key can arrive as L / J)', () => {
    expect(mac('L')).toBe('toggle-browser-panel');
    expect(mac('J')).toBe('toggle-terminal-panel');
  });

  it('maps Ctrl+L on non-mac platforms', () => {
    expect(win('l')).toBe('toggle-browser-panel');
  });
});

describe('pre-existing tab chords are unchanged', () => {
  it('keeps Cmd+W / Cmd+T / Cmd+R working', () => {
    expect(mac('w')).toBe('close-tab');
    expect(mac('t')).toBe('new-tab');
    expect(mac('r')).toBe('reload-tab');
  });

  it('keeps hard reload (Cmd+Shift+R) meaningful', () => {
    expect(mac('r', { shift: true })).toBe('reload-tab');
  });
});

describe('what the page keeps', () => {
  it('does not claim shifted variants of the toggle chords', () => {
    expect(mac('l', { shift: true })).toBeNull();
    expect(mac('j', { shift: true })).toBeNull();
    expect(mac('w', { shift: true })).toBeNull();
  });

  it('ignores Alt-modified chords', () => {
    expect(mac('l', { alt: true })).toBeNull();
  });

  it('ignores unmodified keys (typing in the page)', () => {
    expect(
      guestShortcutIntent({ ...base, key: 'l', meta: false, control: false }, 'darwin'),
    ).toBeNull();
  });

  it('ignores keyUp (only keyDown acts, so no double toggle)', () => {
    expect(mac('l', { type: 'keyUp' })).toBeNull();
  });

  it('leaves unknown chords to the page', () => {
    expect(mac('x')).toBeNull();
  });

  it('uses the control key, not meta, off mac', () => {
    // A mac-style Cmd+L must not be claimed on Windows/Linux.
    expect(win('l', { meta: true, control: false })).toBeNull();
  });
});
