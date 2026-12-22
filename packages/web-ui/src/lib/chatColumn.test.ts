import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAT_COLUMN } from './chatColumn.ts';

/**
 * Source-guard for the chat column width token (Owner 2026-12-22: the chat
 * box read too narrow at max-w-3xl; raised to max-w-5xl). The four consumers
 * (Team.tsx ×3 + SessionUsageFooter) must all read the token — a literal
 * re-introduction means the column can drift apart again.
 */
const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(here, p), 'utf-8');
const team = read('../pages/Team.tsx');
const footer = read('../components/SessionUsageFooter.tsx');

describe('CHAT_COLUMN token', () => {
  it('the token is the raised width, not the old one', () => {
    expect(CHAT_COLUMN.widthClass).toBe('max-w-5xl');
    expect(CHAT_COLUMN.previousWidthClass).toBe('max-w-3xl');
  });

  it('every chat-column consumer uses the token', () => {
    // Team.tsx: approval cards, composer box, Shift+Enter hint — each reads
    // the token inside a template literal (${CHAT_COLUMN.widthClass}).
    expect(team.split('${CHAT_COLUMN.widthClass}').length - 1).toBe(3);
    // SessionUsageFooter: the stats line under the composer.
    expect(footer.split('${CHAT_COLUMN.widthClass}').length - 1).toBe(1);
  });

  it('no stray literal of the old width remains in the chat column', () => {
    // Comments may mention the old value; CODE must not. Strip comments AND
    // the token import line before checking.
    const stripNoise = (s: string) =>
      s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').replace(/^import .*$/gm, '');
    expect(stripNoise(team)).not.toContain(CHAT_COLUMN.previousWidthClass);
    expect(stripNoise(footer)).not.toContain(CHAT_COLUMN.previousWidthClass);
  });

  it('both consumers import the token (no second source of truth)', () => {
    expect(team).toContain("from '../lib/chatColumn.ts'");
    expect(footer).toContain("from '../lib/chatColumn.ts'");
  });
});