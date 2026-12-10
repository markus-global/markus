/**
 * Which `Cmd/Ctrl+<key>` combinations pressed INSIDE the embedded browser belong
 * to the Markus shell rather than to the guest page?
 *
 * ── Why this exists at all ───────────────────────────────────────────────────
 *
 * The embedded browser is an Electron `WebContentsView` — a separate renderer
 * process. While it owns the keyboard, the shell's `document.addEventListener`
 * handlers never run, so a shortcut that only lives in the renderer becomes
 * unreachable exactly where the user needs it most.
 *
 * The concrete regression this fixes: Cmd+L opens the browser panel. After the
 * panel opens, focus moves into the guest page (that is the whole point of the
 * focus handoff), and from that moment Cmd+L was delivered to the GUEST — the
 * shell never saw it. The panel could be opened with a shortcut but not closed
 * with the same shortcut. Same for Cmd+J (terminal panel).
 *
 * So the main process has to claim those chords before the guest sees them and
 * forward them to the renderer over the existing `app:shortcut` IPC channel —
 * the same route Cmd+R/W/T already use.
 *
 * Deliberately NOT claimed: anything the guest may legitimately need. We only
 * take the chords the shell already owns globally.
 */

export type GuestShellAction =
  | 'reload-tab'
  | 'close-tab'
  | 'new-tab'
  | 'toggle-browser-panel'
  | 'toggle-terminal-panel';

/** The subset of Electron's `Input` this decision depends on. */
export interface GuestShortcutInput {
  type: string;
  key: string;
  meta: boolean;
  control: boolean;
  alt: boolean;
  shift: boolean;
}

const KEY_ACTIONS: Record<string, GuestShellAction> = {
  w: 'close-tab',
  t: 'new-tab',
  l: 'toggle-browser-panel',
  j: 'toggle-terminal-panel',
};

/**
 * Resolve a guest key event to a shell action, or `null` to let the page have it.
 *
 * `platform` is a parameter (not a direct `process.platform` read) so the rule
 * is testable on any host — the mac/other split is the whole substance here.
 */
export function guestShortcutIntent(
  input: GuestShortcutInput,
  platform: string,
): GuestShellAction | null {
  if (input.type !== 'keyDown') return null;

  // Cmd on macOS, Ctrl elsewhere — mirroring the renderer's own handler.
  const mod = platform === 'darwin' ? input.meta : input.control;
  if (!mod || input.alt) return null;

  const key = (input.key || '').toLowerCase();

  // Hard reload: keep Shift meaningful (Cmd+Shift+R), so this is checked before
  // the Shift gate below.
  if (key === 'r') return 'reload-tab';

  // Every other chord is bare-modifier only; Cmd+Shift+L etc. stays with the page.
  if (input.shift) return null;

  return KEY_ACTIONS[key] ?? null;
}
