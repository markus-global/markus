import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Source-guard for the collapsed-L1 divider bug (Owner 2026-12-22): the resize
 * handle is a SIBLING of the sidebar pane, so `hidden` (display:none on the
 * pane) left the handle — and its 1px divider — rendered next to the main
 * area. Both L1 sidebars must gate the handle on `!hidden`.
 */
const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(here, p), 'utf-8');
const chat = read('../components/ChatTeamSidebar.tsx');
const project = read('../components/ProjectSidebar.tsx');

describe('L1 resize handle hides with the sidebar', () => {
  it('ChatTeamSidebar gates the handle on !hidden', () => {
    expect(chat).toContain('{!hidden && onResizeStart && (');
  });

  it('ProjectSidebar keeps the same guard (both L1 rails, one rule)', () => {
    expect(project).toContain('{!hidden && onResizeStart && (');
  });
});