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

### 5. Delta-only retained live snapshots

- Once a `[SYSTEM] [Live context]` snapshot is already in retained history, a new
  snapshot carries **only changed sections + the water-level hint**. Unchanged
  `alwaysFresh` sections (notably the ~4.3k-char `## Current Interaction Mode`) and
  unchanged state are not repeated; a delta note says they remain current in the
  earlier retained snapshot(s). The first snapshot, and the first after compaction,
  still carry the full state.
- `forceFull` (first call of a user turn / rearm) no longer re-sends the whole
  volatile body when a retained snapshot exists. In the measured follow-up turn the
  new snapshot fell from 10,165 chars (full) to 2,117 chars (changed sections only);
  call2/call6/new-delta snapshots are ~450 chars instead of 5.1k.
- This cuts the avoidable `alwaysFresh` miss; the remaining per-step miss is the
  genuinely new sections (attention/concurrency state, user message, tool result).

## 99% steady-state scenario

Measured on the delta-only build, agent `agt_c1b112d2b1a5d7256866a3dc`, DB session
`cs_0930737f53f44652` / memory session `sess_1797688089099_y83k5e`:

1. The usual 6-call read-only task: 76 tools, all requests exact prefixes; the last
   call was 99.47%.
2. A one-line follow-up ("请只回复 OK") at 52k context: 98.15% (964 miss tokens).
3. Large background reference messages were then sent to grow the stable context.
   The first included the word "document", which legitimately added two discoverable
   deliverables tools (76→78) and changed the envelope once; all subsequent calls
   kept 78 tools byte-identical.
4. Steady-state short follow-ups:

| call | input tokens | cacheRead | hit | miss |
|---:|---:|---:|---:|---:|
| 10 | 110,422 | 109,568 | **99.23%** | 854 |
| 12 | 137,458 | 137,088 | **99.73%** | 370 |
| 13 | 137,612 | 137,344 | **99.81%** | 268 |

- For calls 12/13 the previous request was the exact prefix (common 40/40 and 43/43
  messages); runtime `cacheDiagnostics` reported `firstDiffIndex: null`,
  `sharedPrefixPct` 99.8–99.9, `envelopeChanged:false`.
- **Whole-session average was 87.79%**, because the first task, the largest text
  injections and the tool-envelope change are first-time/cold misses. 99%+ is a
  steady-state property: large stable prefix + tiny per-call delta (~270–850 tokens),
  not a cold-start target.
- Remaining risks: the in-memory tool surface is lost on a process restart (one
  envelope break); the first call of a truly new session pays system+tools+first
  message; large tool results / user attachments are uncacheable on first appearance.

## Verification

- Core: 348 files, 4090 passed, 14 skipped (new `cache-prefix-improvements.test.ts`
  covers retained-prefix identity, replaced-tail diagnostics, compaction-summary
  prefix mapping, cross-worker scope-qualified 76-tool surface, order stability, and
  delta-only subsequent snapshots).
- `npm run typecheck` — pass; `npm run lint` — 0 errors; `npm run guard` /
  `npm run security:guard` — pass.
- Rebuilt CLI bundle + desktop `.app`.
- Live re-run (same agent/task, new session): all 7 initial-turn requests kept **all**
  prior messages as an exact prefix; tool count stayed 76 across the follow-up turn
  (tool hash identical `e3bdb9101b`).
  - initial 7 calls: **92.57%** cache hit (343,761 input / 318,208 cache read)
  - follow-up turn (same 76 tools): **93.26%** hit, versus 21.1% on the previous
    build when the tool surface shrank 76→44.
