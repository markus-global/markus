# Local OpenAI-compatible model reported 0 tokens / 0% context (2026-12-21)

Evidence session: `cs_304bd45381ec4631` (Markus 界面与客户端工程师,
`qwen4-local` / `qwen4-35b-a3b-uncensored`, base `http://127.0.0.1:8080/v1`).

Symptom in the footer: `1 轮 91 步`, **上下文 0% · ~0 / 1M**, token usage empty.
All 91 `agent_activity_logs.llm_request` rows had
`promptTokens=0, outputTokens=0, cacheReadTokens=0, contextUsedPct=0`
and all 91 llm-logs records had `inputTokens:0, outputTokens:0`.

## Root cause — streaming usage was never requested

`OpenAIProvider.chatStream` only sent `stream_options: { include_usage: true }`
for `isOpenRouter` and native OpenAI. The `qwen4-local` provider went through the
generic OpenAI-compatible branch with no such field. Its omlx server (like most
llama.cpp/vLLM-style servers) omits the final usage chunk unless opted in.

Live probe of the local server (tiny request, max_tokens=1):

- without `stream_options`: final chunks have `choices:[{delta:{},finish_reason:"length"}]`
  and **no `usage`**;
- with `stream_options:{include_usage:true}`: a final `choices:[]` chunk carries
  `usage:{prompt_tokens:25, completion_tokens:1, prompt_tokens_details:{cached_tokens:20}}`.

The adapter therefore normalised a missing usage object to `{inputTokens:0, outputTokens:0}`.
Those zeros were then written as a real provider reading: `noteReportedInputTokens`
ignored the 0 for context percent, but `emitLlmRequestAudit` still persisted
`promptTokens:0` and `contextUsedPct:0`; the session-metrics aggregate then showed
`contextUsedPct=0` and a 0-token total, which the footer rendered as a true 0%.

## Fix

1. `packages/core/src/llm/openai.ts`: all OpenAI-compatible streaming requests now
   send `stream_options: { include_usage: true }` (openrouter/native already did).
   If a gateway replies 400 mentioning `stream_options`/`include_usage`, retry once
   without the field (compatibility fallback; usage then remains unknown).
2. `packages/core/src/agent.ts` `emitLlmRequestAudit`: a missing/normalised-to-0
   provider reading is written as `undefined` for prompt/output/cache fields (and
   therefore omits `contextUsedPct`). This preserves the "unknown ≠ 0%" contract and
   stops the agent metric collector counting a zero row as a reported sample.
3. `packages/org-manager/src/session-cache-metrics.ts` `aggregateSessionCache`:
   `promptTokens <= 0` no longer counts as a cacheHitSample and does not supply
   `contextUsedPct` / `contextUsedTokens`. Historical zero rows (before this fix)
   therefore render as unknown, not `0%`. `llmCalls` / step count still includes them.

Verified end-to-end against the real local server: the fixed provider's
`chatStream` returns `usage {inputTokens:25, outputTokens:1, cacheReadTokens:20}`.

## Separate observation (not changed)

The user's custom model config has `contextWindow: 1048576` for qwen4-local, while
`GET http://127.0.0.1:8080/v1/models` reports `max_model_len: 262144`. That is an
independent context-window config mismatch (the footer's "1M" comes from this
custom entry); it is not the cause of the zero usage numbers. The local model config
lives outside the repo and is left untouched.

## Tests

- `llm-openai.test.ts`: local OpenAI-compatible stream sends include_usage, reads
  the final usage chunk (including cached_tokens), and retries without the option
  when a gateway rejects it.
- `session-cache-metrics.test.ts`: promptTokens 0 is unknown, not a cache sample.
- `pnpm run typecheck` passed; focused suites passed.

## Follow-up: the 17 tok/s TPS reading is not accurate either

After the usage fix the screenshot showed `2 轮 101 步 · 模型用时 4分30秒 · 输出速度 17 tok/s · 983.1k tok`.
The session has 101 llm_request rows (91 pre-fix rows with prompt/output 0 and
10 post-fix rows with usage):

| rows | n | output | sum(durationMs) | tok/s |
|---|---:|---:|---:|---:|
| pre-fix, usage missing | 91 | 0 | 212,192 | |
| post-fix, usage reported | 10 | 4,548 | 57,595 | 79.0 |
| both (what the UI summed) | 101 | 4,548 | 269,787 | **16.9 → 17** |

`durationMs` summed every llm_request row while `outputTokens` only had usage for
10 rows. The 91 unknown rows contributed 212 s to the denominator and no
output → the displayed 17 tok/s was a mismatched numerator/denominator, not a
model speed. Fixed by tracking `reportedDurationMs` and using it for TPS. On this
session the corrected end-to-end value is 4548 / 57.595 s = **79.0 tok/s**.
`durationMs` is left unchanged: 4分30秒 really is the model wall time (the 91
calls really ran), even though their token usage is unknown.

Even 79 tok/s is not a pure decode rate: the denominator is whole-request time,
including prompt prefill and time to first token. Local omlx returns generation
timing inside usage (probed: prompt 30 / output 80, total_time 0.76 s,
time_to_first_token 0.13 s, generation_duration 0.63 s → 105 tok/s end-to-end,
127 tok/s decode). So the provider timing is also parsed into
`usage.timeToFirstTokenMs` / `usage.generationDurationMs`, stored on llm_request
audit metadata, and `aggregateSessionCache` uses the generation-phase duration
for `tokensPerSec` when present (falling back to usage-reported wall time
otherwise). `tokensPerSecBasis` tells which was used. Existing pre-fix rows
cannot be backfilled (their timing was never stored); the 10 post-fix rows in
this screenshot also predate the timing capture, so they will show the fallback
79 tok/s until a new call is made.

The `speedTitle` tooltip is updated to say this definition.

Files: `shared/src/types/llm.ts`, `core/src/llm/provider-helpers.ts`,
`core/src/llm/openai.ts`, `core/src/llm/router.ts`, `core/src/llm/llm-logger.ts`,
`core/src/agent.ts`, `org-manager/src/session-cache-metrics.ts`, web api/locales.

## Follow-up: qwen4-local showed no thinking content

Evidence: all 307 llm-log records of this session had `outputReasoningChars=0`
(and the 216 calls after 13:30 all zero). No `thinking_delta` ever reached SSE.
The parser is fine: `extractDeltaReasoning` already reads
`reasoning_content/reasoning/thinking/reasoning_details`.

Local oMLX 0.8.5 `ChatCompletionRequest` has `enable_thinking`,
`reasoning_effort`, `thinking_budget`. Direct probe:
- plain request → `completion_tokens_details.reasoning_tokens=0`, no reasoning chunks;
- `enable_thinking:true` or `reasoning_effort:"high"/"medium"` → SSE
  `delta.reasoning_content`, reasoning_tokens>0.

Three gates were closed:
1. `OpenAIProvider` only sent `reasoning_effort` for native OpenAI/OpenRouter;
   the generic OpenAI-compatible branch (qwen4-local) never sent it.
2. The agent had no `llmConfig.reasoningEffort`, the global routing default was
   empty, and the custom model had no `reasoningEffortLevels` →
   `resolveReasoningEffort` returned the request without an effort.
3. The custom model's `reasoning:true` flag was not enough to expose an effort
   ladder or default.

Fix:
- `OpenAIProvider.chat` / `chatStream` now send OpenAI-standard
  `reasoning_effort` for any non-OpenRouter request carrying one (native + oMLX).
- `LLMRouter.withReasoningDefaults` gives custom/live `reasoning:true` models a
  standard `['low','medium','high']` ladder and a medium default (builtin/catalog
  models keep their existing behaviour). `resolveReasoningEffort` uses the custom
  model's default when neither request nor org default set one, and
  `reasoningEffortLevelsFor` sees the enriched ladder.
- Live verification through compiled provider: with `reasoningEffort:'medium'`
  the local server returned `reasoning_content` and `thinking_delta`; usage
  input 37 / output 15 / cacheRead 33 / ttft 90ms / generation 180ms.
- Tests: local stream sends reasoning_effort and parses reasoning_content;
  non-stream does the same; router gives custom reasoning models the ladder and
  sends default medium, honoring explicit high.
