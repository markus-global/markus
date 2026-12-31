/**
 * Contents-compared key for a list of names — lets a `useMemo` depend on the
 * NAMES rather than on the array identity of whoever produced them.
 *
 * Why: the Team page holds `agentNames = agents.map(a => a.name)` and passes it
 * to every `MarkdownMessage` (`React.memo`, shallow props). The `agents` array
 * is replaced wholesale on every refresh (mount + the WS-driven 3 s throttle),
 * so memoising on `[agents]` handed out a NEW array with the SAME names each
 * time — every visible message re-parsed and re-highlighted its markdown
 * (~370 ms per page switch, measured on Windows rc.5, 2026-12-31 CPU profile:
 * `vendor-markdown` regex/highlight = 1.1 s over 3 switches).
 *
 * The key is NUL-separated: no OS-legal name may contain it, so two different
 * lists cannot collide on a joined string.
 */
export function namesMemoKey(names: readonly string[]): string {
  return names.join('\u0000');
}

/** Inverse of {@link namesMemoKey}; empty key → empty list. */
export function parseNamesMemoKey(key: string): string[] {
  return key ? key.split('\u0000') : [];
}
