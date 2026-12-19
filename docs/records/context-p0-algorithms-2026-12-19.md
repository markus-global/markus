# Context P0 algorithms — trusted meter, token compaction, handoff summary, overflow recovery

Branch: `feat/context-p0-algorithms` (base `origin/main` `b60a1404`).

This pass ports the four DSH context algorithms as standalone, dependency-free modules
(no DSH/Cordis runtime dependency):

## C0/C1 — trusted context meter

- `packages/core/src/context-meter.ts`:
  - `fingerprintEnvelope()` hashes provider/model/context window/system prompt/cache
    segments/tool characterisations. Provider `usage.prompt_tokens` readings are now
    reusable only while this envelope matches; a message-count decrease or envelope
    mismatch clears both the in-memory and durable reading, and a dangling durable
    reading (auto-compaction) is detected on the next pack.
  - `estimateContextBreakdown()` produces a token breakdown (system, tools, reasoning,
    tool results, assistant, tool calls, user). The `[CONTEXT]` banner and
    `ContextUsageStats` carry `estimatedInputTokens`, `projectedTokens`, `baseline`,
    `pctEstimated` and `breakdown`; the final meter is computed after pinned
    `[CONTEXT SUMMARY]`/`[SLOTS]` and the volatile `[Live context]` tail are added.

## C2 — token-pressure compaction policy

- `packages/core/src/compaction-policy.ts` ports:
  - `threshold = floor(min(W × 0.8, W − O − 65536))`, with a usable-budget fallback on
    small windows so the trigger is always reachable;
  - `retain = floor((W − O) × 0.16)` tokens of recent history selected by summed
    `SmartTokenCounter` price instead of a fixed message count;
  - tool-pairing-balanced cuts snapped **backward** (DSH `selectCompactableRange`), so
    a trailing assistant tool-call/result group is kept verbatim rather than swallowed.
- `MemoryStore.checkAndCompact()` uses this policy for the token valve; the 1000-message
  cap remains an independent storage fallback.

## C3 — LLM handoff summary + shrink validation

- `packages/core/src/compaction-summary.ts`: DSH handoff instruction, framed
  `<compacted-summary>` checkpoint, anchor-line formatting, and shrink validation.
- `ContextEngine` remembers the last request frame (system prompt/tools/route/volatile
  summary) and the exact transformed history prefix. `Agent.compactSessionWithSummary()`
  replays that prefix (plus prior summary as input, not a new summarizer persona) and
  appends the instruction as the final user message.
- `MemoryStore.previewCompaction()` returns the exact span; `compactSession()` accepts a
  summary override only while `expectedFlushedCount` still matches. The summary is
  validated against the span it replaces after framing and anchor formatting, and the
  session tool compactor wiring awaits the async path. On any failure/oversize/invalid
  result the deterministic heuristic anchor is used. LLM anchors keep markdown/newlines
  and fit `CONTEXT_SUMMARY_MAX_CHARS` (16k), so validation measures what is persisted.

## C4 — overflow auto-recovery

- `Agent.llmChat()` / `llmChatStream()` wrap every direct LLM call (streaming included).
  Only a classified context-overflow error triggers recovery: one maximal balanced
  compaction (minimal retained tail), rebuild the last request via
  `ContextEngine.reprepareLastRequest()`, then retry the router directly once.
- Recovery does not retry after stream deltas have been emitted; the rebuilt prompt is
  cached per original message array so outer network-retry closures cannot re-issue the
  old oversized prompt. Session identity comes from the request pack first.
- The overflow remedy text now describes the one automatic compaction-and-retry and
  points at a smaller `keep_last` if recovery still failed.

## Verification

- `npm run typecheck` — pass
- `npm run lint` — pass (0 errors)
- `npm run guard` / `npm run security:guard` — pass
- `vitest run --project node packages/core/test` — 347 files, 4084 passed, 14 skipped
- `vitest run --project web-ui` — 217 files, 2362 passed, 3 skipped
- Full `vitest run --project node` — 702/704 files pass; environment-only failures:
  `desktop/menu-i18n.test.ts` (Electron binary not installed because postinstall cache is
  read-only in this sandbox) and `cli/commands-start-integration.test.ts`
  (`auto-runs quickInit` times out because the pre-existing dev server already owns
  port 8056, which the config-less quickInit default tries to bind).

New regression suites: `context-meter.test.ts`, `compaction-policy.test.ts`,
`compaction-summary.test.ts`, `context-overflow-recovery.test.ts`; existing
`compaction-fixes.test.ts` and overflow wording tests were updated for the new
reading/anchor fields and remedy text.
