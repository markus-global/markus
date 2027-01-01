/**
 * Source guards for W14 / RI-17 three-state coverage.
 *
 * The review's W14 row requires all six list pages to render a real
 * loading / empty / error state. Two of them (StoreDiscovery, Deliverables)
 * originally swallowed list-fetch failures into `setItems([])`, which renders
 * the empty-state on a backend error — i.e. the UI lies to the user.
 *
 * These guards are deliberately source-level: the pages mount a lot of
 * providers (auth, hub API, nav bus) that make a full render test brittle,
 * while the invariant we actually need to protect is structural.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel: string) => readFileSync(resolve(here, '..', '..', rel), 'utf8');

describe('W14 / RI-17 — six list pages have a real error state', () => {
  it('StoreDiscovery surfaces search failure via InlineError + retry', () => {
    const s = src('pages/StoreDiscovery.tsx');
    // error must be first-class state, not a silent setItems([])
    expect(s).toMatch(/const \[error, setError\]/);
    expect(s).toMatch(/setError\(/);
    expect(s).toContain('<InlineError');
    // retry wired to a reload key
    expect(s).toMatch(/setReloadKey/);
  });

  it('Deliverables surfaces list-fetch failure via InlineError + retry', () => {
    const s = src('pages/Deliverables.tsx');
    expect(s).toMatch(/const \[listError, setListError\]/);
    expect(s).toMatch(/setListError\(/);
    expect(s).toContain('<InlineError');
    expect(s).toMatch(/onRetry=\{\(\) => void refresh\(\)\}/);
  });

  it('all six list surfaces reach the shared three-state primitives', () => {
    // Store.tsx is a tab shell: it owns no list, it delegates to these three
    // pages, each of which owns its own loading/empty/error. So the invariant
    // is "the surface that owns the list renders the primitive", not "the
    // shell does".
    const owners = [
      'pages/InstalledStore.tsx',
      'pages/SkillStore.tsx',
      'pages/StoreDiscovery.tsx',
      'pages/Deliverables.tsx',
      'pages/AuditFacts.tsx',
    ];
    for (const p of owners) {
      const s = src(p);
      expect(s, `${p} must use shared AsyncState primitives`).toMatch(
        /from '\.\.\/components\/AsyncState\.tsx'/,
      );
      // Loading state = the shared `ListLoading` text rows, or a layout-shaped
      // skeleton owned by the page (StoreDiscovery renders card-shaped
      // placeholders that mirror the real hero/grid instead of text lines).
      expect(s, `${p} must render a loading state`).toMatch(/ListLoading|<(Featured|Rail|Section|CardGrid)Skeleton/);
      expect(s, `${p} must render an empty state`).toMatch(/EmptyState/);
    }
    // The shell must delegate to all three list owners (no orphaned tab).
    const shell = src('pages/Store.tsx');
    for (const child of ['StoreDiscovery', 'InstalledStore', 'SkillStore']) {
      expect(shell, `Store.tsx must mount ${child}`).toContain(`<${child}`);
    }
  });
});

/**
 * The invariant the round-5 rejection actually demanded: **error and empty must be
 * mutually exclusive**. Having an `<InlineError>` in the file is not enough — if the
 * empty branch is guarded only by `loading`/counts, a failed read paints
 * "read failed" AND "there is nothing" at the same time, which is exactly the
 * false-empty-state lie this card exists to kill.
 */
describe('W14 / RI-17 — 错误态与空态互斥（同屏即为缺陷）', () => {
  it('InstalledStore：任何来源报错时空态不渲染', () => {
    const s = src('pages/InstalledStore.tsx');
    expect(s).toMatch(/const hasError = Object\.keys\(errors\)\.length > 0/);
    expect(s, '空态分支必须先看 hasError').toMatch(
      /filtered\.length === 0 \? \(\s*hasError \? null :/,
    );
  });

  it('SkillStore：三个 tab 的空态都被各自的 error 收口', () => {
    const s = src('pages/SkillStore.tsx');
    expect(s).toMatch(/const tabHasError = !!\(errors\.builtin/);
    expect(s, 'skills tab').toMatch(/bothEmpty \? \(\s*tabHasError \? null :/);
    expect(s, 'skillhub tab').toMatch(/skillhubSkills\.length === 0 \? \(\s*errors\.skillhub \? null :/);
    expect(s, 'skillssh tab').toMatch(/filteredSkillssh\.length === 0 \? \(\s*errors\.skillssh \? null :/);
  });

  it('Deliverables：空态条件带 !listError', () => {
    const s = src('pages/Deliverables.tsx');
    expect(s).toMatch(/items\.length === 0 && !listError \?/);
  });

  it('StoreDiscovery：trending 空态被 error 收口，且全页只有一处空态', () => {
    const s = src('pages/StoreDiscovery.tsx');
    // 空态分支必须先看 error（与另外三页同级），否则读失败时
    // InlineError「加载失败」与 EmptyHint「生态正在成长中」会同屏。
    expect(s, 'trending 空态必须以 error 收口').toMatch(
      /error \? null : loading \? <RailSkeleton \/>/,
    );
    // Featured 与 New arrivals 的 else 分支必须是 null，不能各自再画一个空态。
    expect(
      (s.match(/: null\}/g) ?? []).length,
      'featured / fresh 的 else 分支只允许是 null',
    ).toBeGreaterThanOrEqual(2);
    // 全页空态渲染点只有一处（EmptyHint 的调用点）。
    expect((s.match(/<EmptyHint \/>/g) ?? []).length, '全页只允许一处空态').toBe(1);
  });
});
