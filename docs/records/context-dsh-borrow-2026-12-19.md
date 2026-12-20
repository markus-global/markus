# DSH-informed context optimization round (2026-12-19)

Read-only research on the installed **DeepSeek Harness 0.3.0-rc.4** (Desktop,
`/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh`) plus a live
15-call benchmark showed where the remaining context budget really goes.

## What DSH does (measured)

- System prompt: 24,207 chars / **6,067 heuristic tokens**, but **4,170 tokens are
  one `computer-use:dsh-cua` manual**; without it the base system is ~1,897 tokens.
  Dynamic cwd/sandbox/time/URL values are user-role snapshots, not system text.
- Tools: 39 active = **10,074 tokens** (258/tool). DSH ships 88 catalog entries but
  a preset exposes a capability-scoped 35; Team adds 4. Per-tool size is similar to
  Markus (289/tool); **count is the difference**.
- Visibility / order: native tool declarations + UI Tools tab; MCP/skills use a
  visible catalog + loader. Baseline order is deterministic; additions append via
  `tool-addition` / `defer_loading`, never re-sort or rewrite earlier schemas.
- Compaction: summary call replays the last routed system+tools+shadowed messages
  and appends only the compaction instruction → observed **99.95% / 99.93%**
  cache-read on two summary calls (593,152/272 and 576,512/381).
- Runtime context: 3 snapshots in 1,245 steps, full only when structured sections
  change; time is 3 lines throttled to 10 minutes (19 messages / 1,245 steps).
  There is no per-turn state checkpoint; task progress lives in compaction summaries.

## Changes made in Markus

### 1. Warm-prefix compaction summary input

- Frame now stores `requestHistory` = exact history of the last request (incl.
  pinned/live tails).
- `getCompactionSummaryInput`: old 1:1 count mapping still wins; otherwise align
  raw older span onto `requestHistory` with small lookahead so dropped synthetic
  messages (dedupe/live-update) no longer force a raw fallback. Fallback remains raw.
- Regression tests cover exact prefix mapping when a duplicate continuation was
  dropped and when a synthetic message was appended after the last request.

### 2. Visible catalog, stable append order, and tool-surface diet

- 32 situational chat tools (project/milestone/requirement governance, LLM
  settings, package/hub, group-chat/recall, deliverable write/list, media/office/
  coding) are **deferred from the chat header** but explicitly listed in
  `discover_tools` under **On-demand tools**.
- `discover_tools` gains `mode:"list_tools"`: complete registered catalog, one-line
  descriptions, **sorted by name**. Newly activated tools are appended after the
  frozen baseline; the existing order never changes (tested).
- Removed deprecated `request_user_approval` schema from the default face (dispatch
  compatibility retained) — its duplicate schema cost 3.5k chars (~0.9k tokens).
- Shortened the skill catalog rows (names + 48-char descriptions; no repeated
  "(has instructions)" tag; `list_skills` returns details).

### 3. System prompt trim

Kept all section headings and hard invariants, compressed duplicated prose:
Collaboration rules (priority, scheduled/recurring, dependency, information
channels), Search & Exploration, Tool Error Recovery, prompt-composition/handbook
explanation; aligned deferred-tool and skill wording with the new catalog.

Measured on the same task: system **30,292 → 25,273 chars (8,095 → 6,835 tokens)**.

### 4. State de-duplication and churn reduction

- When a `[State checkpoint]` is appended to the current request, its changed
  bodies are no longer re-sent in the same request's `[Live context]`.
- `[Your Attention State]`: removed relative elapsed label and recent-decision
  reasoning (they change every turn); focus/queue remain.
- `Concurrency Rules` split from dynamic `Concurrency Context`; static rules are
  checkpointed once. Handoff history capped at 2 recent entries (100 chars each),
  notebook at 3 entries (100 chars each).
- First request state payload **22,184 → 12,997 chars**; first user segment
  **6,058 → 3,569 tokens**. Follow-up live snapshot **2,117 → 833 chars**.

### 5. Correctness hardening

- Full vs delta live snapshots are distinguished by the delta note; delta-only is
  trusted only when a **full** snapshot remains. If compaction removed the full
  snapshot the next request re-sends full state.
- Under `retainLiveContext`, the durable state checkpoint's hashes are verified
  against current collapsed history; a missing checkpoint triggers fresh delivery
  and re-checkpointing (so compaction no longer leaves sections permanently omitted).
- `toolSchemaVersion` = 2 invalidates stale frozen schemas from the previous
  release once; sessions rebuild and persist the new tool surface on next turn.

## Measured effect (fresh session, same read-only task)

| metric | before | after |
|---|---:|---:|
| chat tool count | 76 | **43** |
| tool schema tokens | 22,162 | **14,436** |
| system prompt tokens | 8,095 | **6,835** |
| first request user tokens | 6,058 | **3,569** |
| first request estimated tokens | 36,315 | **24,840 (−31.6%)** |
| first actual input tokens | 39,563 | **27,559 (−30.3%)** |
| follow-up hit rate | 98.15% (52k input) | **99.22% (40.5k input)** |
| follow-up miss tokens | 964 | **316** |

Session: `cs_1bd0dd93d99e4d8a` / `sess_1797692043709_zpu85x` (first call is cold
after the prompt/schema change; later calls 97.8 / 96.4 / 86.7 / 88.3 / 99.1%).
Restart persistence and compaction/churn behaviors are covered by
`packages/core/test/cache-prefix-improvements.test.ts` (12 tests).

## Follow-up: tool-result limits

DSH's pruner defaults to 8,192 chars (4,096 head + 1,024 tail) and only runs at
pressure; Markus already offloads with a preview. Tightened Markus defaults:

- `TOOL_RESULT_OFFLOAD_CHARS`: 12,000 → **8,000** chars
- `file_read` auto limit: 500 → **300 lines**, 40,000 → **24,000 chars**
  (explicit `offset`/`limit` still reads any window)
- `grep_search`: default `max_results` 50 → **30**, `context_lines` 2 → **1**,
  output cap 30,000 → **16,000 chars**; explicit parameters still override.

`TOOL_SURFACE_VERSION` bumped to 3 because grep's default-value descriptions
changed, so previously frozen sessions refresh their schema once.

## Why native `defer_loading` / `tool_addition` is not wired yet

DeepSeek's official docs (2026-12) say **deferred tool loading is supported by the
Anthropic-compatible Messages endpoint (`/anthropic/v1/messages`) and Responses
API, but NOT by Chat Completions**. `defer_loading` is supported by
`deepseek-flash` (ignored by `deepseek-v4-pro`); loading is addition-only via
`tool_addition` blocks in a mid-conversation `system` message (or
`tool_reference` inside `tool_result.content`).

Markus's `deepseek` provider currently talks **Chat Completions** (`openai.ts`).
Therefore native deferred-tool loading cannot be enabled by adding a field to
the current request: it needs a new Messages-protocol adapter (including
thinking blocks/tool_use/tool_result replay) or a provider switch. This round
kept the working visible-catalog + stable-append behavior; the Messages adapter
is the next architectural step if we want zero header rewrite on activation.
