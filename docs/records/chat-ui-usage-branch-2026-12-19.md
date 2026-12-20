# Chat UI: per-turn usage, branch conversation, composer stats

Modelled on DSH 0.3.0-rc.4's chat UI (read-only source inspection):

- DSH `TurnTailNodeView` / `MessageIconActions` put copy → branch → `用量 {total} tok` → clock
  under the latest completed assistant turn; `TurnUsagePanel` derives total prompt+output
  from the turn's durable usage events.
- DSH `StatsPills` + `ContextMeter` mount in the composer dock:
  `{turns} 轮 {steps} 步 · {tps} tok/s` and `{total} tok · 缓存命中 {pct}%` + context ring.
  `turns` = turns with a closed step; `tps` = Σ output / Σ decode time; cache % never rounds a
  partial hit up to 100%; context % = latest prompt / window.
- DSH `session.fork` copies the complete event prefix at a **latest completed turn** boundary;
  the child is a new session, inherits history, and is renamed `Title (1)`.

## Implemented in Markus

### Backend

- `session-cache-metrics.ts` now returns `turnCount` (user messages in `chat_messages`),
  `stepCount` (= `llmCalls`), summed `durationMs`, `tokensPerSec` (output tokens ÷ LLM request
  duration), and `totalTokens` (prompt-side + output), in addition to the existing cache
  buckets. `duration_ms` is read from `agent_activity_logs.metadata` alongside the existing
  llm_request fields.
- `POST /api/sessions/:id/fork` (body `{messageId}`):
  - accepts only the **latest** assistant message of a session and rejects streaming/error/empty
    replies (409) or non-assistant messages (400);
  - copies the chat-message prefix with fresh ids and original timestamps; preserves metadata
    except streaming markers;
  - asks the agent's `forkMemorySessionForBranch(parentDb, childDb)` to clone the rich memory
    session (tool calls/results/synthetic state messages, slots, compaction summary) into the
    child's memory id, so the next turn does not rebuild a thin user/assistant context from DB;
  - writes branch metadata (`kind:'branch'`, `parentSessionId`, `sourceMessageId`,
    `inheritedMessageCount`, `memorySessionId`), title `Title (n)` (incrementing an existing
    trailing number), and returns the child descriptor;
  - inherits usage like DSH's forked-log projections: `metadata.inheritedUsage` snapshots the
    parent's aggregated usage (calls/tokens/cache/duration/context), and each copied assistant
    message carries `usageSnapshot` so its `用量` bubble still resolves in the child. The
    child's `turnCount` naturally counts copied user messages; `stepCount`/tokens add inherited
    + new calls. Blob-externalized message metadata is hydrated through `getMessage` when the
    raw SQL fallback cannot see inside the pointer;
  - ownership follows the existing session-access rule (owner/admin or same user).
- `SqliteChatSessionRepo.appendMessage` gained an optional `createdAt` for copied branch rows.
- Per-bubble attribution no longer depends on execution-stream segments existing: assistant
  messages now persist `metadata.workUnitRef` (SSE success/error/partial and non-stream
  `persistChatTurn`), and `forMessage` first checks that structural link. For old plain-text
  assistant replies with no link it falls back to the round-derived `session:<id>:r<round>`
  work unit; user messages are excluded from that fallback.

### Frontend

- `TurnUsageBadge` + `SessionCacheBadgeHost`: under each assistant bubble, shows
  `用量 1.2M tok` (turn total = prompt + output aggregated over the turn's work unit) next
  to the existing cache/usage badge. Tooltip carries total/calls/input/output/cache read.
- `MessageActions` gained a branch button (`建分支会话` / `Branch conversation`), rendered only
  for a completed, non-error/empty/stopped **last** assistant reply in a direct chat.
  `Team.tsx` calls `api.sessions.fork`, inserts the child session, and switches to it via the
  existing `switchSession` (which loads the inherited message history; the parent stays intact).
  The latest assistant action row is always visible (like DSH `data-actions-reveal`); older
  rows stay hover-revealed as before.
- `SessionUsageFooter` below the composer displays:
  - `{turnCount} 轮 {stepCount} 步 · {tokensPerSec} tok/s`
  - `{formatCompactTokens(totalTokens)} tok · 缓存命中 {pct}%`
  - context ring + `{contextUsedPct}%`
  - It refetches on message/stream state changes and polls every 2.5s while a turn is running;
    hidden when there is no provider-reported usage.
  - Cache percentage uses DSH's honest rounding (99.6 stays 99.6, never 100).
  - A branch child's footer includes the inherited usage (`inheritedUsage` merge), so the
    stats do not disappear when a branch is opened.
- All new strings are translated in all seven locales
  (`zh-CN`, `en`, `ja`, `ko`, `fr`, `de`, `es`); number grouping and decimal
  separators follow the active locale via `Intl.NumberFormat` (e.g. `240.059`
  and `99,6` in German), and the locale parity/static-key tests cover the new keys.

## Semantics / limitations

- "步" = LLM calls (`llmCalls`), not tool calls; "轮" = user messages in the session.
- `tok/s` here is `outputTokens / total LLM request duration` — DSH uses time-to-first-token to
  message-end (decode-only); Markus does not persist first-token timestamps yet, so this is a
  lower, wall-request-based approximation.
- Only the latest completed assistant reply is branchable (same UX boundary as DSH's turn-tail
  button). Branch copies chat prefix + rich memory; inherited turns' usage is not attributed to
  the child's cache metrics (the child's first new call counts as its own llm_request).
- Like/dislike feedback, inline dialogs/popovers and copy/share additions are intentionally not
  ported; existing copy/retry/remember actions remain.

## Verification

- `npm run typecheck` pass; web-ui suite **222 passed files / 2389 passed tests** (3 skipped);
  `session-cache-metrics.test.ts` 13 passed; cache badge/host + usage footer tests passed.
- Live API: `POST /api/sessions/cs_1bd0dd93d99e4d8a/fork` returned child
  `cs_7e5146a29fca4a5d`; child copied 4 chat messages but its cloned memory session held 33
  messages. A follow-up in the child produced a call with **33 messages** in context (rich
  history preserved), and its cache metrics returned turnCount/stepCount/durationMs/tokensPerSec/
  totalTokens. Full node suite: 704/705 files passed; one unrelated CLI `quickInit` integration
  test times out in this environment (fails in isolation too).
- Per-bubble checks after the attribution fix: old plain reply `cm_f797a9acdceb4a9f` returns
  1 call / 40,510 tokens (previously 0); branch-child reply returns 1 call / 43,593 tokens;
  user messages remain 0. `session-cache-metrics.test.ts` is now 14 tests passing.
- Headless Chrome walkthrough (isolated profile, own auth cookie; no user window touched):
  - opened `cs_22b8a014a2b14ba6` (branch `(3)`): both inherited assistant bubbles render
    `用量 199.5k tok` / `用量 40.5k tok` + cache badges, and the composer footer renders
    `2 轮 7 步 · 149 tok/s · 240.1k tok · 缓存命中 85% · 上下文 4%`;
  - clicked the visible `建分支会话` button; a new `(4)` child opened with copied history and
    the same inherited footer; DB confirmed `inheritedMessageCount=4`,
    `inheritedUsage.llmCalls=7`, and per-message `usageSnapshot`s;
  - `(5)`–`(6)` were created by repeated runs of the same click check. Test branches were
    left in the sidebar for inspection (delete them from the session list if unwanted).
- `session-cache-metrics.test.ts` now covers inherited snapshot parsing/merge (17 tests
  passing). Note: the CUA helper still reported `accessibility:false, screenRecording:false`
  even after the permission grant; the visual verification above used an isolated headless
  Chrome via CDP instead of the desktop window.

## Clickable composer stats (2026-12-20)

All three footer blocks are now trigger-anchored dialog buttons, matching DSH's
`StatsPills` + `ContextMeter` interaction:

- **Activity (`N 轮 N 步 · N tok/s`)** → `会话统计` dialog: model time (summed
  llm_request `durationMs`), tool time (summed `tool_end` `durationMs`), output speed (TPS).
- **Usage (`N tok · 缓存命中 N%`)** → `Token 用量` dialog: exact total, cache hit,
  uncached input (`promptTotal − cacheRead − cacheWrite`), cache read, cache write (when
  non-zero), output — the same bucket layout as DSH's session usage dialog.
- **Context (`N%` ring)** → `上下文已用 N%` dialog: percentage, `~used / window`,
  progress bar, latest-request prompt, context window, remaining tokens.
- Dialogs close on Escape, outside pointerdown, second click on the trigger, or switching
  to a sibling pill; each trigger has `aria-haspopup="dialog"` / `aria-expanded`.
  `SessionCacheMetrics` gained `toolMs` and `contextUsedTokens` (also carried through
  branch `inheritedUsage` snapshots and per-bubble usage snapshots).
- TTFT and system/tools/messages composition are not persisted by Markus yet, so those DSH
  rows are omitted rather than invented; the remaining rows are provider/DB facts.
- Headless clicks on `cs_1bd0dd93d99e4d8a` verified:
  - activity: `模型用时 13.7秒`, `工具调用用时 0.4秒`, `输出速度 149 tok/s`;
  - usage: `240,059 tokens`, cache hit `85%`, uncached `34,889`, cache read `203,136`,
    output `2,034`;
  - context: `上下文已用 4%`, `~40.5k / 1M`, latest request `~40.5k`, window `1M`,
    remaining `959.5k`;
  - Escape, second-click, and outside-pointerdown all closed the panel.

## Per-turn usage popover (2026-12-20)

The inline expanded cache/usage sentence under assistant bubbles was removed.
The bubble now renders only DSH's compact `用量 N tok` trigger; clicking it
opens the `本轮用量` dialog:

- header: database icon + `本轮用量`, exact total (`40,510 tok`), e.g. `本轮用量 40,510 tok`
- `提供方 / 模型`: resolved route label, e.g. `deepseek/deepseek-v4-flash`
- `缓存命中`: 1-decimal honest cache hit (99.2%, never rounded up to 100% on a miss)
- `未缓存输入`, `缓存读取`, `缓存写入`, `输出`: exact locale-grouped token counts
- closes on Escape, outside pointerdown, and a second click; trigger has
  `aria-haspopup="dialog"` / `aria-expanded`, dialog has `role="dialog"`.

Data: core `emitLlmRequestAudit` now records `routeLabel` (from
`getTurnRouteLabel()`) in `llm_request.metadata`; `SessionCacheMetrics.routes`
collects distinct labels. Old rows without `routeLabel` fall back to the
agent's currently resolved text route, best-effort. Branch inherited usage
snapshots carry `routes` too. `formatCacheHitPercent` gained an optional
`decimalPlaces` argument (per-turn dialog asks for 1, escalating precision so
`99.99` is not shown as `100`).

Tests: `SessionCacheBadgeHost.test.tsx` now covers trigger-only inline,
popover rows, 1-decimal cache hit, unknown (null) cache hit without fake 0%,
Escape/outside/second-click close; `SessionUsageFooter.test.tsx` covers
1-decimal rounding; `session-cache-metrics.test.ts` covers distinct route
collection.

## DSH source anchors (inside app.asar)

- `dsh-client-ui-chat/src/client/chat/{TurnTailNodeView,MessageIconActions,TurnUsagePanel,StatsPills}.tsx`
- `dsh-client-ui-chat/src/client/chat/{token-format,message-chrome}.ts`
- `dsh-client-ui-conversation/src/client/skeleton/{InputBar,ContextMeter}.tsx`
- `dsh-api-session-controller/src/commands.ts` (`fork`), `dsh-session/src/fork.ts`
- `dsh-token-meter/src/{turn-usage,usage-projection}.ts`, `dsh-session-stats/src/projection.ts`
