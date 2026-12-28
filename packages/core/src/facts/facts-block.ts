/**
 * Prompt blocks for the conclusion layer (C9-A / T10).
 *
 * Two renderers, one rule set:
 *   · `[FACTS:<subject>]` — the CURRENT subject's facts, at its terminal hook.
 *   · `[CLAIMS:]`        — the per-turn index directory over the viewer's visible claims.
 *
 * PURE. No IO, no clock read (the caller passes `now`), no randomness. Same input ⇒ same
 * bytes, always. That is not cosmetic: these blocks ride the per-turn volatile tail, and a
 * block that reshuffles itself is a cache miss on every turn.
 *
 * Why the volatile tail and not the system prompt: facts are large and distributed per
 * subject. Pushing them into the byte-stable system text would both flood the prompt and
 * invalidate the cached prefix whenever one fact changes.
 *
 * Two invariants that are easy to lose later:
 *
 *  1. **Every rendered row starts with a FULL `fact_…` id.** A row the reader cannot pull
 *     (`claim_get(id)` / `fact_verify`) is worse than no row — it hands a reviewer a draft
 *     evidence line with no way to act on it. Ids are never abbreviated: `claim_get` only
 *     accepts a complete id, so a truncated one fails *silently*.
 *
 *  2. **Truncation is honest on both axes.** A `value` preview is capped and ends with `…`
 *     while the row keeps its id (pullable in full). A row-list window ends with a footer —
 *     never a silent cut. A footer's number is the count of rows omitted INSIDE THIS
 *     WINDOW, never a total, and no footer may claim completeness ("only these" is
 *     forbidden in both blocks).
 *
 * Budget: `[FACTS:]` ≤ 20 rows / 2000 chars (footer space reserved), `[CLAIMS:]` ≤ 20 rows /
 * 1200 chars. With the id plus a preview cap one `[FACTS:]` row costs ~260 chars, so the
 * character cap binds before the row cap — that is expected, and the correct response is a
 * structural assertion, never raising the caps (raising them reds nothing = silent
 * loosening).
 */
import { findFactFamily, resolveFactPredicate, type FactSubjectKind } from '@markus/shared';
import { stableJson, type FactRecord } from './fact-service.js';
import type { MemoryOutputLang } from '../memory/output-locale.js';

/**
 * 生成文案的输出语言（issue #598）——**渲染器只认 opts.lang，缺省英文**；绝不自己读
 * 宿主 locale（纯函数：同输入 ⇒ 同字节）。zh 才用中文，其余一律英文。
 */
interface BlockCopy {
  fail: string;
  unverified: string;
  stale: string;
  /** `[CLAIMS:]` 截断页脚（无数字，点名 claim_get）。 */
  moreClaims: string;
}

const BLOCK_COPY: Readonly<Record<MemoryOutputLang, BlockCopy>> = {
  en: { fail: '⚠failed', unverified: '⚠unverified', stale: '⚠stale', moreClaims: '… more · claim_get' },
  zh: { fail: '⚠未通过', unverified: '⚠未核验', stale: '⚠stale', moreClaims: '… 更多 · claim_get' },
};

function copyOf(lang: MemoryOutputLang = 'en'): BlockCopy {
  return BLOCK_COPY[lang] ?? BLOCK_COPY.en;
}

export const FACTS_BLOCK_MAX_FACTS = 20;
export const FACTS_BLOCK_MAX_CHARS = 2000;
export const CLAIMS_DIR_MAX_ROWS = 20;
export const CLAIMS_DIR_MAX_CHARS = 1200;

/**
 * Index vs detail previews are DELIBERATELY different, and live in one table so the
 * difference is visible rather than incidental.
 */
export const CLAIMS_DIR_VALUE_PREVIEW = 40;
export const FACTS_VALUE_PREVIEW = 200;

/**
 * Space held back for the `[FACTS:]` footer so its length is inside the budget instead of
 * overflowing it. Worst measured form: `"\n+999 more (pull by id · claim_get)"` = 35 chars.
 */
export const FACTS_FOOTER_RESERVED_CHARS = 36;
/**
 * Same idea for the directory footer. Card F10 pins the wording to `… 更多 · claim_get`
 * (zh) / `… more · claim_get` (en, the default) — no digits; measured ≤18 chars, +6 margin.
 */
export const CLAIMS_FOOTER_RESERVED_CHARS = 24;

/** Remaining-TTL ratio under which a row is marked stale (25 %). */
export const STALE_REMAINING_RATIO = 0.25;

/** Hard ceiling for one rendered row; `FACTS_LINE_MAX_CHARS`. The preview cap binds first in practice. */
export const FACTS_LINE_MAX_CHARS = 320;

/** The slice of a fact `[FACTS:]` needs — enough to keep it testable without a service. */
export interface FactView {
  /** Full `fact_…` id, ALWAYS rendered first on the line. Non-optional ⇒ a row without an id is a type error. */
  id: string;
  predicate: string;
  value: unknown;
  /**
   * Deliberately trimmed to `{result}` — the block orders and marks on the verdict only.
   * Adding `verified_at` here is not a bug fix; it is a second projection for no consumer.
   */
  verification?: { result?: string };
  /** Evidence count shown instead of dumping every ref. */
  sourceRefCount?: number;
}

/** The slice a `[CLAIMS:]` row needs: `FactView` plus the two age columns. */
export interface ClaimsRow {
  id: string;
  predicate: string;
  value: unknown;
  verification?: { result?: string };
  sourceRefCount?: number;
  /** Assertion time (ISO). The age column is assertion age — there is no "last verified" column. */
  createdAt: string;
  ttlMs?: number | null;
}

export interface FactsBlockOptions {
  maxFacts?: number;
  maxChars?: number;
  /** The caller's own window was truncated (`rows.length === limit`). Distinct from `omitted`. */
  truncated?: boolean;
  /** Copy language for the marks/footer; omitted ⇒ `'en'` (the renderer never reads the host locale). */
  lang?: MemoryOutputLang;
}

/** Cut to `maxChars`, ending with `…`. Never silently complete-looking. */
function clip(s: string, maxChars: number): string {
  if (s.length <= maxChars) return s;
  if (maxChars <= 1) return '…';
  return `${s.slice(0, maxChars - 1)}…`;
}

/**
 * One preview implementation for both blocks. Generic — no predicate special-casing: a
 * renderer that hard-codes `summary`/`evidence_refs` needs editing for every new predicate.
 *
 *   · array      → first 2 entries + `+N` count
 *   · object     → first 4 keys (depth 1) + `+N keys`
 *   · scalar     → stableJson, clipped
 */
export function previewOf(value: unknown, maxChars: number): string {
  if (Array.isArray(value)) {
    const head = value.slice(0, 2).map(v => clip(stableJson(v), Math.max(8, Math.floor(maxChars / 2) - 4)));
    const rest = value.length - head.length;
    return clip(`[${head.join(', ')}${rest > 0 ? `, +${rest}` : ''}]`, maxChars);
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const shown = keys.slice(0, 4);
    // Share the budget across the shown keys instead of giving each a fixed third: with a
    // single-key value a third wasted two thirds of the preview, so a 1930-char value
    // rendered as 75 chars (and the count of rows that "fit" was wrong).
    const perValue = Math.max(8, Math.floor(maxChars / Math.max(1, shown.length)) - 8);
    const body = shown
      .map(k => `${k}: ${clip(stableJson(obj[k]), perValue)}`)
      .join(', ');
    const more = keys.length - shown.length;
    return clip(`{${body}${more > 0 ? `, +${more} keys` : ''}}`, maxChars);
  }
  return clip(stableJson(value), maxChars);
}

/** Selection priority — unchanged by T10 (see C1-e④ / F4). */
function priorityOf(fact: FactView): number {
  if (fact.predicate === 'task.completion_evidence') return 0;
  if (fact.predicate === 'task.rejection_reason') return 1;
  if (fact.verification?.result) return 2;
  return 3;
}

/**
 * THE ordering key: `[has verdict?, priority, predicate]`. Selection (`ranked`) and output
 * both call this one function — two copies of an ordering rule drift the moment a key is
 * added. Note the first component reads "does a verdict exist", NOT `state`: a backfilled
 * `active` row often has no verdict (181/216 in the live DB), so state and verdict are two
 * different axes and neither may stand in for the other.
 */
function sortKeyOf(fact: FactView): [number, number, string] {
  return [fact.verification?.result ? 0 : 1, priorityOf(fact), fact.predicate];
}

function compareBySortKey(a: FactView, b: FactView): number {
  const ka = sortKeyOf(a);
  const kb = sortKeyOf(b);
  if (ka[0] !== kb[0]) return ka[0] - kb[0];
  if (ka[1] !== kb[1]) return ka[1] - kb[1];
  return ka[2].localeCompare(kb[2]);
}

/** `<kind>_<id>`, e.g. `task_tsk_a208c5c7` — the header's subject label. */
export function factsSubjectLabel(subjectKind: FactSubjectKind, subjectId: string): string {
  return `${subjectKind}_${subjectId}`;
}

/**
 * `[FACTS:]` row marks (F6). Three states on the verdict axis, and `fail` MUST be marked:
 * `verify()` leaves a failed row at `state='draft'`, so rendering it as "has a verdict ⇒
 * clean" would make a **refuted** conclusion look verified — worse than the defect this
 * block replaces.
 */
function factMarks(fact: FactView, lang: MemoryOutputLang): string {
  const copy = copyOf(lang);
  const result = fact.verification?.result;
  if (result === 'pass') return '';
  if (result === 'fail') return ` ${copy.fail}`;
  return ` ${copy.unverified}`;
}

function lineOf(fact: FactView, lang: MemoryOutputLang): string {
  const refs = fact.sourceRefCount ?? 0;
  const suffix = refs > 0 ? ` (refs: ${refs})` : '';
  return clip(
    `· ${fact.id} ${fact.predicate} ${previewOf(fact.value, FACTS_VALUE_PREVIEW)}${suffix}${factMarks(fact, lang)}`,
    FACTS_LINE_MAX_CHARS,
  );
}

/**
 * Render the `[FACTS:<subject>]` block. The first line is ALWAYS the header, present or not.
 *
 * Empty state reads `(no facts in scope yet)` — NOT "no facts yet": this renderer serves
 * several callers (task block, future readers) and each filters its own way, so the only
 * honest statement is about THIS block's scope. Asserting "the database has nothing" would
 * be a second claim nobody verified.
 */
export function renderFactsBlock(
  subjectKind: FactSubjectKind,
  subjectId: string,
  facts: readonly FactView[],
  opts: FactsBlockOptions = {},
): string {
  const maxFacts = opts.maxFacts ?? FACTS_BLOCK_MAX_FACTS;
  const maxChars = opts.maxChars ?? FACTS_BLOCK_MAX_CHARS;
  const lang = opts.lang ?? 'en';
  const header = `[FACTS:${factsSubjectLabel(subjectKind, subjectId)}]`;

  if (facts.length === 0) return `${header}\n(no facts in scope yet)`;

  // One ordering for selection AND output — `ranked` is already in `sortKey` order, so the
  // kept slice renders in it directly. (A second dictionary sort here would mean a budget
  // of one row keeps the "wrong" one: selection order and display order must agree.)
  const ranked = [...facts].sort(compareBySortKey);

  // The footer is appended after selection, so its length has to be reserved up front or the
  // total silently overshoots the cap (measured: 3 rows of pad=1930 ⇒ 2025 > 2000 before).
  const selectionBudget = Math.max(header.length + 1, maxChars - FACTS_FOOTER_RESERVED_CHARS);
  const kept: FactView[] = [];
  let chars = header.length;
  for (const fact of ranked) {
    if (kept.length >= maxFacts) break;
    const lineLen = 1 + lineOf(fact, lang).length;
    if (chars + lineLen > selectionBudget) break;
    kept.push(fact);
    chars += lineLen;
  }
  // Single-row floor. If not even the first ranked row fits, keep it anyway: rendering a
  // non-empty input as "no facts" is the worst shape of false completeness. Reachable only
  // through a `maxChars` override — one row costs ~266 chars, so the default budget always
  // fits one. The total then exceeds `maxChars`; that is the ONE documented exception.
  if (kept.length === 0) kept.push(ranked[0]);

  const omitted = facts.length - kept.length;
  const useFooter = omitted > 0 || opts.truncated === true;
  const lines = [header, ...kept.map(fact => lineOf(fact, lang))];
  if (useFooter) lines.push(factsFooter(omitted));
  return lines.join('\n');
}

/**
 * `[FACTS:]` footer. `N` is the number of rows omitted **inside this window**, never a total.
 * A count ≥ 1000 is not printed: four digits do not fit the reserved budget, and rendering
 * 1234 as `+999` would be fabricating a number. Zero-omitted-but-truncated has no numerator
 * either, so both collapse to the count-free form.
 */
function factsFooter(omitted: number): string {
  if (omitted > 0 && omitted < 1000) return `+${omitted} more (pull by id · claim_get)`;
  return 'more (pull by id · claim_get)';
}

/** Age column: assertion age. There is no "last verified" column in `FactRecord`. */
function ageOf(createdAt: string, now: number): string {
  const t = Date.parse(createdAt);
  if (!Number.isFinite(t)) return '?';
  const hours = Math.floor(Math.max(0, now - t) / 3_600_000);
  if (hours < 1) return '<1h';
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** Remaining TTL below the ratio ⇒ stale. */
function isStale(row: ClaimsRow, now: number): boolean {
  if (row.ttlMs == null) return false;
  const t = Date.parse(row.createdAt);
  if (!Number.isFinite(t)) return false;
  return t + row.ttlMs - now < STALE_REMAINING_RATIO * row.ttlMs;
}

/**
 * Family gate for the directory's unverified mark (`⚠unverified` / `⚠未核验`). The three `false` families
 * (`agent.focus` / `agent.procedure` / `agent.conclusion`) are conclusions that BY DESIGN
 * need no second verification — marking them would train the reader to ignore the mark.
 * Unregistered predicates resolve to `undefined` ⇒ no mark (their policy is not invented here).
 */
function familyRequiresSecondVerification(predicate: string): boolean {
  return resolveFactPredicate(predicate)?.policy.requiresSecondVerification ?? false;
}

/**
 * `[CLAIMS:]` row marks (F7/F8) — two mutually exclusive states, both reachable:
 * unverified (family requires a second verification, none recorded) and `⚠stale` (remaining
 * TTL below 25 %). The failed mark is deliberately absent: `verify(fail)` leaves `state='draft'`
 * and the directory only reads `active`, so a failed row is unreachable here.
 */
function claimMarks(row: ClaimsRow, now: number, lang: MemoryOutputLang): string {
  const copy = copyOf(lang);
  let out = '';
  if (familyRequiresSecondVerification(row.predicate) && !row.verification) out += ` ${copy.unverified}`;
  if (isStale(row, now)) out += ` ${copy.stale}`;
  return out;
}

function claimLineOf(row: ClaimsRow, now: number, lang: MemoryOutputLang): string {
  const refs = row.sourceRefCount ?? 0;
  const suffix = refs > 0 ? ` (refs: ${refs})` : '';
  return clip(
    `· ${row.id} ${row.predicate} ${previewOf(row.value, CLAIMS_DIR_VALUE_PREVIEW)}${suffix} · ${ageOf(row.createdAt, now)}${claimMarks(row, now, lang)}`,
    FACTS_LINE_MAX_CHARS,
  );
}

export interface ClaimsDirectoryOptions {
  /** Explicit clock — this renderer never reads the clock itself (purity: same input ⇒ same bytes). */
  now: number;
  maxRows?: number;
  maxChars?: number;
  /** The caller's query hit its `limit` ⇒ there are rows beyond this window. */
  truncated?: boolean;
  /** Copy language for the marks/footer; omitted ⇒ `'en'` (the renderer never reads the host locale). */
  lang?: MemoryOutputLang;
}

/**
 * Render the `[CLAIMS:]` per-turn directory.
 *
 * Order is owned by the QUERY (T1 rows first, then T2 in SQL order): this renderer does not
 * re-sort. Re-ranking across layers is how a `LIMIT` above silently discards the rows the
 * ranking would have chosen.
 *
 * The footer prints no number and names the retrieval channel, `claim_get` — the card's final
 * wording (`… 更多 · claim_get` / `… more · claim_get`) is the same in both blocks, so the two
 * speak one vocabulary.
 * It does NOT claim the dropped rows are recoverable: `claim_get` takes an id and a row the
 * window cut printed no id. That gap is registered known limit ② — the footer must never
 * imply completeness (「只有这些」 is forbidden).
 */
export function renderClaimsDirectory(
  rows: readonly ClaimsRow[],
  opts: ClaimsDirectoryOptions,
): string {
  const header = '[CLAIMS:]';
  const maxRows = opts.maxRows ?? CLAIMS_DIR_MAX_ROWS;
  const maxChars = opts.maxChars ?? CLAIMS_DIR_MAX_CHARS;
  const lang = opts.lang ?? 'en';
  if (rows.length === 0) return `${header}\n(no facts in scope yet)`;

  const selectionBudget = Math.max(header.length + 1, maxChars - CLAIMS_FOOTER_RESERVED_CHARS);
  const lines: string[] = [header];
  let chars = header.length;
  let kept = 0;
  for (const row of rows) {
    if (kept >= maxRows) break;
    const line = claimLineOf(row, opts.now, lang);
    if (chars + 1 + line.length > selectionBudget) break;
    lines.push(line);
    chars += 1 + line.length;
    kept += 1;
  }
  if (kept === 0) {
    lines.push(claimLineOf(rows[0], opts.now, lang));
    kept = 1;
  }
  if (rows.length - kept > 0 || opts.truncated === true) {
    // Card F10 wording, no digits: the window's remainder has no computable count, and any
    // digit here would be a fabricated number (acceptance leg: `not.toMatch(/[0-9]/)`).
    // `claim_get` names the channel only — the cut rows printed no id, so the footer does not
    // promise they are reachable (known limit ② in the delivery doc).
    lines.push(copyOf(lang).moreClaims);
  }
  return lines.join('\n');
}

/** Convenience adapter: a `FactRecord` is a `FactView` plus metadata this block does not print. */
export function toFactView(fact: FactRecord): FactView {
  return {
    id: fact.id,
    predicate: fact.predicate,
    value: fact.value,
    verification: fact.verification ? { result: fact.verification.result } : undefined,
    sourceRefCount: fact.sourceRefs.length,
  };
}

/** Directory adapter: `FactView` + the two age columns. */
export function toClaimsRow(fact: FactRecord): ClaimsRow {
  return { ...toFactView(fact), createdAt: fact.createdAt, ttlMs: fact.ttlMs ?? null };
}

/**
 * What the context engine is handed by its provider: the CURRENT subject and its facts.
 * Deliberately one subject only — rendering facts of unrelated subjects would pollute an
 * agent working on task A with task B's history.
 */
export interface FactsPromptContext {
  subjectKind: FactSubjectKind;
  subjectId: string;
  facts: readonly FactView[];
  /** The provider's query hit its `limit`: the rows here are a window, not the whole set. */
  truncated?: boolean;
}

export interface ClaimsPromptContext {
  rows: readonly ClaimsRow[];
  /** The directory query hit its `limit` ⇒ the window dropped rows. */
  truncated?: boolean;
  /** Explicit clock, supplied by the provider. The renderer itself never reads a clock. */
  now: number;
}

/** Render a provider result. Kept next to the renderer so there is one formatter. */
export function renderFactsContext(
  ctx: FactsPromptContext,
  opts: FactsBlockOptions = {},
): string {
  return renderFactsBlock(ctx.subjectKind, ctx.subjectId, ctx.facts, {
    ...opts,
    truncated: ctx.truncated ?? opts.truncated,
  });
}

export function renderClaimsContext(
  ctx: ClaimsPromptContext,
  opts: { maxRows?: number; maxChars?: number; lang?: MemoryOutputLang } = {},
): string {
  return renderClaimsDirectory(ctx.rows, { ...opts, now: ctx.now, truncated: ctx.truncated });
}
