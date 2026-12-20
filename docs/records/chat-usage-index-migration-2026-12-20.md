# Chat usage metrics: startup index migration (2026-12-20)

## Diagnosis

The composer/usage metrics were recomputed from the raw activity logs on every
`GET /api/sessions/:id/cache-metrics` request (session footer) and each
`?messageId=` request (assistant bubbles). With a production-shaped database
(`agent_activity_logs` 4.04M rows, `execution_stream_logs` 4.84M, `work_units`
2,011, 13GB file), `EXPLAIN QUERY PLAN` showed:

```text
|--SCAN l                         -- 4M-row agent_activity_logs
|--SEARCH a USING INDEX ...
`--SEARCH w USING INDEX ...
```

There was no index on `work_units.address_ref`, so each session metrics call
did this full scan twice (`llm_request` rows + the new `tool_end` timing
aggregate). Direct sqlite: ~1.1s per scan. HTTP `cache-metrics` measured
1.6–12.7s and is synchronous (`node:sqlite` DatabaseSync), so it blocked the
Node event loop and delayed unrelated endpoints (`/messages` 17ms normal →
1.5–4.6s while blocked). The metrics aggregate is not stored; only raw usage
rows are persisted (plus branch `inheritedUsage`/`usageSnapshot`).

Secondary, pre-existing: `ChatTeamSidebar` loads last-message previews with an
N+1 loop — one `sessions.listByAgent` + one `getMessages(..., 1)` per agent
(~88 message-preview requests in a fresh page load; 250 total resources).

## Fix (startup, backward-compatible)

`packages/storage/src/sqlite-storage.ts` — in `openSqlite`'s existing
post-column-migration idempotent index block:

```sql
CREATE INDEX IF NOT EXISTS idx_work_units_address ON work_units(address_ref);
```

- Runs on every startup for old **and** fresh databases; `IF NOT EXISTS` makes
  it idempotent, no `user_version` bump is needed because no rows are rewritten.
  This is the same mechanism already used for `idx_agent_activity_logs_wu`,
  `idx_agent_activities_mailbox`, etc.
- No manual DB edit and no destructive migration. Existing rows/history are
  untouched; only an index is added.
- Test: `packages/storage/test/work-unit-address-index.test.ts` builds a legacy
  DB without the index, opens it through `openSqlite`, checks the index is
  added, the legacy row is preserved, repeated opens are safe, a fresh DB gets
  it, and `EXPLAIN QUERY PLAN` uses `idx_work_units_address` instead of
  `SCAN l`.

After startup (index created by migration):

```text
|--SEARCH w USING INDEX idx_work_units_address (address_ref=?)
|--SEARCH a USING INDEX idx_agent_activities_wu (work_unit_ref=?)
|--SEARCH l USING INDEX idx_activity_logs_activity (activity_id=?)
```

Measurements right after:

- `cache-metrics` session: 0.7–1.6ms (was 1.6–12.7s)
- `cache-metrics?messageId=`: 0.7–1.0ms
- `/messages`: 0.7–1.0ms
- fresh headless Team load: footer ready ~6.0s, DOM content loaded ~3.3s
  (was ~10–20s with the full scans), 250 resources total.

## Follow-up: request fan-out batching

After the index removed the slow full scans, the remaining page-load fan-out
was batched as well:

- **Sidebar previews** — new `POST /api/sidebar-previews`
  (`{agentIds, channels}`) performs the same reads in-process: for each agent
  `listSessionsPaginated(..., 50)` + latest-message preview (same text cleanup
  as the old per-agent path) + earliest `createdAt`; for each team channel the
  latest message. `ChatTeamSidebar` now uses it for both the agent and team
  previews instead of `listByAgent` + `getMessages(...,1)` per agent and
  `channels.getMessages` per team.
  - 97 agents + 13 channels: batch endpoint measured **~15ms**; the old path
    produced **~200 HTTP requests** on a cold Team page load.
  - Frontend call count for a fresh Team load: **250 → 65 total resources**;
    `/api/sessions/:id/messages` fan-out **88 → 1**; the two batch preview calls
    replace the 97×2 + 13 calls.
- **Per-bubble usage** — new `POST /api/sessions/:id/message-usages`
  (`{messageIds}`) resolves loaded bubbles in one request using the same
  `resolveMessageCacheMetrics` path (including branch `usageSnapshot` hydration
  and ownership checks). `SessionCacheBadgeHost` now calls
  `getMessageUsageBatched` ([messageUsageBatch.ts](../../packages/web-ui/src/lib/messageUsageBatch.ts)),
  which coalesces every bubble mounting in the same tick into one request per
  session.
  - 2-bubble test session: **2+ independent cache-metrics?messageId calls → 1
    message-usages call** (3ms for 2 ids); a session with many loaded bubbles
    sends one request rather than N.
- Headless re-measure after both batches: total resources **65**,
  `/api/sessions/:id/messages` **1**, `message-usages` **1**, `cache-metrics`
  **2** (footer + one refresh), sidebar-previews **2** (agents + channels).
  DOM content loaded ~3.25s, footer ready ~6.05s.
  The slowest remaining resources in that trace are the JS bundles
  (`vendor-markdown` ~3.2s, `index` ~2.4s) and unrelated initial endpoints
  (~2.1s `/api/agents`, `/api/notifications`, `/api/approvals`); metrics and
  sidebar previews are now milliseconds.

Tests: `messageUsageBatch.test.ts` (3) + updated `SessionCacheBadgeHost.test.tsx`
(5) + full web-ui suite **223 files / 2396 tests** passing; lint/guard/security
pass. The legacy-DB index test remains in
`packages/storage/test/work-unit-address-index.test.ts`.
