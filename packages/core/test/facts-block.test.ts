/**
 * T10 · conclusion-layer prompt blocks — pure-function contract (no mock repo).
 *
 * The old file asserted FROZEN read-outs ("20 rows", "2000 chars", the exact `+N more
 * (use fact_query)` string). Ids cost ~29 chars per row, so the character cap now binds
 * before the row cap and those numbers are unreachable — that is a change of CONTRACT, not
 * a regression. The assertions below are structural invariants instead:
 *
 *   1. every rendered row starts with a FULL `fact_<24 hex>` id (and a reverse leg proves
 *      the assertion can go red);
 *   2. total bytes ≤ cap INCLUDING the footer;
 *   3. truncation always prints a footer, never a silent cut, and never a completeness claim;
 *   4. one oversized value still renders (truncated with `…`) instead of being dropped;
 *   5. byte stability / input-order independence (these blocks ride the volatile tail);
 *   6. the directory marks `⚠unverified` only for families that require a second
 *      verification, and `⚠stale` only inside the last 25 % of a TTL.
 *   7. the copy follows the explicit `lang` (issue #598): English by default, Chinese
 *      only when `lang: 'zh'` — the renderer never reads the host locale itself.
 */
import { describe, it, expect } from 'vitest';
import {
  renderFactsBlock,
  renderClaimsDirectory,
  previewOf,
  factsSubjectLabel,
  toFactView,
  FACTS_BLOCK_MAX_CHARS,
  FACTS_BLOCK_MAX_FACTS,
  CLAIMS_DIR_MAX_CHARS,
  CLAIMS_DIR_MAX_ROWS,
  type FactView,
  type ClaimsRow,
} from '../src/facts/facts-block.js';
import { stableJson } from '../src/facts/fact-service.js';

const subject = { kind: 'task' as const, id: 'tsk_a208c5c7' };
const NOW = Date.parse('2026-12-10T12:00:00.000Z');

/** A real-shaped id: `fact_` + 24 lowercase hex (29 chars, the only writer is generateId('fact')). */
const FULL_ID = /^· fact_[0-9a-f]{24} /;

function id(n: number): string {
  return `fact_${n.toString(16).padStart(24, '0')}`;
}

function view(predicate: string, value: unknown, opts: Partial<FactView> = {}): FactView {
  return { id: id(1), predicate, value, sourceRefCount: 1, ...opts };
}

function rowsOf(out: string): string[] {
  return out.split('\n').filter(l => l.startsWith('· '));
}

describe('byte stability', () => {
  it('renders the same bytes for two calls with the same facts', () => {
    const facts = [
      view('task.completion_evidence', { summary: 'landed', evidence_refs: ['dlv_1'] }),
      view('work.defect_class', { class: 'R1' }, { id: id(2) }),
    ];
    expect(renderFactsBlock(subject.kind, subject.id, facts)).toBe(
      renderFactsBlock(subject.kind, subject.id, facts),
    );
  });

  it('is independent of the caller array order', () => {
    const a = view('task.completion_evidence', { summary: 's', evidence_refs: ['d'] }, { id: id(1) });
    const b = view('work.defect_class', { class: 'R1' }, { id: id(2) });
    const forward = renderFactsBlock(subject.kind, subject.id, [a, b]);
    const reverse = renderFactsBlock(subject.kind, subject.id, [b, a]);
    expect(forward).toBe(reverse);
    // sortKey: completion_evidence (priority 0) before defect_class (other → 3).
    expect(rowsOf(forward)[0]).toContain('task.completion_evidence');
  });

  it('contains no clock', () => {
    const out = renderFactsBlock(subject.kind, subject.id, [view('work.defect_class', { class: 'R1' })]);
    expect(out).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });
});

describe('subject isolation and empty state', () => {
  it('labels the header with exactly the given subject', () => {
    const out = renderFactsBlock('task', 'tsk_a208c5c7', []);
    expect(out.split('\n')[0]).toBe(`[FACTS:${factsSubjectLabel('task', 'tsk_a208c5c7')}]`);
    expect(out).not.toContain('tsk_other');
  });

  it('empty state describes THIS scope only, never the whole database', () => {
    // "(no facts yet)" claimed the database was empty; expired/superseded/other injection
    // modes are filtered by the caller, so only the scope can be spoken for.
    const out = renderFactsBlock('task', 'tsk_b', []);
    expect(out.split('\n')[1]).toBe('(no facts in scope yet)');
  });
});

describe('every row carries a FULL id (C1-d)', () => {
  it('positive: the id is the first token of every rendered row', () => {
    const facts = [
      view('task.completion_evidence', { summary: 'x' }, { id: id(0xabc) }),
      view('task.rejection_reason', { reason: 'y' }, { id: id(0xdef) }),
    ];
    for (const line of rowsOf(renderFactsBlock(subject.kind, subject.id, facts))) {
      expect(line).toMatch(FULL_ID);
    }
  });

  it('reverse: deleting the id makes the same regex go red (the test is not just mirroring)', () => {
    const facts = [view('task.completion_evidence', { summary: 'x' }, { id: '' })];
    const line = rowsOf(renderFactsBlock(subject.kind, subject.id, facts))[0];
    expect(line).not.toMatch(FULL_ID);
  });

  it('an id-shaped string buried inside the value does not satisfy the line assertion', () => {
    const facts = [view('work.defect_class', { note: `see ${id(9)}` }, { id: '' })];
    const line = rowsOf(renderFactsBlock(subject.kind, subject.id, facts))[0];
    expect(line).not.toMatch(FULL_ID);
  });
});

describe('budget: structural invariants, not frozen counts', () => {
  it('total bytes stay within the cap INCLUDING the footer', () => {
    // One row costs ~266 chars once the preview is capped, so eight of them overflow the
    // 2000-char budget and the footer has to fit inside it too.
    const pad = 'x'.repeat(1930);
    const facts: FactView[] = [1, 2, 3, 4, 5, 6, 7, 8].map(n =>
      view('agent.capability_claim', { blob: pad }, { id: id(n) }),
    );
    const out = renderFactsBlock(subject.kind, subject.id, facts);
    // Before: the footer was appended outside the budget loop ⇒ total could exceed 2000.
    expect(out.length).toBeLessThanOrEqual(FACTS_BLOCK_MAX_CHARS);
    expect(out).toMatch(/more \(pull by id · claim_get\)$/);
  });

  it('never renders more than FACTS_BLOCK_MAX_FACTS rows', () => {
    const facts: FactView[] = [];
    for (let i = 0; i < 40; i += 1) facts.push(view('agent.capability_claim', { i }, { id: id(i) }));
    expect(rowsOf(renderFactsBlock(subject.kind, subject.id, facts)).length).toBeLessThanOrEqual(
      FACTS_BLOCK_MAX_FACTS,
    );
  });

  it('one oversized value still renders (truncated with …), instead of being dropped', () => {
    const huge = { summary: 'z'.repeat(3844), evidence_refs: ['dlv_1'] };
    const out = renderFactsBlock(subject.kind, subject.id, [
      view('task.completion_evidence', huge, { id: id(7) }),
    ]);
    const rows = rowsOf(out);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatch(FULL_ID);
    expect(rows[0]).toContain('…');
    // And the row stays bounded: the preview cap binds, not the value.
    expect(rows[0].length).toBeLessThan(400);
  });

  it('prints +N more with the window-unrendered count when it truncates', () => {
    const facts: FactView[] = [];
    for (let i = 0; i < 30; i += 1) facts.push(view('agent.capability_claim', { i }, { id: id(i) }));
    const out = renderFactsBlock(subject.kind, subject.id, facts);
    const kept = rowsOf(out).length;
    expect(out).toContain(`+${30 - kept} more (pull by id · claim_get)`);
  });

  it('prints no +N more when everything fits and the caller did not truncate', () => {
    const out = renderFactsBlock(subject.kind, subject.id, [view('work.defect_class', { class: 'R2' })]);
    expect(out).not.toContain('more');
  });

  it('still prints a footer when the caller signals truncated (input window was cut)', () => {
    const out = renderFactsBlock(subject.kind, subject.id, [view('work.defect_class', { class: 'R2' })], {
      truncated: true,
    });
    expect(out).toContain('more (pull by id · claim_get)');
  });

  it('the single-row floor keeps the top row under a tiny override (documented exception)', () => {
    const out = renderFactsBlock(
      subject.kind,
      subject.id,
      [view('task.completion_evidence', { summary: 's' }), view('work.defect_class', { class: 'R1' }, { id: id(2) })],
      { maxChars: 120 },
    );
    expect(rowsOf(out)).toHaveLength(1);
    expect(out.length).toBeGreaterThan(120); // the ONE exception: never render "no facts" for non-empty input
    expect(out).toContain('more (pull by id · claim_get)');
    const only = renderFactsBlock(subject.kind, subject.id, [view('task.completion_evidence', { summary: 's' })], {
      maxChars: 120,
    });
    expect(only).not.toContain('more'); // one fact, nothing omitted ⇒ no footer
  });
});

describe('verdict marks on [FACTS:] (F6)', () => {
  it('pass ⇒ no mark, fail ⇒ ⚠failed, absent ⇒ ⚠unverified (default English copy)', () => {
    const pass = renderFactsBlock(subject.kind, subject.id, [
      view('task.completion_evidence', { s: 1 }, { verification: { result: 'pass' } }),
    ]);
    const fail = renderFactsBlock(subject.kind, subject.id, [
      view('task.completion_evidence', { s: 1 }, { verification: { result: 'fail' } }),
    ]);
    const none = renderFactsBlock(subject.kind, subject.id, [view('task.completion_evidence', { s: 1 })]);
    expect(pass).not.toContain('⚠');
    expect(fail).toContain('⚠failed');
    expect(none).toContain('⚠unverified');
    expect(fail).not.toContain('未通过');
    expect(none).not.toContain('未核验');
  });

  it('a verified row outranks an unverified one (sortKey reads the verdict axis)', () => {
    const unverified = view('task.completion_evidence', { s: 'draft evidence' }, { id: id(1) });
    const verified = view('task.rejection_reason', { r: 'refuted' }, { id: id(2), verification: { result: 'pass' } });
    const rows = rowsOf(renderFactsBlock(subject.kind, subject.id, [unverified, verified]));
    // Raw priorityOf would put completion_evidence first and push the verified row out.
    expect(rows[0]).toContain('task.rejection_reason');
  });
});

describe('previewOf is generic and never claims completeness', () => {
  it('caps strings with … and counts array tails', () => {
    expect(previewOf('y'.repeat(100), 40)).toContain('…');
    expect(previewOf('y'.repeat(10), 40)).toBe('"yyyyyyyyyy"');
    expect(previewOf(['a', 'b', 'c', 'd'], 80)).toContain('+2');
  });
});

describe('[CLAIMS:] directory', () => {
  function row(predicate: string, opts: Partial<ClaimsRow> = {}): ClaimsRow {
    return {
      id: id(1),
      predicate,
      value: { k: 'v' },
      sourceRefCount: 2,
      createdAt: new Date(NOW - 3_600_000).toISOString(),
      ttlMs: null,
      ...opts,
    };
  }

  it('renders rows oldest-first as given (no re-rank in the renderer) and every row has an id', () => {
    const a = row('agent.capability_claim', { id: id(1), createdAt: new Date(NOW - 9 * 3_600_000).toISOString() });
    const b = row('work.defect_class', { id: id(2), createdAt: new Date(NOW - 1 * 3_600_000).toISOString() });
    const out = renderClaimsDirectory([a, b], { now: NOW });
    const rows = rowsOf(out);
    expect(rows[0]).toContain('agent.capability_claim');
    expect(rows[1]).toContain('work.defect_class');
    for (const line of rows) expect(line).toMatch(FULL_ID);
  });

  it('marks ⚠unverified only for families that require a second verification', () => {
    const gated = renderClaimsDirectory([row('task.completion_evidence')], { now: NOW });
    const free = renderClaimsDirectory([row('agent.capability_claim')], { now: NOW });
    expect(gated).toContain('⚠unverified');
    expect(free).not.toContain('⚠unverified');
  });

  it('drops the ⚠unverified mark once a verdict exists', () => {
    const out = renderClaimsDirectory([row('task.completion_evidence', { verification: { result: 'pass' } })], {
      now: NOW,
    });
    expect(out).not.toContain('⚠unverified');
  });

  it('marks ⚠stale only inside the last 25 % of the TTL', () => {
    // 96h TTL, 90h old ⇒ 6h left < 24h ⇒ stale.
    const nearlyExpired = renderClaimsDirectory(
      [row('agent.focus.current', { ttlMs: 96 * 3_600_000, createdAt: new Date(NOW - 90 * 3_600_000).toISOString() })],
      { now: NOW },
    );
    // 96h TTL, 24h old ⇒ 72h left ⇒ not stale.
    const fresh = renderClaimsDirectory(
      [row('agent.focus.current', { ttlMs: 96 * 3_600_000, createdAt: new Date(NOW - 24 * 3_600_000).toISOString() })],
      { now: NOW },
    );
    expect(nearlyExpired).toContain('⚠stale');
    expect(fresh).not.toContain('⚠stale');
  });

  it('footer prints no number and names claim_get (card F10 wording), never a count', () => {
    const rows: ClaimsRow[] = [];
    for (let i = 0; i < 40; i += 1) rows.push(row('agent.capability_claim', { id: id(i) }));
    const out = renderClaimsDirectory(rows, { now: NOW });
    const footer = out.split('\n').filter(l => l.includes('claim_get')).join('\n');
    expect(footer, 'a truncated directory must end with a footer').not.toBe('');
    // No digits: the window remainder has no computable count, so a digit is fabricated.
    expect(footer).not.toMatch(/[0-9]/);
    // The card pins the wording; dropping the channel name is a regression, not a style choice.
    expect(footer).toContain('claim_get');
  });

  it('stays within the directory character cap and row cap', () => {
    const rows: ClaimsRow[] = [];
    for (let i = 0; i < 40; i += 1) {
      rows.push(row('agent.capability_claim', { id: id(i), value: { blob: 'x'.repeat(200) } }));
    }
    const out = renderClaimsDirectory(rows, { now: NOW });
    expect(out.length).toBeLessThanOrEqual(CLAIMS_DIR_MAX_CHARS);
    expect(rowsOf(out).length).toBeLessThanOrEqual(CLAIMS_DIR_MAX_ROWS);
  });

  it('empty directory uses the same scope-scoped empty phrase', () => {
    expect(renderClaimsDirectory([], { now: NOW }).split('\n')[1]).toBe('(no facts in scope yet)');
  });
});

describe('locale (issue #598): generated copy follows the explicit lang, English by default', () => {
  function row(predicate: string, opts: Partial<ClaimsRow> = {}): ClaimsRow {
    return {
      id: id(1),
      predicate,
      value: { k: 'v' },
      sourceRefCount: 2,
      createdAt: new Date(NOW - 3_600_000).toISOString(),
      ttlMs: null,
      ...opts,
    };
  }

  it('lang: zh renders the Chinese marks and the Chinese directory footer', () => {
    const fail = renderFactsBlock(
      subject.kind, subject.id,
      [view('task.completion_evidence', { s: 1 }, { verification: { result: 'fail' } })],
      { lang: 'zh' },
    );
    expect(fail).toContain('⚠未通过');

    const none = renderFactsBlock(subject.kind, subject.id, [view('task.completion_evidence', { s: 1 })], { lang: 'zh' });
    expect(none).toContain('⚠未核验');

    const many: ClaimsRow[] = [];
    for (let i = 0; i < 40; i += 1) many.push(row('agent.capability_claim', { id: id(i) }));
    const claims = renderClaimsDirectory(many, { now: NOW, lang: 'zh' });
    expect(claims).toContain('… 更多 · claim_get');

    const gated = renderClaimsDirectory([row('task.completion_evidence')], { now: NOW, lang: 'zh' });
    expect(gated).toContain('⚠未核验');
  });

  it('default (en) renders no Chinese — an English-UI user never sees a Chinese mark', () => {
    const fail = renderClaimsDirectory(
      [row('task.completion_evidence', { verification: { result: 'fail' } }), row('task.completion_evidence')],
      { now: NOW },
    );
    const block = renderFactsBlock(subject.kind, subject.id, [view('task.completion_evidence', { s: 1 })]);
    expect(block).toContain('⚠unverified');
    expect(`${fail}\n${block}`).not.toMatch(/[\u4e00-\u9fff]/);
  });
});

describe('toFactView / toClaimsRow projections', () => {
  it('toFactView carries exactly the five block keys, verification trimmed to result', () => {
    const record = {
      id: id(5),
      predicate: 'task.completion_evidence',
      value: { a: 1 },
      sourceRefs: ['c1', 'c2'],
      createdAt: '2026-12-10T00:00:00.000Z',
      ttlMs: null,
      verification: { result: 'pass', verified_by: 'agt_x', evidence_refs: ['c1'], verified_at: '2026-12-10T01:00:00.000Z' },
    } as unknown as Parameters<typeof toFactView>[0];
    const projected = toFactView(record);
    expect(Object.keys(projected).sort()).toEqual(['id', 'predicate', 'sourceRefCount', 'value', 'verification']);
    expect(projected.verification).toEqual({ result: 'pass' });
    expect(stableJson(projected.value)).toBe('{"a":1}');
  });
});
