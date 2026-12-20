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

## Remaining

The 88 sidebar `messages?limit=1` preview calls remain and are now the main
remaining page-load fan-out (plus ~3 `cache-metrics` calls for the open
session). A batch "sidebar previews" endpoint, batching per-bubble usage, and/or
short-lived aggregate caching are the next steps if more page-load speed is
needed. These are not part of this migration.
