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
 *  - neither → `requireToolPageId()` fails with a per-session message; the
 *    process-global "last selected page" is never a fallback (it belongs to
 *    every session at once). `resolveToolPageId()` (undefined when absent) is
 *    still used for display-only decisions (`list_pages`'s `[selected]`).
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

export type ToolPageResolution =
  | { ok: true; pageId: number }
  | { ok: false; message: string };

/**
 * The page an agent tool must act on — strictly what the caller carried:
 * explicit `pageId`, else the session's injected `_pageId` (BrowserSessionManager
 * guarantees one is injected whenever the session owns pages).
 *
 * NEVER falls back to the desktop's process-global "last selected page": that
 * state is shared by every session, so a call without a page would silently act
 * on whichever page another session selected last. With nothing to resolve the
 * tool fails with a per-session message instead.
 */
export function requireToolPageId(args: PageArgCarrier): ToolPageResolution {
  const pageId = resolveToolPageId(args);
  if (pageId === undefined) {
    return {
      ok: false,
      message: 'No page given for this session — pass pageId, or create one with new_page (list_pages shows your ids; select_page picks one).',
    };
  }
  return { ok: true, pageId };
}

/**
 * The page to mark `[selected]` in the list a `close_page` returns.
 *
 * `pageId` names the page being DESTROYED — it cannot be the caller's page
 * afterwards. Only the session-injected `_pageId` can be: core's
 * `wrapClosePage` repoints the session to a remaining owned page and injects
 * it there (absent when the session has no pages left → nothing is marked).
 */
export function postClosePageId(args: PageArgCarrier): number | undefined {
  return finiteNumber(args._pageId);
}
