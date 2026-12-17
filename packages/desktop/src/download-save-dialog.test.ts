import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Regression guard for silent overwrite of downloaded files (chat images,
 * Chrome extension zip, …).
 *
 * Electron shows its native save dialog — letting the user pick the destination
 * and confirm overwrites — ONLY when no `will-download` listener pins the path
 * via `item.setSavePath()`. The old handler forced every download to
 * `~/Downloads/<filename>`, so a second download with the same name silently
 * replaced the first.
 */

// Strip comments so the guard only sees executable code (the comment above the
// old handler explains why a pinned path is forbidden and names the API).
const mainCode = readFileSync(fileURLToPath(new URL('./main.ts', import.meta.url)), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/.*$/gm, '');

describe('desktop download save path', () => {
  it('never pins a save path, so Electron shows its native save dialog', () => {
    // Match the call, not the docs: any `.setSavePath(` in main.ts bypasses the dialog.
    const calls = mainCode.match(/\.setSavePath\s*\(/g) ?? [];
    expect(calls, 'main.ts must not call setSavePath() — that bypasses the save dialog and overwrites existing files').toEqual([]);
  });
});
