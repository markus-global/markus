import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * Source-level guards for the "launch screen is always dark" fix (Owner
 * 2026-12-22). The splash used to hardcode a dark palette with no way to
 * follow the OS theme. These tests read the shipped files (not a rendered
 * DOM — the splash is painted by Electron before any test harness exists)
 * and go red if the dark default, the light palette, or the main-process
 * wiring is ever dropped again.
 */
const splash = readFileSync(new URL('./splash.html', import.meta.url), 'utf-8');
const main = readFileSync(new URL('./main.ts', import.meta.url), 'utf-8');

/** Extract the `--prop: value;` declarations from a CSS block whose selector
 *  is `selector` followed (ignoring whitespace) by `{`. The strict match
 *  matters: `html.light` also appears inside the palette comment above the
 *  blocks, and a plain indexOf would grab the wrong `{`. */
function declarationsFor(source: string, selector: string): string[] {
  let idx = -1;
  let from = 0;
  for (;;) {
    const i = source.indexOf(selector, from);
    if (i === -1) break;
    if (/^\s*\{/.test(source.slice(i + selector.length))) { idx = i; break; }
    from = i + 1;
  }
  expect(idx, `selector present: ${selector}`).toBeGreaterThan(-1);
  const open = source.indexOf('{', idx);
  const close = source.indexOf('}', open);
  return source
    .slice(open + 1, close)
    .split(';')
    .map(s => s.trim())
    .filter(Boolean)
    .sort();
}

describe('splash.html · palette', () => {
  it('body no longer hardcodes a dark background — it consumes the token', () => {
    expect(splash).toContain('background: var(--splash-bg)');
    // The dark value survives only as the :root token definition.
    expect(splash.match(/#0b0b16/g)).toHaveLength(1);
  });

  it('dark is still the :root default (first-paint baseline)', () => {
    const root = declarationsFor(splash, ':root');
    expect(root).toContain('--splash-bg: #0b0b16');
  });

  it('the explicit-light block and the system-light block are value-identical', () => {
    // Two gates, one palette — same shape as packages/web-ui/src/index.css.
    // If someone edits one block and not the other, this goes red.
    const explicit = declarationsFor(splash, 'html.light');
    const system = declarationsFor(splash, 'html:not(.dark):not(.light)');
    expect(explicit.length).toBeGreaterThan(0);
    expect(explicit).toEqual(system);
  });

  it('the system gate only applies when no explicit theme class is set', () => {
    expect(splash).toContain('@media (prefers-color-scheme: light)');
    expect(splash).toContain('html:not(.dark):not(.light)');
  });

  it('the theme class arrives via ?theme= before first paint (no dark flash)', () => {
    expect(splash).toContain("get('theme')");
    // The script must sit in <head>, before the style/body.
    expect(splash.indexOf('URLSearchParams')).toBeLessThan(splash.indexOf('<body'));
  });
});

describe('main.ts · splash theme wiring', () => {
  it('resolves the persisted desktop theme and passes it to loadFile as a query param', () => {
    expect(main).toContain('resolveSplashTheme(getStoredTheme())');
    expect(main).toContain('query: { theme: splashTheme }');
  });
});