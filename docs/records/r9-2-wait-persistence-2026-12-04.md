# R9-2 — A declared wait must survive process death

Card: `tsk_a7c0adda35ea56127dcf992d` · Requirement: `req_eca662503bf243a6f744b2fd`
Branch: `task/r9-2-wait-persistence` (stacked on R9-1 `task/r9-1-wait-invariant`, `88171bba`)
Date: 2026-12-04

## 1. Symptom

R9-1 made "a wait always has a deadline" structurally true: `Subscription.expiresAt` is a
finite number and `TriggerRegistry.subscribe()` rejects a non-positive lifetime. That fixed
*permanently silent* waits. It did not fix *lost* waits.

A declared wait lives only in `TriggerRegistry.subs`, a plain `Map`. `Agent#stop()` calls
`clearSubscriptions()` (`agent.ts`), so an agent-level restart drops every wait without a
trace; a process restart drops them by definition. After that nobody is responsible for
coming back: no row, no log line that a later process can act on, no wake.

Measured on 2026-12-04: the live runtime log contains `Agent is resting on a condition`
lines with numeric `expiresAt`, and the running process holds them in memory only. The
`agent_subscriptions` table does not exist.

## 2. Root cause (R1 — one fact, two lifespans)

The wait is a fact with exactly one owner in memory and no durable copy. The moment the
process or the agent stops, the fact is destroyed while the *promise it represents*
("I will come back") is not revoked. The observable failure is silence, which is
indistinguishable from "nothing to do".

This is not an expiry problem (R9-1 closed that) and not a prompt problem. It is a
durability problem: the single writer of the fact (`TriggerRegistry`) writes to a store
that does not outlive it.

## 3. Design

### 3.1 One writer, one write-through port

`TriggerRegistry` stays the only code that mutates a wait. It gains an optional
persistence port (`SubscriptionPersistence`), exactly the shape
`PendingCallbackRegistry` already uses for scheduled wakeups:

```ts
export interface SubscriptionPersistence {
  save(sub: PersistedSubscription): void;   // upsert; one row per agent
  remove(id: string): void;
  loadAll(): PersistedSubscription[];
}
```

Write-through happens inside the four mutations that already exist, so no new execution
point is introduced:

| mutation | durable effect |
|---|---|
| `subscribe()` (construction, also supersede) | `save(new)`; `remove(each superseded)` |
| `dispatch()` consuming a `once` wait | `remove(id)` |
| `consume(id)` (agent cancelled the wait) | `remove(id)` |
| `sweepExpired()` | `remove(id)` for each expired |
| `clearAgent(agentId)` (explicit cancellation) | `remove(id)` for each |

There is no second writer: nothing else in the codebase writes the table. The DB is a
write-through mirror of the registry, not an independent source that a reader could
disagree with.

### 3.2 The durable shape cannot represent the invalid state either

R9-1's lesson was "make the invalid state unrepresentable". Applied to storage:

```sql
CREATE TABLE IF NOT EXISTS agent_subscriptions (
  agent_id   TEXT PRIMARY KEY,        -- one wait per agent, enforced by the schema
  id         TEXT NOT NULL UNIQUE,
  wake_on    TEXT,                    -- JSON WakeCondition; NULL = deadline-only wait
  note       TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,        -- NOT NULL on purpose: no "never expires" row
  once       INTEGER NOT NULL DEFAULT 1,
  fired_at   INTEGER
);
```

`agent_id` as the primary key is the durable form of "one wait per agent": a duplicate
row cannot be created, so recovery needs no de-duplication rule (which would be a second
interpretation of the invariant). `expires_at NOT NULL` means a row without a deadline is
not expressible, matching the in-memory type.

### 3.3 Recovery goes through the same construction entry

`setPersistence()` loads rows and rebuilds them **by calling `subscribe()`** with
`now = created_at` and `timeoutMs = expires_at - created_at`. Therefore:

- the same `InvalidWaitError` validation applies to restored rows; a corrupt row
  (`expires_at <= created_at`) is skipped with a loud `warn` and never becomes a live wait
  that can never end;
- the restored subscription lands in the same map, is listed by the same `list()`, and is
  expired by the same `sweepExpired()`. There is no "recovery path" with its own rules.

A row whose deadline passed while the process was down is restored as-is; the first sweep
sees `now >= expiresAt` and wakes the agent. Coming back late is a turn; staying silent is
the bug this card removes.

Optional `id` on `SubscribeInput` exists for this one caller so the restored wait keeps its
identity (the id appears in status surfaces and logs). It does not create a second way to
construct a wait without a deadline — validation is unchanged.

### 3.4 `stop()` must not delete a wait that has not expired

`Agent#stop()` no longer calls `clearSubscriptions()`. Stopping an agent is "this process
stops serving", not "the agent no longer waits": the row survives and the next start
restores it. Explicit cancellation still exists and still deletes (`clearSubscriptions()`
remains the cancellation API, called by removal/cleanup paths).

Where a wait must be dropped with the agent, It is dropped at `AgentManager.removeAgent()`
— the point where the agent itself ceases to exist — so the table cannot accumulate rows
for agents that are gone.

### 3.5 Wiring

Two creation paths exist for an agent (`createAgent`, and `restoreAgent`/startup). Both go
through `AgentManager.applyWorkUnitPort`, so subscription persistence is injected in the
same place with the same guard discipline (`if (!port) return`, then a `setXxx` on the
agent) — a test double without the new setter must keep working.

`StorageBridge` exposes `subscriptionRepo`; `setStorage()` (where
`pendingCallbackRegistry.setPersistence` already happens) is the assembly point.

## 4. Test plan (red first)

`packages/core/test/wait-persistence.test.ts` (in-memory fake port; behaviour, not source
text):

1. a declaration writes through (one row; `agent_id`, id, `expires_at`, `wake_on`, note);
2. a superseding wait leaves exactly one row, and the old id is gone;
3. a matched `once` wait removes its row; `consume()` removes its row; `clearAgent()`
   removes its rows; `sweepExpired()` removes its row;
4. restore rebuilds id / deadline / condition / note and the restored wait is expired by
   the same `sweepExpired()`;
5. a corrupt restored row (`expires_at <= created_at`) is skipped, not turned into a live
   wait (fails loudly without crashing the boot);
6. restoring a wait whose deadline already passed → the next sweep wakes it;
7. no port configured → registry works exactly as before (no crash, no behaviour change).

`packages/storage/test/agent-subscriptions.test.ts` (real `DatabaseSync` in a temp dir):

8. save/loadAll round-trip including `wake_on` JSON and the deadline-only (NULL) case;
9. two saves for one agent leave one row (PK), i.e. the durable "one wait per agent";
10. `remove()` deletes only its row;
11. fresh vs upgraded schema equality: an existing pre-R9-2 database, after `init()` twice,
    has the same logical column shape as a freshly created one (compare
    `(name, type, notnull, dflt_value, pk)` sorted by name — never `PRAGMA` raw output or
    `cid`), and existing rows in other tables are untouched.

Falsification (each must turn the corresponding test red):
- drop the `save` call in `subscribe`;
- drop the restore loop in `setPersistence`;
- drop `remove` from `sweepExpired` (row leak: a wait fires, the row stays, and a restart
  resurrects an already-fired wake).

## 5. Real-machine probe

Unit tests cannot show "the process died and the wait was still there". The probe is two
separate Node processes over one real SQLite file produced by the real storage layer:

- **A**: open a probe data dir, `init()` the real `SqliteStorage`, build a real
  `TriggerRegistry` with the real repo, subscribe with a short TTL, read the row back with
  an independent reader (`sqlite3` CLI, not the repo), then exit the process (simulated
  crash: no cleanup call).
- **B**: new process, same file, build the registry again, assert the wait is restored with
  the same id and deadline, then `sweepExpired()` past the deadline and assert it wakes and
  the row disappears.

Agent-level: `Agent#stop()` no longer clearing is covered by an agent-level test on the real
wiring (a real `Agent` with a fake port, `stop()`, then the row still present). A *process*
restart of the real serving instance is not run from inside the agent (it would kill this
runtime); the probe above stands in for it, and the operator-facing statement is: nothing
is required from a human — the restart happens on the next deploy.

## 6. Boundaries

- Does not change the wake semantics pinned by R9-1 (`sweepExpired` remains the only expiry
  judge; `dispatch` still never judges expiry).
- Does not add a timer per subscription; expiry still rides the single agent clock.
- Does not change the mailbox contract, tool schemas, or API response shapes. Status
  surfaces (`R9-3`) will read the same in-memory registry, now restorable.
- Does not change `clearSubscriptions()` semantics as the explicit cancellation API.
- No `merge` to main, no tag, no publish.
