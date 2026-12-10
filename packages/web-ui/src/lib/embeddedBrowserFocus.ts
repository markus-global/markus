/**
 * Who owns the keyboard when a browser tab becomes the visible panel surface?
 *
 * The embedded browser is an Electron `WebContentsView` — a separate renderer
 * process. Focus is the only channel through which keystrokes reach it: no
 * JavaScript handler in the shell can intercept keys meant for the guest, and
 * none can forward them either. So "the page ignores my shortcuts" always means
 * "the page does not have focus".
 *
 * Opening the right panel is an explicit user intent to use that surface, so the
 * keyboard should move there — otherwise it stays in the chat composer, where
 * every shortcut is swallowed as typing (the composer is an editable target).
 *
 * The one exception is a blank tab: it exists so the user can type a URL, so the
 * address bar (in the shell) keeps focus.
 */
export function shouldFocusGuestOnOpen(url: string | undefined | null): boolean {
  return !!url && url !== 'about:blank';
}
