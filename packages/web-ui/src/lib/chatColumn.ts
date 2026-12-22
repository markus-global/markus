/**
 * The chat column's width cap — the single source for the Team chat page.
 *
 * Owner 2026-12-22: the chat box / approval cards / usage footer / hint all
 * shared `max-w-3xl` (768px), which read as too narrow on desktop. Raised to
 * `max-w-5xl` (1024px). The value lives HERE so the four call sites cannot
 * drift apart again; a source-guard test asserts every consumer uses this
 * token and that no stray `max-w-3xl` remains in the chat column.
 *
 * Tailwind v4 resolves bare `max-w-*` utilities from this theme block, so
 * `max-w-5xl` = 64rem = 1024px. Mobile keeps its own full-width padding and
 * does not consume this token.
 */
export const CHAT_COLUMN = {
  /** Tailwind class applied to the chat column wrapper (desktop only). */
  widthClass: 'max-w-5xl',
  /** The class this column used before the Owner's raise — kept so the
   *  source-guard test can assert no call site still uses the old value. */
  previousWidthClass: 'max-w-3xl',
} as const;