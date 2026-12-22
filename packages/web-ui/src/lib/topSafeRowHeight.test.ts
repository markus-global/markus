import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Source-guard for the single-point top header row height (Owner 2026-12-22,
 * 「这条线上的文字/图标/按钮纵向居中」): every `.electron-mac-top-safe` header
 * row takes its min-height from ONE place — index.css (3.5rem, the same
 * 56px content band the L1 sidebar header uses) — so 32px toggle buttons sit
 * centred on the same line across columns instead of drifting 2–4px when a
 * row hardcodes a different min-h.
 *
 * Each assertion anchors on the element carrying `electron-mac-top-safe` and
 * inspects its className up to the closing quote.
 */
const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(here, p), 'utf-8');

const files = [
  '../components/RightPanel.tsx',
  '../components/ChatTeamSidebar.tsx',
  '../components/ProjectSidebar.tsx',
  '../pages/Team.tsx',
  '../pages/Work.tsx',
  '../pages/Settings.tsx',
  '../pages/TeamsStore.tsx',
  '../pages/TemplateMarketplace.tsx',
  '../pages/Deliverables.tsx',
];

/** className strings of the elements carrying a top-safe header class in src.
 *  Token-level scan: every className string (quoted or template) that contains
 *  the class token `electron-mac-top-safe` or its `-stack` variant — template
 *  literals that merely CONTAIN the token elsewhere (e.g. an inner container)
 *  are excluded. */
function topSafeClassNames(src: string): string[] {
  const out: string[] = [];
  const re = /className=(?:"([^"]*)"|\{`([^`]*)`\})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const cls = m[1] ?? m[2] ?? '';
    const tokens = cls.split(/\s+/);
    if (tokens.includes('electron-mac-top-safe') || tokens.includes('electron-mac-top-safe-stack')) out.push(cls);
  }
  expect(out.length, 'expected at least one top-safe header row').toBeGreaterThan(0);
  return out;
}

describe('top header row height is single-point (index.css)', () => {
  const css = read('../index.css');

  it('index.css defines the single min-height on .electron-mac-top-safe', () => {
    // Line-anchored: the darwin-scoped rule (html.electron-darwin …) must not
    // be mistaken for the single-point rule.
    const rule = css.slice(css.indexOf('\n.electron-mac-top-safe {') + 1);
    const body = rule.slice(0, rule.indexOf('}'));
    expect(body).toMatch(/min-height:\s*3\.5rem/);
  });

  it('darwin row rule: pt = titlebar + 42px content band (centre = logo centre)', () => {
    // Owner 2026-12-22 round 2: the row centre must land on the logo centre
    // (61px = titlebar 40 + band 42 / 2), not 5.5px below it (old pt 45 + 56).
    const rule = css.slice(css.indexOf('html.electron-darwin .electron-mac-top-safe {'));
    const body = rule.slice(0, rule.indexOf('}'));
    expect(body).toMatch(/padding-top:\s*var\(--electron-mac-titlebar\)\s*!important/);
    expect(body).toMatch(/min-height:\s*calc\(var\(--electron-mac-titlebar\)\s*\+\s*54px\)\s*!important/);
  });

  it('darwin -stack rule keeps the logo-top inset minus the panel m-1 (4px)', () => {
    // Deliverables' panel carries m-1 (4px); without the compensation the
    // first row's centre lands at 65 instead of the logo centre 61.
    const rule = css.slice(css.indexOf('html.electron-darwin .electron-mac-top-safe-stack {'));
    const body = rule.slice(0, rule.indexOf('}'));
    expect(body).toMatch(/padding-top:\s*calc\(var\(--electron-mac-top-content\)\s*-\s*4px\)\s*!important/);
  });

  for (const f of files) {
    it(`${f.split('/').pop()} does not hardcode a row min-h on its top-safe row(s)`, () => {
      for (const cls of topSafeClassNames(read(f))) {
        expect(cls, `hardcoded min-h in ${f}: ${cls}`).not.toMatch(/min-h-\d+/);
      }
    });
  }
});