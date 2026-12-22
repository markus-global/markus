import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Source-guard for the rail-toggle look (Owner 2026-12-22, round 2):
 *   • rail/panel toggles carry NO brand emphasis in EITHER state — quiet gray
 *     everywhere (round 1's hidden⇒brand / visible⇒gray rule is superseded);
 *   • one footprint for every toggle: w-8 h-8 button, 16px svg with an 18×18
 *     glyph, stroke 1.5 (the header-row convention) — the left and right
 *     toggles must not differ in size or line weight.
 *
 * Each assertion anchors on the button's onClick and inspects the block up to
 * its closing </svg> — a class swap anywhere else in the file cannot pass.
 */
const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(here, p), 'utf-8');
const team = read('../pages/Team.tsx');
const chatSidebar = read('../components/ChatTeamSidebar.tsx');
const projectSidebar = read('../components/ProjectSidebar.tsx');
const rightPanel = read('../components/RightPanel.tsx');
const deliverables = read('../pages/Deliverables.tsx');

/** The button block starting at `anchor`, up to the first </svg> after it. */
function blockAt(src: string, anchor: string): string {
  const i = src.indexOf(anchor);
  expect(i, `anchor not found: ${anchor}`).toBeGreaterThan(-1);
  const end = src.indexOf('</svg>', i);
  return src.slice(i, end + 6);
}

const GRAY = 'text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated';
const BRAND = 'bg-brand-500/15 text-brand-500 hover:bg-brand-500/25';

/** [label, source, onClick anchor, full-footprint?] — the RightPanel × keeps
 *  its own chrome-row convention (w-7 h-7 / 14px, matching the mode buttons),
 *  so it asserts gray + stroke only; its glyph shape still mirrors the header
 *  toggle (same 18×18 panel mark). */
const toggles: Array<[string, string, string, boolean]> = [
  ['L1 collapse (ChatTeamSidebar)', chatSidebar, 'onClick={onCollapse}', true],
  ['L1 collapse (ProjectSidebar, Work page)', projectSidebar, 'onClick={onCollapse}', true],
  ['L1 expand (Team.tsx)', team, 'onClick={() => layout?.setLeftCollapsed(false)}', true],
  ['right-panel toggle (Team.tsx)', team, 'onClick={() => layout.toggleRightPanel()}', true],
  ['right-panel hide (RightPanel.tsx)', rightPanel, 'if (confirmLeaveEditor()) onClose();', false],
  ['L1 collapse (Deliverables)', deliverables, 'onClick={() => setSidebarCollapsed(true)}', true],
];

describe('rail toggles: gray in both states, one footprint', () => {
  for (const [label, src, anchor, footprint] of toggles) {
    it(`${label}: gray, no brand, stroke 1.5${footprint ? ', w-8 h-8 + 16px svg' : ''}`, () => {
      const block = blockAt(src, anchor);
      expect(block).toContain(GRAY);
      expect(block).not.toContain(BRAND);
      expect(block).toMatch(/strokeWidth=("|\{)1\.5/);
      if (footprint) {
        expect(block).toContain('w-8 h-8');
        expect(block).toMatch(/(width="16"|w-4 h-4)/);
      }
    });
  }

  it('RightPanel × glyph mirrors the header toggle (18×18 panel mark, right divider)', () => {
    const block = blockAt(rightPanel, 'if (confirmLeaveEditor()) onClose();');
    expect(block).toContain('<rect x="3" y="3" width="18" height="18" rx="2" ry="2" />');
    expect(block).toContain('<line x1="15" y1="3" x2="15" y2="21" />');
  });
});