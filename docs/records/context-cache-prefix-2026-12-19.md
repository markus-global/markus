# Cache-prefix follow-up — append-only runtime tail, stable tool surface, diagnostics

Branch: `feat/context-p0-algorithms`.

Live observation of the P0 build (one read-only task, 7 + 3 calls) showed the prefix
cache working, but with avoidable serialisation breaks:

- DSH steady-state vs Markus cold-start short task was not an equal comparison.
- Every consecutive request differed first at the previous `[Live context]` tail.
- On the follow-up turn the tool surface shrank 76→44 (same system prompt); tools are
  serialized ahead of messages, so the next call dropped from 96.6% to 21.1% hit.

## Changes

### 1. Append-only retained runtime tail (`retainLiveContext`)

- `Agent.getPrepareBudgetOpts()` opts every production pack into
  `retainLiveContext`.
- `ContextEngine.prepareMessages()` now appends a changed `[CONTEXT SUMMARY]`,
  `[SLOTS]` or `[Live context]` snapshot to session history **in the order it was
  sent** and also includes it in the current request. Previous requests therefore
  become byte-identical prefixes of the next request (only the new delta misses).
- A state checkpoint appended during a prepare is included in that same request too
  (previously it only appeared on the next call, at the old live-tail position).
- Old snapshots stay in history (cacheable) and newer snapshots carry a short
  supersession note. Synthetic-message detection already ignores them for intent /
  summary purposes.
- Compaction-summary input maps the last transformed prefix and appends only raw
  messages added since (e.g. a new `[LIVE UPDATE]`) instead of falling back to the
  whole raw history.

### 2. Stable session tool surface across workers

- `Agent.toolSurfaceBySession` (Agent-instance, session+scope keyed; deliberately
  not worker-scoped) records the ordered tools already offered. The selector's
  output is re-ordered to exactly the previous order via `stabilizeToolOrder`, then
  only genuinely new schemas are appended.
- A loop/background turn can call `buildToolDefinitions` while `currentSessionId`
  still names the previous chat session; the visible scope is part of the key so the
  loop's 44-tool face cannot reset the chat session's 76-tool face.
- This also fixes the subtler `pushUnique` reorder: adding the previous surface as
  sticky "recent" moved notebook/recall tools from the append block into allTools
  order (same set, different bytes). Order is now restored from the previous face.

### 3. History rewrites align with the compaction threshold

- Tool-result elision now opens at the C2 policy threshold
  (`resolveCompactionPolicy(...).thresholdTokens`) instead of a flat 75% of usable
  tokens. DSH's tool-result pruner also runs only once pressure qualifies; avoiding
  prefix rewrites below the real trigger saves cache.

### 4. Cache diagnostics

- `ContextUsageStats.cacheDiagnostics` and the `Context assembled` log now carry:
  `previousRequest`, `envelopeChanged`, `firstDiffIndex`, `commonMessages`,
  `sharedPrefixTokens`, `sharedPrefixPct` (estimated upper bound for perfect prefix
  reuse). Logs also include `agentId`, `sessionId`, `toolCount`,
  `retainLiveContext`.
- `cacheDiagnostics` is never injected into the prompt.

## Verification

- Core: 348 files, 4089 passed, 14 skipped (new `cache-prefix-improvements.test.ts`
  covers retained-prefix identity, replaced-tail diagnostics, compaction-summary
  prefix mapping, cross-worker scope-qualified 76-tool surface and order stability).
- `npm run typecheck` — pass; `npm run lint` — 0 errors; `npm run guard` /
  `npm run security:guard` — pass.
- Rebuilt CLI bundle + desktop `.app`.
- Live re-run (same agent/task, new session): all 7 initial-turn requests kept **all**
  prior messages as an exact prefix; tool count stayed 76 across the follow-up turn
  (tool hash identical `e3bdb9101b`).
  - initial 7 calls: **92.57%** cache hit (343,761 input / 318,208 cache read)
  - follow-up turn (same 76 tools): **93.26%** hit, versus 21.1% on the previous
    build when the tool surface shrank 76→44.
