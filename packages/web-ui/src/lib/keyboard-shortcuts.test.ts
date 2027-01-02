import { describe, it, expect } from 'vitest';
import {
  KEYBOARD_SHORTCUTS,
  formatShortcutKeys,
  terminalOwnsCtrlLetter,
} from './keyboard-shortcuts.ts';

describe('formatShortcutKeys', () => {
  it('renders modifier chords for single-letter panel toggles', () => {
    // Regression: a letter lookup used to override the `bare` flag and print
    // the toggles as bare `L` / `J` (chords that do not exist).
    expect(formatShortcutKeys(['L'], false)).toBe('Ctrl+L');
    expect(formatShortcutKeys(['L'], true)).toBe('⌘L');
    expect(formatShortcutKeys(['J'], false)).toBe('Ctrl+J');
    expect(formatShortcutKeys(['J'], true)).toBe('⌘J');
  });

  it('keeps declared bare (vim) keys bare', () => {
    expect(formatShortcutKeys(['L'], false, true)).toBe('L');
    expect(formatShortcutKeys(['J / K'], false)).toBe('J / K');
  });

  it('every non-bare single-letter shortcut carries a platform modifier', () => {
    const offenders = KEYBOARD_SHORTCUTS
      .filter(s => !s.bare && s.keys.length === 1 && /^[A-Za-z]$/.test(s.keys[0] ?? ''))
      .filter(s => !formatShortcutKeys(s.keys, true).startsWith('⌘')
        || !formatShortcutKeys(s.keys, false).startsWith('Ctrl+'))
      .map(s => s.id);
    expect(offenders).toEqual([]);
  });
});

describe('terminalOwnsCtrlLetter', () => {
  it('leaves the editing chords to the shell program', () => {
    expect(terminalOwnsCtrlLetter('w')).toBe(true);
    expect(terminalOwnsCtrlLetter('b')).toBe(true);
    expect(terminalOwnsCtrlLetter('t')).toBe(true);
  });

  it('yields the right-panel toggles to the shell', () => {
    // Without these the terminal is a keyboard trap: Ctrl+J opens it and no
    // chord can close it again.
    expect(terminalOwnsCtrlLetter('j')).toBe(false);
    expect(terminalOwnsCtrlLetter('l')).toBe(false);
    expect(terminalOwnsCtrlLetter('L')).toBe(false);
  });
});
