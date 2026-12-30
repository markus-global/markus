/**
 * Page-id argument semantics for chrome-devtools-shaped embedded browser tools.
 *
 * Two things can name a page:
 *  - `pageId`  — the agent naming a page explicitly (e.g. `present_page(pageId)`);
 *  - `_pageId` — injected by `BrowserSessionManager.wrapToolHandlers()` (core,
 *                `browser-session.ts`) and equal to the caller session's CURRENT page.
 *
 * They are the SAME thing ("which of your pages") — not two namespaces:
 *  - explicit `pageId` wins (the agent named that page on purpose);
 *  - otherwise the session's injected `_pageId` (the current page);
 *  - neither → `undefined` → `resolveEmbeddedBrowserId(undefined)` picks the
 *    process default (legacy path for UI-originated calls).
 *
 * Kept in its own module (no electron imports) so the arg shape can be asserted
 * in a plain node test — the backend file itself pulls in electron.
 */

export interface PageArgCarrier {
  pageId?: unknown;
  _pageId?: unknown;
  /** Other tool args (reason, url, …) are fine — this only reads the page id. */
  [key: string]: unknown;
}

const finiteNumber = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

/** Final page id for a tool call: explicit `pageId` → injected `_pageId` → undefined. */
export function resolveToolPageId(args: PageArgCarrier): number | undefined {
  return finiteNumber(args.pageId) ?? finiteNumber(args._pageId);
}

/**
 * Agents frequently pass a numeric id as a string (`pageId: "5"`); the id
 * shapes here stay strictly numeric, but a non-numeric `pageId` must produce a
 * clear error instead of falling through to "Page 5 not found" (which
 * `browser-session.ts` classifies as a stale page and reports as "closed
 * externally" — a lie about what happened).
 */
export function pageIdTypeError(args: PageArgCarrier): string | null {
  const v = args.pageId;
  if (v === undefined) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return null;
  return `pageId must be a number (got ${typeof v}: ${JSON.stringify(v)}); use the page ids shown by list_pages.`;
}
