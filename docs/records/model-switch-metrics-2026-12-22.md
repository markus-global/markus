# Model switches within one session: latest-turn TPS, provider shape, stale reading

## Scope

The same chat session can switch models between turns (e.g. qwen4-local → deepseek).
Totals such as token counts and cache-hit rate are intentionally session-cumulative.
This change fixes three things that were not correct across that boundary.

## 1. TPS is the latest turn, not a mixed-model session average

Before, `aggregateSessionCache` chose `generation` basis if ANY row in the session
had generation timing. In cs_304… (qwen→deepseek), only 298 old qwen calls had
generation timing: `tokensPerSec` showed 115,037 / 1,190.17s = 96.7 tok/s forever
and ignored 146,098 deepseek output + other qwen calls with no timing.

Fix: the session query selects `w.ref` as `work_unit_ref`; the aggregator finds
the latest turn ref and computes `tokensPerSec` / `tokensPerSecBasis` from that
turn only (same generation-vs-request precedence as before). `durationMs`,
`outputTokens` and cache totals stay cumulative. If no row has a work-unit ref
(old data), it falls back to the whole session as before. A latest turn with no
usage report returns `tokensPerSec: null` rather than reusing the old model's.

Branch inherited usage snapshots now carry optional `tokensPerSec` /
`tokensPerSecBasis`; `mergeInheritedUsage` keeps the child's latest-turn TPS and
does not re-average it over inherited history (legacy snapshots still work).

The 7 locale `speed` / `speedTitle` texts now say “latest turn”.

## 2. `provider` was missing for default-routing audit rows

`getEffectiveProvider()` returns undefined when llmConfig.modelMode is default.
649 rows of cs_126… were in that state; `routeLabel` was filled but `provider`
was undefined. The aggregator's provider-aware denominator then treated an
Anthropic-shaped row as OpenAI-shaped (wrong hit-rate denominator).

- `emitLlmRequestAudit` now backfills `provider` from the resolved routeLabel
  when getEffectiveProvider() has no value.
- `aggregateSessionCache` also derives the provider from `routeLabel` as a read
  fallback for old rows. An `anthropic/claude-*` row with provider null now uses
  the correct input+cacheRead+cacheWrite denominator.

## 3. Stale context-window reading on the switch turn

The user message is appended (and `checkAndCompact` runs) BEFORE
`contextEngine.prepareMessages` rejects the old envelopeHash. A 262k-window
reading could therefore gate the first turn on a new 1M-window model and compact
early. Fix: `resetReportedInputWindowForTurn` (agent) computes the route/window
the upcoming turn will use, updates only `contextWindow`/`outputReserve` on the
persisted reading BEFORE append; prepareMessages still clears the full reading
if the envelope changed. Added to both handleMessage and handleMessageStream.

## Verification

- typecheck passed.
- session-cache-metrics: latest-turn TPS (old gen timing cannot stick), request/
  generation precedence, no-usage latest → null, provider-from-routeLabel
  Anthropic denominator, inherited latest TPS.
- agent-coverage: default-mode audit has resolved provider; a 262k→1M switch
  with 200k-token reading no longer compacts the 20-message test fixture.
- full node suite result in the final report.
