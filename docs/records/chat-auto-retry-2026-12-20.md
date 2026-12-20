# Chat retry: DSH-style automatic retry, no manual Resume/Retry buttons

## Decision

The message-footer `继续` (Resume) and `重试` (Retry) actions were both
user-driven recovery for model-request failures. DSH does not ask the user to
click retry for transient provider failures: its agent loop retries the
request automatically with a provider-owned policy and only surfaces the
failure after the budget is exhausted. Markus now follows that model.

## DSH policy (read from `dsh-llm` / `dsh-llm-retry`)

- `normal` mode: max **5 retries** after the first attempt; retryable codes:
  `EMPTY_RESPONSE`, `INVALID_TOOL_ARGUMENTS`, `RATE_LIMIT`, `SERVER`,
  `TIMEOUT`, `TRANSPORT`; **not** auth/quota/context-overflow/abort.
- backoff: exponential from **500ms** (`×2`) capped at **10s**, with symmetric
  **±10% jitter**; retry number 1..5 => 500ms..8s.
- each retry is cancellable; streamed content is handled per attempt; after
  exhaustion the failure is surfaced where the user can see it.

## Markus implementation

- [`packages/core/src/llm/llm-retry.ts`](../../packages/core/src/llm/llm-retry.ts)
  is the single classifier + backoff + runner:
  - `classifyLlmFailure` maps provider messages/statuses to the six DSH codes
    and returns `null` for 401/403, quota/credits, invalid model, context
    overflow and aborts. An abort that explicitly names a timeout still maps to
    `TIMEOUT`.
  - `retryDelayMs` = DSH formula (`min(initial×2^(retry−1), max)` ×
    `1−jitter+2×jitter×random()`), rounded to ms.
  - `isEmptyLlmResponse` treats no content / no tool call / no compaction
    content as an empty response (whitespace-only counts).
  - `runWithLlmRetry` retries classified errors and empty responses; after
    `maxRetries` it returns the last empty response or rethrows the last error.
- `Agent.withLlmRetry` (renamed from `withNetworkRetry`) wraps all 18
  `llmChat` / `llmChatStream` call sites, including the three previously-direct
  completion checks. The old narrow 3-attempt/2s network-only retry is gone.
- **Streaming safety:** `llmChatStream` tracks whether any event was emitted.
  - Pre-emission transient failures/empty responses are retried.
  - A failure **after** an emitted event is added to `retryBlockedErrors`; the
    response of a stream that emitted anything is added to
    `emittedStreamResponses`; neither is replayed (would duplicate transcript
    text).
  - Capacity overflow still takes its own one-time compaction + retry path and
    is excluded from generic retry.
- **UI:** removed `onRetry` / `onResume` from `MessageActions`, removed Team's
  `handleRetry` / `handleResume` / `executeRetry` / `retryConfirm` modal and
  the corresponding keyboard guards. The footer now only has copy, branch,
  reply, remember and the usage trigger; `继续` and `重试` are gone.
- Backend `isRetry` / `isResume` request support remains for older clients /
  compatibility; the current UI no longer sends them.

## Limitations / follow-ups

- No DSH-style durable retry rows/countdown in the transcript yet: retries are
  visible in server logs and the bubble keeps its in-progress state. If a
  retry budget is exhausted, the existing error bubble remains; the user can
  send a new message (no manual retry button).
- A stream that already emitted a delta is never replayed; only pre-emission
  failures get automatic retry. This is deliberate to prevent duplicate text.
- Provider-specific `Retry-After` handling already exists inside
  `markus-provider`; the generic agent retry uses DSH backoff and does not
  carry an error's HTTP headers.

## Verification

- `packages/core/test/llm-retry.test.ts`: 12 tests (classification, no-retry
  cases, 500ms→8s/10s cap/±10% jitter, empty detection, retry count,
  blocked-after-emission, abort signal).
- `packages/web-ui/src/pages/__tests__/noManualRetryButtons.test.ts`: source
  guard that MessageActions/Team have no Retry/Resume controls or handlers.
- Full web-ui: 224 files / 2399 passed (3 skipped).
- Full node: 706/707 files, 8459 passed, 14 skipped; the single failure is the
  pre-existing environment timeout `cli/test/commands-start-integration.test.ts
  > auto-runs quickInit when config is missing` (fails in isolation too).
- Headless UI after rebuild: latest bubble buttons are
  `复制 / 建分支会话 / 回复 / 记住这次经验 / 用量 40.5k tok`; no `继续` / `重试`.

DSH anchors: `dsh-llm/src/retry-policy.ts`, `dsh-llm-retry/src/index.ts`,
`dsh-llm/src/error.ts`.
