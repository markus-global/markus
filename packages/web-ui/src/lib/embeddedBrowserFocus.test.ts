import { describe, it, expect } from 'vitest';
import { shouldFocusGuestOnOpen } from './embeddedBrowserFocus.ts';

/**
 * The embedded browser is an Electron `WebContentsView` — a separate renderer.
 * Focus is the ONLY channel through which keystrokes reach it, so "the page
 * ignores my shortcuts" always means "the page does not have focus".
 *
 * These assertions pin the intent rule: opening a browser tab in the right panel
 * must move the keyboard into that tab, because otherwise it stays in the chat
 * composer, where every shortcut is swallowed as typing.
 */
describe('shouldFocusGuestOnOpen', () => {
  it('takes the keyboard when a real page is opened in the panel', () => {
    expect(shouldFocusGuestOnOpen('https://example.com')).toBe(true);
  });

  it('takes the keyboard for a local/frontend url too', () => {
    expect(shouldFocusGuestOnOpen('http://localhost:8057/#team')).toBe(true);
  });

  it('leaves focus alone for a blank tab — the address bar owns it there', () => {
    expect(shouldFocusGuestOnOpen('about:blank')).toBe(false);
  });

  it('treats a missing url as blank', () => {
    expect(shouldFocusGuestOnOpen(undefined)).toBe(false);
    expect(shouldFocusGuestOnOpen(null)).toBe(false);
    expect(shouldFocusGuestOnOpen('')).toBe(false);
  });
});
