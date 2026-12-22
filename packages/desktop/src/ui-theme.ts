/**
 * The desktop's view of "which theme is this user in?".
 *
 * Same shape as `ui-locale.ts`: the renderer owns the *choice* (web-ui's
 * `useTheme` writes it through `app:set-theme`), the main process owns the
 * *storage* — because the splash screen is painted BEFORE any renderer exists
 * and cannot read the renderer's localStorage.
 *
 * Storage is the same file as the locale (`~/.markus/desktop-ui.json`, one
 * "desktop UI preferences" document): `{ locale?, theme? }`.
 *
 * The splash only understands two palettes (dark is the historical default,
 * light is the new system-following palette). `resolveSplashTheme` maps the
 * five app themes onto them — cyberpunk/mono are dark palettes, so they map
 * to dark; `system` (or nothing stored) returns null, which lets the splash
 * CSS follow `prefers-color-scheme` on its own.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

/** Mirrors web-ui's `ThemeMode` (hooks/useTheme.ts). Kept as a literal union
 *  here so desktop does not import from web-ui. */
export const DESKTOP_THEMES = ['system', 'light', 'dark', 'cyberpunk', 'mono'] as const;
export type DesktopTheme = (typeof DESKTOP_THEMES)[number];

interface StoredDesktopUi {
  locale?: string;
  theme?: string;
}

function storePath(): string {
  const dir = join(homedir(), '.markus');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return join(dir, 'desktop-ui.json');
}

function readStored(path?: string): StoredDesktopUi {
  try {
    const raw = readFileSync(path ?? storePath(), 'utf-8');
    const parsed = JSON.parse(raw) as StoredDesktopUi;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {}; // absent or corrupt ⇒ behave as "never chosen"
  }
}

/** The stored theme choice, or null when the user never picked one. */
export function getStoredTheme(path?: string): string | null {
  const t = readStored(path).theme;
  return typeof t === 'string' ? t : null;
}

/**
 * Persist the user's explicit choice. Unknown values are NOT stored (same
 * reasoning as `setStoredUiLocale`: a tag we do not understand would silently
 * resolve differently on the next boot and look like the setting was lost).
 * Returns the theme actually stored, or null when nothing was stored.
 */
export function setStoredTheme(theme: unknown, path?: string): string | null {
  if (typeof theme !== 'string' || !(DESKTOP_THEMES as readonly string[]).includes(theme)) {
    return getStoredTheme(path);
  }
  const file = path ?? storePath();
  const current = readStored(file);
  try {
    writeFileSync(file, `${JSON.stringify({ ...current, theme }, null, 2)}\n`, 'utf-8');
  } catch {
    /* best-effort: the renderer's in-memory choice still applies for this run */
  }
  return theme;
}

/**
 * Map a stored theme onto the splash's two palettes.
 *
 * - `light`                     → 'light'
 * - `dark` / `cyberpunk` / `mono` → 'dark'  (all three ARE dark palettes)
 * - `system` / unknown / null   → null ⇒ splash CSS follows prefers-color-scheme
 */
export function resolveSplashTheme(stored: string | null): 'light' | 'dark' | null {
  if (stored === 'light') return 'light';
  if (stored === 'dark' || stored === 'cyberpunk' || stored === 'mono') return 'dark';
  return null;
}