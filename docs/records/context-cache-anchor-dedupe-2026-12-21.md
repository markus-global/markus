# Compaction-anchor dedupe + data-driven cache guards (2026-12-21)

Evidence session: `cs_874d4ffb064a4fc7` (Markus 研发负责人; one turn, 127 visible
steps, 19:49:18–19:58:23 CST), work unit `session:cs_874d4ffb064a4fc7:r1`.

## Measured bill (agent_activity_logs vs llm-logs)

- Session SQL: 127 calls, prompt 20,100,622, output 73,800, cacheRead 18,653,824
  (92.80% hit) — this is the number the page shows.
- llm-logs: 128 calls, prompt 20,227,237, output 77,236, cacheRead 18,780,160
  (92.85%). The missing call is the compaction summariser (126,615 + 3,436
  tokens, cacheRead 126,336). It only called `updateTokensUsed`, never
  `emitLlmRequestAudit`.
- Avg prompt 158k, final prompt 359,289 (37% of window), output is 0.38% of
  the total. Even at 100% cache hit this session would show ~20M tokens.

## P0 — compaction anchor duplication (the dominant cost)

After compaction, 66 copies of the SAME 8,650-char
`[LIVE UPDATE @seq=5]\ncount: 0\nnone\n\n[CONTEXT SUMMARY]…\n\n[SLOTS]…`
block accumulated in the request view (final: 570,900 chars, ~64% of the
359k prompt; ~7.3M prompt tokens over the session, 36.5% of prompt).

Root cause chain:

1. `sanitizeMessageSequence()` only spared `[SYSTEM]` / `[Conversation history
   summary` from the consecutive-user-message merge. `[LIVE UPDATE]`,
   `[CONTEXT SUMMARY]` and `[SLOTS]` were glued into an 8,650-char block.
2. Once glued, `isNoopTurnDeltaText()` (exact full-string regex) no longer matched.
3. `summaryRetained` (exact full-message equality) no longer found the summary.
4. Every tool round appended `[CONTEXT SUMMARY]` + `[SLOTS]` again; sanitize
   glued them to the next no-op turn-delta; repeat 66 times.
   The durable memory session also carried 68 summary + 68 slots copies while
   the previous dedupe was blind to them.

Fix:

- `sanitizeMessageSequence()` now uses `isSyntheticText()` (the one predicate
  `turn-boundary.ts` already uses) so harness messages never glue to anything.
- `dedupeTransientPrompts()` also collapses exact duplicates of `[CONTEXT
  SUMMARY]`, `[SLOTS]` and legacy merged no-op/anchor carriers, keeping the
  FIRST copy so the earlier prefix bytes do not move. Distinct summaries are
  not collapsed.
- Regression tests cover 6 tool rounds after compaction (summary=1, slots=1,
  firstDiffIndex stays null) and a hostile legacy transcript.

Savings replay for this session: input 20.3M → ~12.9M (−36%), final prompt
359k → ~131k, context water mark 37% → ~14%.

## P0 — tool discovery: the “stable suffix” question

Official DeepSeek docs (checked 2026-12-21) say deferred loading exists in the
Anthropic Messages API (`defer_loading` + `tool_addition`/`tool_reference`
blocks in conversation history) and Responses API, but **NOT Chat Completions**:
"Every tool in `tools` is available to the model from the start of the request."

`stabilizeToolOrder()` already appends a new schema at the END of the `tools`
array; that is NOT a request suffix because the provider serializes
`[tools][system][messages]`. Measured on the session: after
`discover_tools(deliverable_create)` toolCount 43→44, `envelopeChanged=true`,
sharedPrefixPct=0, cacheRead 340,324 → 19,200, extra miss 321,124 tokens.

So there is no code-level Chat Completions fix that adds a tool mid-turn while
preserving the prefix. The real path is a DeepSeek Anthropic Messages (or
Responses) adapter with `defer_loading` tools + `tool_addition` at the suffix.
That is a provider-protocol change, not a prompt-format tweak; deliberately
not faked in this cut. Until then: avoid late discoveries when a tool can be
known at turn start.

## P1 — reasoning-elision boundary guard (data-driven)

Five `reasoningElisionBoundary()` moves caused extra cache misses:

| move (100-message grid) | extra uncached tokens |
|---|---:|
| 100, before compaction | 63,926 |
| 200, before compaction | 66,220 |
| 100, after compaction | 81,451 |
| 200, after compaction | 131,673 |
| 300, last call | 112,923 |
| **total** | **456,193** |

The last move exposed only ~2,987 estimated reasoning tokens (1.2% of a
252,959 prompt) for one remaining call, yet cost 112,923 uncached prompt
tokens. New rule in `ContextEngine`: only advance the boundary if the newly
exposed band's reasoning is at least `REASONING_ELISION_MIN_BAND_SHARE` (2%) of
the prompt; otherwise step back deterministically one block until a worthwhile
band. The other four moves were 4.2%–13.2% and still proceed. Existing
boundary contract tests stay green; a new test locks the skipped band.

Overall elision is still net token-saving (it is NOT reverted for hit rate): a
boundary move costs one rebuild, but the context shrink is paid on every later
call. The guard only rejects the clearly unprofitable band.

## P1 — metric truth fixes

- `createLLMSummarizer()` now emits the same `llm_request` audit as every other
  LLM call (`action: compaction_summary`). The page now counts the 128th call
  (130,051 tokens) instead of silently dropping it.
- `SELECT_MESSAGE_LLM_ROWS` no longer reuses `?2` twice: the runtime SQLite
  binding (Electron) turned that into "column index out of range" (281
  warnings on 2026-12-21, including the final assistant bubble). The query now
  uses plain `?` and binds `messageId` twice; the ownership test was updated.
- `chat_messages.tokens_used` is still the agent's daily counter (written from
  `agent.getState().tokensUsedToday` in sse-handler) and must not be read as a
  per-session usage figure. This cut leaves the field untouched; the session
  metric is the authoritative one.

## Verification

- `pnpm run typecheck` passed.
- Context/cache/compaction/reasoning/metric tests: 121 + 14 + 6 passed.
- Full `pnpm run test:node`: 8483 passed, 14 skipped, 1 failed. The failure is a
  pre-existing CLI integration timeout (`commands-start-integration.test.ts` →
  `auto-runs quickInit when config is missing`); it reproduces on the unmodified
  base via `git stash` and is unrelated to this change.

## Follow-up: tool-output budget + step budget (same day)

After the anchor fix the remaining 12.76M prompt (same-session replay) is dominated
by **tool results: 43.1%** (5.49M). `TOOL_RESULT_OFFLOAD_CHARS=8000` already
offloaded by default, but `max_output_chars` both lowered the threshold *and*
became the preview size: `max_output_chars:30000` returned a 22,567-char log dump
which then sat in the next 30 prompts (~677k char-reads).

Changes:

- `TOOL_OUTPUT_PREVIEW_MAX_CHARS = TOOL_RESULT_OFFLOAD_CHARS`: a caller may lower
  the preview, never raise it. `max_output_chars:30000` at normal pressure now
  returns at most 8,000 chars. The offload note says it was capped and to which
  value.
- `TOOL_OUTPUT_PREVIEW_CONTEXT_PCT = 25` / `TOOL_OUTPUT_PREVIEW_CONTEXT_MAX_CHARS
  = 2500`: under ≥25% measured window use, an explicitly requested preview is
  capped at 2,500 chars. (The incident was at 37% with a 22.6k dump.) Full output
  still goes to the file. Default (no `max_output_chars`) behaviour is unchanged.
- `shell_execute.max_output_chars` description now recommends small previews and
  states the ceiling; `TOOL_SURFACE_VERSION` 3→4 refreshes frozen session schemas.
- `ContextEngine` now shows `turn calls N` in the `[CONTEXT …]` metrics line and
  emits one soft `[STEP BUDGET …]` reminder at 60 calls and one at 100 (per
  session, once per milestone, re-armed after a new turn). The incident reported
  127 steps after compaction reset the turn count to 8; the milestone fired at
  call 60 (2026-12-21 evidence: message #113). No hard stop — work may need more.
- Tests: cap at 8,000, pressure cap at 2,500 (with the banner naming a capped
  value), and step-budget milestone/re-arm.

Not in this cut: static tool-system prompt trimming (P2) and the daily-vs-session
`chat_messages.tokens_used` field.
