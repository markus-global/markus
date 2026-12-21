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
