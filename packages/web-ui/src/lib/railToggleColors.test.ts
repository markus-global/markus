import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Source-guard for the rail-toggle colour rule (Owner 2026-12-22):
 *   rail HIDDEN  ⇒ the restore button carries the brand emphasis;
 *   rail VISIBLE ⇒ the collapse button is quiet gray;
 *   stroke width = 1.5 everywhere (the header-row convention), so the left
 *   and right toggles no longer differ in line weight.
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

/** The button block starting at `anchor`, up to the first </svg> after it. */
function blockAt(src: string, anchor: string): string {
  const i = src.indexOf(anchor);
  expect(i, `anchor not found: ${anchor}`).toBeGreaterThan(-1);
  const end = src.indexOf('</svg>', i);
  return src.slice(i, end + 6);
}

const GRAY = 'text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated';
const BRAND = 'bg-brand-500/15 text-brand-500 hover:bg-brand-500/25';

describe('rail toggle colours (rail visible ⇒ gray, rail hidden ⇒ brand)', () => {
  it('L1 collapse button (ChatTeamSidebar, rail visible) is gray, stroke 1.5', () => {
    const block = blockAt(chatSidebar, 'onClick={onCollapse}');
    expect(block).toContain(GRAY);
    expect(block).not.toContain('bg-brand-500/15');
    expect(block).toContain('strokeWidth="1.5"');
  });

  it('L1 collapse button (ProjectSidebar, Work page) follows the same rule', () => {
    const block = blockAt(projectSidebar, 'onClick={onCollapse}');
    expect(block).toContain(GRAY);
    expect(block).not.toContain('bg-brand-500/15');
    expect(block).toContain('strokeWidth="1.5"');
  });

  it('L1 expand button (Team.tsx, rail hidden) is brand, stroke 1.5', () => {
    const block = blockAt(team, 'onClick={() => layout?.setLeftCollapsed(false)}');
    expect(block).toContain(BRAND);
    expect(block).toContain('strokeWidth="1.5"');
  });

  it('right-panel toggle (Team.tsx, panel hidden) is brand', () => {
    const block = blockAt(team, 'onClick={() => layout.toggleRightPanel()}');
    expect(block).toContain(BRAND);
  });

  it('right-panel hide button (RightPanel.tsx, panel visible) stays gray, stroke 1.5', () => {
    // Unique anchor: the button's onClick (other confirmLeaveEditor() call
    // sites are the Esc handler and tab-close guards, not this button).
    const block = blockAt(rightPanel, 'if (confirmLeaveEditor()) onClose();');
    expect(block).toContain(GRAY);
    expect(block).toContain('strokeWidth={1.5}');
  });
});