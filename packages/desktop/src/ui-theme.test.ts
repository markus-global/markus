import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getStoredTheme, setStoredTheme, resolveSplashTheme } from './ui-theme.js';

/**
 * Regression guard for the "launch screen is always dark" bug (Owner
 * 2026-12-22). The splash used to hardcode a dark palette, so a user whose OS
 * theme is light still got a dark launch screen. These tests pin the storage
 * (written by the renderer via app:set-theme) and the mapping onto the
 * splash's two palettes.
 */
describe('ui-theme · storage', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'markus-ui-theme-'));
    file = join(dir, 'desktop-ui.json');
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('nothing stored ⇒ null (splash follows the OS)', () => {
    expect(getStoredTheme(file)).toBeNull();
  });

  it('stores a known theme and preserves a co-stored locale', () => {
    // Simulate the locale entry that ui-locale.ts writes into the same file.
    writeFileSync(file, `${JSON.stringify({ locale: 'zh-CN' }, null, 2)}\n`, 'utf-8');
    expect(setStoredTheme('light', file)).toBe('light');
    const parsed = JSON.parse(readFileSync(file, 'utf-8'));
    expect(parsed.locale).toBe('zh-CN');
    expect(parsed.theme).toBe('light');
    expect(getStoredTheme(file)).toBe('light');
  });

  it('an unknown theme is NOT stored (would silently resolve differently next boot)', () => {
    expect(setStoredTheme('neon', file)).toBeNull();
    expect(getStoredTheme(file)).toBeNull();
    expect(setStoredTheme(undefined, file)).toBeNull();
  });

  it('a corrupt file behaves as "never chosen"', () => {
    writeFileSync(file, '{not json', 'utf-8');
    expect(getStoredTheme(file)).toBeNull();
    expect(setStoredTheme('dark', file)).toBe('dark'); // recovers by overwriting
    expect(getStoredTheme(file)).toBe('dark');
  });
});

describe('ui-theme · splash palette mapping', () => {
  it('light ⇒ light; dark/cyberpunk/mono ⇒ dark (they ARE dark palettes)', () => {
    expect(resolveSplashTheme('light')).toBe('light');
    expect(resolveSplashTheme('dark')).toBe('dark');
    expect(resolveSplashTheme('cyberpunk')).toBe('dark');
    expect(resolveSplashTheme('mono')).toBe('dark');
  });

  it('system / unknown / null ⇒ null ⇒ splash follows prefers-color-scheme', () => {
    expect(resolveSplashTheme('system')).toBeNull();
    expect(resolveSplashTheme(null)).toBeNull();
    expect(resolveSplashTheme('neon')).toBeNull();
  });
});