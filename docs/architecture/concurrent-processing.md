# Concurrent Processing

> **2026-12-24 — CLI-only tool transport:** business tools are now invoked through `markus tool list/describe/call` and skills through `markus tool skill ...`; `discover_tools` was retired. Sections below that mention `discover_tools` describe the prior native disclosure mechanism. Current rules: [tool-system.md §1.4](./tool-system.md).

> Status: **implemented** · Last updated: 2026-11-22 (sticky entity→worker routing, §3.4)
> Scope: how a single agent processes **multiple mailbox items / sessions at once**
> through a pool of isolated workers, while preserving factual consistency.
> Design origin: the original design memo (rationale, alternatives, phase plan) — superseded by this
> document and retired; recoverable from git history.

Related docs: [mailbox-system.md](./mailbox-system.md) (queue, priority, attention),
[architecture.md](./architecture.md) (runtime overview),
[streaming-and-reattach.md](./streaming-and-reattach.md) (streaming, stop / reattach),
[cognitive-architecture.md](./cognitive-architecture.md) (attention & cognition),
[state-machines.md](./state-machines.md) (task/requirement FSM).

---

## 1. Overview

By default Markus models an agent as a **single-threaded cognitive entity**: every
stimulus flows through one mailbox and the attention controller focuses on one item at a
time. That serialisation is deliberate — it is what keeps the agent's beliefs about the
world consistent.

**Concurrent processing** relaxes *where* the serialisation happens, not *whether* it
happens. When enabled, an agent runs a **pool of N worker loops**, each a full but
independent consumer of the same mailbox:

- Workers run in **parallel across different entities** (different task, requirement,
  conversation, or user).
- Within any single entity, processing is still **strictly serial** — enforced by an
  *entity-affinity lock* in the mailbox.
- Workers do not share mutable session state: each mounts its own
  [`SessionWorkspace`](../../packages/core/src/session-workspace.ts) via `AsyncLocalStorage`.
- Worker activity is made visible to every other worker through a persistent
  **concurrent handoff log**, injected into the system prompt.

The invariants are simple to state:

> **Concurrency only ever happens *between* entities. A single entity is never
> processed by two workers at the same time.**
>
> **An entity's work is handled by its *owner* worker — the one that first claimed
> it — across turns, not just within one turn.** Rotating workers inside an entity
> buys no parallelism (the mutex already serialises it) and only pays costs: context
> rebuild, cold prompt cache, lost in-flight continuity. Stickiness is the default;
> liveness overrides it under the explicit rules of §3.4.

`maxWorkers = 1` reproduces the pre-concurrency behaviour exactly — that is the
compatibility floor and the regression contract.

---

## 2. Configuration

Stored under the `agent` section of `~/.markus/markus.json` and surfaced in
**Settings → Concurrent Processing** (see `packages/web-ui/src/pages/Settings.tsx`).

```jsonc
{
  "agent": {
    "concurrent": {
      "enabled": true,          // master switch — DEFAULT ON (maxWorkers=3)
      "maxWorkers": 3,          // 1 = serial (identical to legacy); 1–10
      "conflictPolicy": "auto"  // auto = requeue & retry; report = emit conflict event
    }
  }
}
```

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `enabled` | boolean | **`true`** | Master switch. `false` forces serial mode (worker count 1). |
| `maxWorkers` | number | **`3`** | Worker count, clamped to `[1, 10]`. `1` = serial. |
| `conflictPolicy` | `'auto' \| 'report'` | `'auto'` | Behaviour when a worker meets a locked entity. |

### Unified concurrency gate (one knob, two limits)

`maxWorkers` is the **single source of truth** for how much concurrency an agent has.
It drives *both* limits, which used to be two independent and mutually contradicting
knobs (`maxWorkers` vs `profile.maxConcurrentTasks`, defaulting to 1):

| Limit | Derived value | Where |
|---|---|---|
| Attention worker count | `enabled ? clamp(maxWorkers, 1, 10) : 1` | `AttentionController.setWorkerCount` |
| Task-execution concurrency | `min(worker count, profile.maxConcurrentTasks ?? worker count)` | `TaskExecutor → TaskQueue` |

Consequences:

- **No more drift.** `Agent.applyConcurrency()` is the one entry point (constructor and
  the live `AgentManager.concurrentConfig` hot-update both call it), so the worker pool
  and the task queue can never disagree.
- **`min`, never `max`.** Task concurrency can never exceed worker concurrency, so
  `maxWorkers = 1` still implies fully serial task execution (the equivalence contract
  holds without a special case).
- **`profile.maxConcurrentTasks` is now a ceiling, not the gate.** It can only make task
  concurrency *tighter*. Leaving it unset means task concurrency follows `maxWorkers`
  (previously it silently stayed at 1, so three workers would pick up three task items
  while the queue admitted one — the other two workers blocked, and task throughput was
  pinned at 1).
- **Turning concurrency off really turns it off.** Previously the live-update path only
  applied `enabled: true`, so unchecking the switch left running agents at their old
  worker count until a restart.

**Default-value note.** The runtime default is *enabled with 3 workers*. The type
declaration (`packages/shared/src/types/agent.ts` → `AgentConcurrentConfig`), the
settings API (`packages/org-manager/src/api-server.ts`), and the Settings UI all agree on
this. To run serially, explicitly set `"enabled": false` (or `maxWorkers: 1`).

Changing the setting at runtime calls `AttentionController.setWorkerCount(n)`, which
restarts the worker pool to apply the new count — no agent restart required.

---

## 3. Architecture

```
                     ┌────────────────────────────────────────────┐
 AgentMailbox ──────►│        AttentionWorkerPool (N workers)      │
 (priority queue,    │                                            │
  entity locks)      │  worker 1 ── dequeueAsync() ──► item A      │
                     │  worker 2 ── dequeueAsync() ──► item B      │
                     │  worker 3 ── dequeueAsync() ──► item C      │
                     └───────────────┬────────────────────────────┘
                                     │ each worker runs an isolated
                                     │ SessionWorkspace (AsyncLocalStorage)
                                     ▼
                    processFocusedItem(item)  — unchanged state machine
                                     │
             ┌───────────────────────┼────────────────────────┐
        entity lock            handoff log             tool write lock
     (mailbox, per entity)  (JSONL, per agent)     (agent-level FIFO)
```

### 3.1 Worker pool — `packages/core/src/attention.ts`

Serial mode launches one `runLoop` (`workerCount === 1`). Concurrent mode launches
`launchWorkerPool()`, spawning one `concurrentWorkerLoop(workerId, gen)` per worker.

Each `concurrentWorkerLoop` is a **pure consumer**:

```
while (running) {
  item = await mailbox.dequeueAsync();          // one item, never repeats
  keys = mailbox.entityKeysOf(item);            // ≥1 key; falls back to system:{agentId}
  if (!mailbox.lockEntities(keys, item.id)) {   // multi-key, all-or-nothing
      mailbox.putBack(item);                    // busy → back off & retry
      await sleep(250 + min(retryCount,8)*250);
      continue;
  }
  const ws = delegate.getWorkerWorkspace(workerId);
  await sessionWorkspaceStore.run(ws, () => processFocusedItem(item));
  mailbox.unlockEntities(keys, item.id);
}
```

<!-- verified-against-code: 2026-09-11, packages/core/src/attention.ts:798-806, packages/core/src/mailbox.ts:437-489 -->

Design choice — **"concurrency without interruption" (Scheme A)**: the worker loop
deliberately does **not** run triage, LLM deliberation, or interrupt/preempt logic.
Those remain the serial `runLoop`'s job. This keeps the concurrent path small and
predictable: a worker only ever dequeues, locks, processes, unlocks, and loops.

**Skipping judgement does not mean skipping the books.** The original wording let
"no deliberation" swallow "no recording" as well, and the cost was measured on
2026-11-18: a full day of 116 inputs produced 3 ledger rows, all `drop`, while 388
execution epochs ran. The ledger had become a refusal log — every `pick` was
recorded inside `runLoop`, which the worker pool never enters.

The invariant now is structural rather than per-path: **`processFocusedItem` is the
single recording execution point**, and both loops call it. A worker cannot process
an item without leaving a `pick` row, because there is no second place to put it.

```plantuml
@startuml
skinparam componentStyle rectangle
skinparam defaultTextAlignment center

title One recording execution point, two loop paths

rectangle "runLoop (workerCount = 1)" as Serial {
  card "dequeue" as S1
  card "pre-triage\n(purge + consolidate)" as S2
  card "coalesce window" as S3
}

rectangle "concurrentWorkerLoop × N (workerCount > 1)" as Conc {
  card "dequeueAsync" as C1
  card "lockEntities\n(entity ∪ session keys,\nall-or-nothing)" as C2
  card "conflict → putBack\n+ 250+retry×250ms backoff" as C3
}

rectangle "processFocusedItem" as Shared #LightGreen {
  card "recordDecision('pick', source='rule')\n**only writer**" as P1
  card "delegate.processMailboxItem\n(the LLM turn)" as P2
  card "terminal projection\n(complete / requeue / bounce)" as P3
}

database "agent_decisions" as Ledger

S1 --> S2
S2 --> S3
S3 --> P1
C1 --> C2
C2 --> P1 : lock acquired
C2 --> C3 : any key held
C3 --> C1
P1 --> P2
P2 --> P3
P1 --> Ledger
@enduml
```

- `workerCount === 1` → the original `runLoop` is used verbatim (no behavioural drift).
- Worker state (current focus, processing start time, in-flight user cancel) is held
  per worker in `workerStates: Map<number, AttentionWorkerState>`.
- `gen` (loop generation) guards against stale loops: bumping the generation makes the
  old pool drain and exit before a new pool starts.
- Aggregate status: any worker non-idle ⇒ agent not idle (`activeWorkerCount()`,
  `getStatus()`).

### 3.2 Session state isolation — `packages/core/src/session-workspace.ts`

Every mutable field that used to be a **single value on the Agent instance** is moved
into a per-worker `SessionWorkspace`:

| Workspace field | Replaces (agent-level single value) |
|---|---|
| `workerId` | — (new; worker identity) |
| `currentSessionId` | `Agent.currentSessionId` |
| `currentTaskId` | `Agent.currentTaskId` |
| `currentInteractingUserId` | `Agent.currentInteractingUserId` |
| `activeScenario` | `Agent.activeScenario` |
| `pendingInjections` | `Agent.pendingInjections` |
| `activeStreamToken` | `Agent.activeStreamToken` |
| `currentActivity` | `AgentState.currentActivity` |
| `processingMailboxItemId` | `Agent.processingMailboxItemId` |
| `lastInjectedActivityType` | dedup hint for injected activities |
| `turnModelOverride` | per-turn model pick |
| `volatileState` | per-turn volatile prompt tail (time, mailbox summary, status, memories…) — rebuilt deterministically on every turn |
| `toolSticky` | `Agent.toolSticky` (recent/activated tool schema names) |
| `activatedSkills` | `Agent.activatedSkillInstructions` (skill instruction bodies) |

The last two rows were found the hard way (2026-09-16). Both were **keyed by session but
stored on the Agent instance** — an incoherent combination: with N workers handling N
sessions, all workers share one object, so every session switch reset it. Consequences:
the emitted `tools` schema drifted call-to-call (a cache-prefix break, since tool schemas
serialise ahead of the system prompt), and a `discover_tools` activation could vanish
mid-session — the documented `discover_tools → think → discover_tools` spiral. The skill
map additionally leaked in **serial** mode, since it was neither keyed nor reset: a skill
body activated in session A stayed in every later session's system prompt.

**Rule:** assembly state that is keyed by session must also be stored per worker. The
session key is retained (not dropped) so that, in serial mode with one root workspace,
switching sessions still drops the previous session's state instead of leaking it.

Guard test: `agent-worker-scoped-state.test.ts` — two workspaces on different sessions must
not clobber each other's sticky tools in either order, and a skill activated in session A
must be absent from session B in both serial and concurrent modes.

The workspace is bound to the async call chain via a process-level
`AsyncLocalStorage` (`sessionWorkspaceStore`). Code that previously read
`this.currentSessionId` now reads `this.workspace.currentSessionId`, so awaited
continuations inside a worker always see *their own* state.

- **Serial mode**: all processing shares `rootWorkspace` — semantically identical to the
  old instance-level fields.
- **Concurrent mode**: each worker mounts a distinct workspace; `currentActivity` no
  longer overwrites across workers, and live activities are aggregated by
  `Agent.getLiveActivities()`.

### 3.3 Mailbox changes — `packages/core/src/mailbox.ts`

Two additions make the queue safe for multiple consumers:

1. **Broadcast wake-up.** `dequeueAsync()` parks waiters in `idleWaiters: Set<() => void>`
   instead of a single resolver; `wakeIdleLoop()` wakes *all* of them. Each woken worker
   re-runs `dequeue()`, and the `shift()`-style splice gives mutual exclusion — exactly
   one worker wins each item. The arm-before-recheck pattern prevents lost wakeups.

2. **Entity-affinity locks.** `entityKeysOf(item)` → `lockEntities(keys, holder)` /
   `unlockEntities(keys, holder)`. The worker locks **every** entity dimension of an item
   at once (all-or-nothing), and `dequeue()` skips any item that shares a locked key, so
   two workers can never hold the same entity:

   ```
   entityKeysOf(item):            // ≥1 key, never empty
     task:{taskId}                 ← payload.taskId / metadata.taskId
     req:{requirementId}           ← payload.requirementId
     conv:{dbSessionId|sessionId}  ← metadata.dbSessionId / metadata.sessionId
     user:{senderId}               ← metadata.senderId
     channel:{channelKey}          ← payload.extra.channelKey (a2a_message)
     system:{agentId}              ← fallback when no concrete entity resolves
   ```

   The per-type scope list is **declarative** — `MAILBOX_TYPE_REGISTRY[type].policy.affinity`
   in `@markus/shared`, resolved by `resolveEntityKeys` — so no item type is left unkeyed:
   `a2a_message` locks its work unit, and `heartbeat` / group chats fall back to
   `system:{agentId}` (serial within one agent). The key convention matches the
   pre-existing `consolidateByEntity` merge logic. (`entityKeyOf()` / `lockEntity()` /
   `unlockEntity()` survive as single-key conveniences for logging / handoff, but locking
   always goes through the multi-key API.)

   <!-- verified-against-code: 2026-09-11, packages/core/src/mailbox.ts:437-489, packages/shared/src/types/mailbox.ts:102-118 -->

### 3.4 Sticky entity→worker routing — ownership, not just exclusion

**Problem (observed 2026-11-22).** The entity-affinity lock is a *mutex*: it answers
"may two workers touch this entity **at the same time**?" (no). It does not answer
"**which** worker should handle this entity's next item?" — `dequeueAsync()` was a
broadcast race, so any idle worker won. A real conversation (`cs_0203031913ba4072`)
bounced worker 3 → 1 → 2 across four turns. Every bounce re-orients a fresh worker,
rebuilds the session context, and risks a cold prompt cache — for zero parallelism
gain, because the entity was serialised anyway.

**First principles.**

1. Workers exist to parallelise *across* entities. Within an entity the mutex already
   serialises, so worker rotation inside an entity is pure cost.
2. Therefore ownership must persist **across turns**: first successful claim assigns
   the entity to that worker; later items of the same entity are claimable only by it.
3. **Liveness is a hard invariant and beats stickiness.** An item must never starve
   while capacity is idle. Stickiness yields under exactly three conditions (below).
4. One fact, one writer, one enforcement point: ownership lives in the mailbox next
   to `entityLocks`, enforced inside `dequeue(workerId)` — the same place the lock
   filter already runs. Worker liveness is owned by the attention controller, which
   supplies a probe; the mailbox never guesses worker state.

**Ownership key = the item's *primary* entity key** (`entityKeysOf(item)[0]`), not the
full key set. `req:` / `user:` are *coordination* dimensions: pinning them would nail
every task of a requirement (or every session of a user) to one worker and destroy
cross-entity parallelism. The mutex still locks **all** keys; ownership pins only the
continuity dimension. A `user:`-primary item (no task/req/conversation resolves) gets
no owner at all.

**Claimability rule** — `dequeue(workerId)` skips an item unless, for its ownership key:

| Owner state | Rule |
|---|---|
| unowned / self | claimable; a successful claim (re)assigns ownership |
| owner **idle** | not claimable by others — the owner is awake and will take it |
| owner **busy**, item waited < `STICKY_STEAL_GRACE_MS` (30 s, from `queuedAt`) | not claimable — wait for the owner |
| owner **busy**, item waited ≥ grace | **steal**: any idle worker may claim; ownership transfers; logged as `mailbox.sticky_transfer` (reason `steal`) |
| owner **gone** (not in the live pool) | immediate transfer, no grace (reason `owner-gone`) |
| no probe installed | claimable (fail-open: liveness first) |

**Lifecycle.** Ownership is in-memory and epoch-scoped: `launchWorkerPool()` calls
`resetEntityOwnership()` and installs a fresh probe (`gone` if the id is not in
`activeWorkerIds`, else `idle`/`busy` from the worker's state). Persisting ownership
across restarts would claim a warmth that no longer exists. Serial mode
(`dequeue()` / `dequeueAsync()` without a `workerId`) neither filters nor records —
the §6 equivalence contract is untouched.

**Wake-up correctness** (three places where stickiness could have introduced stalls):

- `idleWaiters` is keyed by worker id, so the unicast wake (`review_request`) prefers
  the **owner's** registered waiter; the deterministic hash remains the fallback.
- `dequeueAsync(workerId)` arms a **timed wake** at the earliest steal deadline among
  items blocked only by a busy owner — a steal never depends on an unrelated event.
- The lost-wakeup recheck (`hasRunnableItem(workerId)`) uses the same claimability
  predicate as `dequeue`, so a worker never spins on items it may not claim.

**Trade-offs (deliberate, documented).**

- Head-of-line latency: while its owner is busy elsewhere, an entity's item waits up
  to the grace window even if other workers are idle. That is the price of continuity;
  30 s bounds it.
- A steal transfers continuity — unavoidable when liveness demands it — and is always
  observable (`mailbox.sticky_transfer`), never silent.
- Items whose entity is *currently locked* are skipped by the pre-existing lock filter
  before ownership is consulted; when the owner finishes, the unlock broadcast lets the
  owner reclaim first (its `dequeue` runs in the same synchronous continuation).

<!-- verified-against-code: 2026-11-22, packages/core/src/mailbox.ts (entityOwners/dequeue/dequeueAsync/wakeIdleLoop), packages/core/src/attention.ts (launchWorkerPool/concurrentWorkerLoop) -->

## 4. Consistency model

Concurrency is safe only if every worker can reason about what the others are doing.
Three mechanisms provide that.

### 4.1 Concurrent handoff log — `packages/core/src/concurrent-handoff.ts`

A lightweight, ordered, append-only log. Each worker writes one line at key lifecycle
points:

| `kind` | When | Purpose |
|---|---|---|
| `declared` | worker starts an item | declares intent (history only — **never** read as "still running") |
| `done` | worker finishes / fails | summary of result + leftovers |
| `conflict` | worker meets a locked entity | surfaces contention |

- **This log is history, not state.** A `declared` record means "at some past moment I
  started this"; it never expires on its own, so it cannot answer "who is working on X
  right now". The old `inFlight()` helper tried to reconstruct liveness from
  `declared`/`fact` records without a matching `done`, and the prompt rendered those as
  "in progress" — which is how the same conversation once appeared under both "in
  progress" and "completed" in a single prompt, making a worker announce "another worker
  is handling this" and stop (2026-11-17 incident). `inFlight()` is deleted.
- **Authoritative liveness lives elsewhere**: `AttentionController.getActiveClaims()`
  returns the live snapshot (workers that hold the entity lock and are mid-turn). No other
  code path may claim that an entity is occupied.
- The JSONL file **compacts** once `HANDOFF_COMPACT_THRESHOLD = 512` lines accumulate:
  the in-memory ring buffer is rewritten wholesale, so the file is bounded by
  `HANDOFF_MAX_KEEP + threshold` instead of growing without limit for the process
  lifetime. Records `id`s combine `Date.now()` + an instance token + a process-monotonic
  counter, so ids stay unique across instances *and* within a single millisecond.
- `clear()` **truncates** the file (`writeFileSync(path, '')`). The previous
  `appendFileSync(path, '')` wrote zero bytes without truncating, so `load()` after a
  restart resurrected records that had been "cleared".
- The log's lifetime is synced to the worker count: `applyConcurrency()` calls
  `syncHandoffLog()` (create + `load()` when crossing into worker > 1, drop when falling
  back to serial). Previously a hot-update from serial → concurrent never created the
  log, so `getConcurrentContext()` silently returned nothing.

### 4.2 Prompt injection — `packages/core/src/context-engine.ts`

`buildSystemPrompt` appends a **`## Concurrency Context（并发上下文）`** block when
concurrency is active and more than one worker is running. It contains two clearly
separated halves:

- **who is holding something right now** — `liveClaims`, i.e. the live snapshot from
  `AttentionController.getActiveClaims()`: worker id, the actual lock keys it holds
  (`conv:` / `session:` / `task:` …) and the item type. Deliberately **content-free**:
  occupancy is a structural fact, and shipping the item body would leak one session's
  text into another session's prompt.
- **handoff history** — the most recent terminal records (`done` / `conflict`, own records
  filtered, capped). Rendered under a heading that says explicitly that history does not
  mean "occupied".
- three consistency rules — *do not assume exclusive cognition*, *only entities listed
  under "currently held" are off-limits; a name that merely appeared in history is free to
  take*, *report conflicts instead of overwriting*.

The block keeps a **fixed shape**: when nothing is held it prints an explicit `（无）` line
instead of dropping the section, so the prompt never changes template with the data and a
worker can tell "nothing is held" from "this section was not injected". It is injected into
the **volatile** segment only, so the stable prompt prefix (and its cache) is untouched.

### 4.3 Tool write lock — `packages/core/src/agent.ts` + `packages/core/src/resource-locks.ts`

> **History:** this section previously described `withToolWriteLock(fn)` as an
> "agent-level FIFO promise chain". That was replaced by **resource-domain locks**;
> the text below is the current truth.

`Agent.executeTool` gates every write-semantic tool through
`ResourceLockRegistry.withLocks()` (`resourceLocks.ts`). Read-only tools do not take a
lock. The lock is released on the throw path too (no leak).

**Domain table** — `Agent.WRITE_TOOL_DOMAINS` is the single source of truth
(`agent.ts`). Each entry maps a tool to a mutual-exclusion domain, optionally keyed by an
argument so that *different* resources run in parallel:

> **Grain: resources, not tool names (2026-09-16).** A domain keyed by tool name lets one
> resource have two non-conflicting write paths. Two real cases fixed:
> ① `update_notebook` was registered under domain `notebook` while its alias
> `update_working_memory` lived under `working-memory` — both write the **same** Map
> (`Agent.writeNotebookEntry`), yet they were judged non-conflicting, so the lock did
> nothing. (The alias has since been **removed** and the tool renamed `notebook_upsert`;
> the resource-key fix below is what makes any such duplication impossible.)
> ② `file_write knowledge.md` took `fs:<path>` while `memory_update` took
> `memory` — the same file, two mutually non-exclusive paths, so a hand edit could be
> **silently overwritten** by the next in-memory whole-file rewrite.
> Both are fixed by resolving tools to a **resource key** via
> `packages/core/src/lock-resources.ts` (`AGENT_MEMORY_RESOURCE_DOMAIN = 'agent-memory'`,
> `memoryResourceForPath()`, `memoryResourceLock()`). Table entries for memory tools now
> carry `{ domain: 'agent-memory', resource: 'knowledge' | 'notebook' }`, and
> `Agent.resourceLocksFor(toolCall, opts)` rewrites an `fs`-domain lock into the memory
> resource lock when the path names an agent memory file (`knowledge.md`, `NOTEBOOK.md`,
> `state.md`, `role/ROLE.md`, `role/HEARTBEAT.md`). Note: `state.md` has **retired** as a
> supported medium — it was folded into the `NOTEBOOK.md` `system` tier (2026-09-16, see
> [memory-system.md](./memory-system.md) §10.2); the lock mapping remains only to cover
> legacy files still on disk (one-shot migration writes).
> Invariant pinned by `packages/core/test/lock-resource-keys.test.ts`: **same resource ⇒ same lock key**
> (incl. aliases and the `file_write` route), while distinct
> resources still run in parallel.

| Domain | Keyed by | Examples |
|---|---|---|
| `'*'` | — (global exclusive) | `apply_patch` with unknown write-set (conservative fallback) |
| `background-session` | — (single registry) | `process` |
| `packages` | — (single install path) | `package_install`, `hub_install` |
| `shell-session` | shell session key (per execution context, `shellSessionIdFor`) | `shell_execute` |
| `fs` | normalized path | `file_write`, `file_edit`, `apply_patch` (per `patches[].file`), `shell_execute` / `background_exec` static write targets, `generate_image`, `office_generate` |
| `task` / `requirement` / `workflow` / `project` / `deliverable` / `milestone` | entity id | `task_update`, `requirement_update_status`, `workflow_run`, `deliverable_update`, `milestone_assign` |
| `terminal` / `browser` | terminal id / page id | `exec_terminal`, `click`, `navigate_page` |
| `a2a-out` | target agent / channel | `agent_send_group_message`, `agent_start` / `agent_stop` / `agent_update`, `feishu_send_message` / `feishu_send_image` |
| `agent-memory` | **resource key** (`knowledge` / `notebook` / `identity` / `state`) | `memory_save`, `memory_update`, `memory_update_longterm`, `memory_delete`, `notebook_upsert` / `notebook_clear`, `file_write` / `file_edit` on an agent memory file |
| `session`, `schedule`, `llm-config`, `org`, `ui`, `mailbox-admin`, `notify` | single resource or item id | `session`, `team_update`, `defer_mailbox_item`, `notify_user` |

**Classification is closed and test-enforced.** `Agent.isWriteTool` is *default-deny*:

1. name ∈ `WRITE_TOOL_DOMAINS` → write (fine-grained domain);
2. name ∈ `TOOL_LOCK_FREE` → **never locked** (pure readers; see below);
3. otherwise → write with domain `tool:<name>`.

Two important subtleties:

- **`TOOL_LOCK_FREE` must stay exempt.** `request_user_input` / `request_user_approval`
  **block on a human**, and `spawn_subagent(s)` run for minutes. If they took `'*'`, the
  entire agent's writes would freeze for the whole wait. This is asserted by a test.
- **Pure local meta tools must stay exempt too.** `discover_tools` only touches this
  agent's in-memory tool-visibility sets and answers in 0–4 ms (measured over ~800
  calls). It was classified as a write tool until 2026-10-29, so it queued behind any
  `'*'` holder: one live `discover_tools` call reported **112.4 s** of "tool time" of
  which **112.4 s was lock wait** (it finished 3 ms after the concurrent
  `shell_execute` released `'*'`). Lesson: a tool whose own work is nanoseconds must
  never inherit global serialisation — the reported duration becomes a lie about the
  tool. Regression: `test/agent-write-lock.test.ts` → "discover_tools 不得排队等全局写锁".
- **Shell/patch locks are resource-derived, not capability-derived (2026-11-22).**
  `shell_execute` / `apply_patch` / `background_exec` used to take `'*'` for the whole
  command duration. A worker polling CI with `sleep 210` froze every write tool of every
  other worker: `session` rename waited **151.9 s**, `git diff --stat` waited **148.6 s**
  (actual work: 10 ms / 93 ms — DB activity-log evidence, 08:33–08:39 UTC). Now
  `shell_execute` locks its persistent shell process (keyed per execution context via
  `shellSessionIdFor` — the SAME formula the executor uses) plus statically parsed write
  targets (`extractShellWriteTargets`); `apply_patch` locks each `patches[].file`;
  `background_exec` locks its command's write targets at dispatch. The default shell
  session is per-conversation, so concurrent workers no longer share one shell process
  (cap `SHELL_MAX_SESSIONS_PER_AGENT = 16`, one-shot spawn fallback at the cap).
  Residual: implicit writes of arbitrary programs (build output) are statically
  unknowable — the platform guarantees only *decidable* mutual exclusion, exactly as
  with lock-free readers; workspace isolation and branch discipline cover the rest.
  Regression: `test/agent-write-lock.test.ts` → “纯读/纯等待的 shell_execute 不再冻结其他 session 的写工具”.
- **Gateway tools must not take `'*'` (2026-12-26).** `process` / `hub_install` /
  `package_install` were registered `'*'` ("can touch any resource"), but a CLI-gateway
  call is *always* nested inside `shell_execute`'s `shell-session` lock — and `'*'`
  conflicts with every domain — so the nesting check rejected them 100% of the time
  through the gateway (native direct calls were fine). They don't actually touch any
  resource: `process` mutates the background-session registry, the two installers the
  install artifacts. Both now take dedicated single-resource domains
  (`background-session`, `packages`): same-kind calls stay serialised, but they no
  longer collide with `shell-session` / `fs`. Regression:
  `test/gateway-global-lock.test.ts`.
- **Unknown tools get `tool:<name>`, not `'*'`.** MCP/skill/dynamically-registered tools
  are capability-unknown, but serialising *all* of them against *all* writes would break
  the platform's "multiple tool calls in one turn run in parallel" contract and stall the
  20 MCP tool families we ship. Per-name mutual exclusion keeps two concurrent calls to
  the *same* tool serialised (the common intra-tool race) while different tools stay
  parallel. The residual (an unknown tool writing the *same file* as a concurrent
  `file_write` is not mutually excluded) is listed in §7.
- **Nesting is fail-fast, not deadlock.** `LockNestingConflictError` is thrown when a
  call chain requests a lock conflicting with one it already holds (`resource-locks.ts`).
  The old `pump()` counted the chain's *own* locks as conflicts and would **hang
  forever**; granting instead would silently weaken `'*'` exclusivity (another chain's
  locks are not rolled back). A loud error is the only safe of the three.

**Session persistence under concurrency.** `MemoryStore.saveDebounce` is keyed by
`session.id` (`memory/store.ts`). A single instance-level timer meant worker B's save
cancelled worker A's pending write, silently dropping A's session from disk until the
next save. Session files, by contrast, are per-session (`sessions/<id>.json`), so
cross-session writes do not race.

**`knowledge.md` is NOT safe by "synchronous read-modify-write".** Each individual
`readFileSync`/`writeFileSync` is synchronous, but a *logical* update is
read → transform → write, and synchronous code still yields between those steps
whenever the read-modify-write spans an `await` — which it does on the dream-cycle
path. Concretely (see §4.9 defect registry):

- Tool-path writes (`memory_save` / `memory_update` / `notebook_upsert`) take the
  `agent-memory:<resource>` lock (`knowledge` / `notebook`), so they mutually exclude.
- The dream cycle (`consolidateMemory` → `dreamConsolidateMemory(entries)`, whose result
  lands through the store's write APIs) runs from a timer, **outside any tool
  call**, and therefore **outside any lock**. A concurrent `memory_update` could land
  between the dream's read and write and lose one of the two updates. (The old
  `pruneMemoryMd()` → `compressLongTermMemory()` tail of this pipeline was removed —
  `consolidateMemory()` now runs only the dream cycle.)

Fixed by wrapping the whole dream-critical section in
`resourceLocks.withLock(memoryResourceLock('knowledge'), …)`, so the dream cycle and
tool-path writes now share one exclusion key.

**The notebook has a second, subtler concurrency hazard: normalization writes.**
Once the notebook gained TTL + entry caps, "apply the invariants" became a
**mutating** step (it evicts). Doing that at injection time — the obvious place,
because that is where the entries are rendered — means *reading the prompt mutated
agent state*, so two concurrent workers rendering their prompts could both evict and
both persist, and the loser's write would resurrect entries the winner deleted.
It is therefore applied only at two race-safe points: **after load** (before any
worker starts) and **after every write** (already inside the writer, so serialized by
construction). Injection is then a pure read of already-legal state.

**Residual risk (backlog).** There is no *cross-process* mutex. Desktop and CLI
running the same agent concurrently can still interleave on `NOTEBOOK.md` /
`knowledge.md`. Fixing this needs a new process-coordination mechanism (file lock or
single-instance IPC) and is listed in §7.

### 4.9 Shared mutable state — inventory, defects, and their guards

A single agent instance serves several workers. Entity locks keep *different entities* apart,
but everything an agent holds **outside** an entity is shared. This inventory is the check-list
to consult before adding a writer.

| Shared state | Scope | Owner / write path | Protection |
|---|---|---|---|
| Notebook map + `NOTEBOOK.md` | per-agent | `Agent.writeNotebookEntry` (single write path), persist debounce w/ 10 s maxWait | `agent-memory:notebook` lock; normalize-on-load + on-write (never at render time) |
| `knowledge.md` (curated + observations) | per-agent | `MemoryStore` (`addLongTermMemory`, `enforceMemoryBudgets`, `removeLongTermSection`) | `agent-memory:knowledge` lock; atomic write |
| Handoff log | per-agent | `ConcurrentHandoffLog` | debounced flush; bounded ring (64) |
| Entity locks | per-agent | `mailbox.entityKeyOf` | in-process map — **not** cross-process |
| `ResourceLockRegistry` | per-agent | `withLocks` | in-process map — **not** cross-process |
| Activated skills | **per session/worker** | `SessionWorkspace.activatedSkills` | correct by construction — the model example to copy |

Defect registry (found 2026-09-16; each row is a *fixed* bug kept as a regression anchor):

| ID | Defect | Root cause | Fix | Guard |
|---|---|---|---|---|
| **P0-1** | two paths to the same notebook Map (formal name + alias) never excluded each other | lock granularity was the **tool name**, and the alias was registered under a different domain (`working-memory`) | both resolve to `agent-memory:notebook` via `WRITE_TOOL_DOMAINS.resource` (the alias was later removed and the tool renamed `notebook_upsert`) | `lock-resource-keys.test.ts` — resource key equality + live serialisation |
| **P0-2** | a hand edit to `knowledge.md` / `NOTEBOOK.md` could be **silently overwritten** by the next in-memory whole-file rewrite | `file_write` took `fs:<path>` while `memory_update` took `memory` — same file, two non-exclusive paths | `Agent.resourceLocksFor(tc, dataDir)` rewrites an fs lock into the memory resource lock when the path names an agent memory file | same file — `file_write`/`file_edit` key equality |
| **P0-3** | two OS processes (desktop + CLI) on the same agent have **no** mutual exclusion | `ResourceLockRegistry` and entity locks are in-process maps | **not fixed** — needs a process-level arbiter (file lock / single-instance election) | listed in §7 |

Invariant to preserve when touching this area: **same resource ⇒ same lock key** — same resource ⇒ same
lock key, *including aliases and the generic-file-tool route* — while distinct resources must
stay parallel (a test asserts notebook∥knowledge concurrency is 2, not 1).

## 5. Cancellation & streaming (Scheme B — directed cancel)

In serial mode, stopping a stream could target "the agent". Under concurrency that is
ambiguous — the wrong worker could be cancelled. The fix is a **directed cancel**:

- `cancelActiveStream(target?)` where `target = { itemId?, sessionId? }`.
- The caller (HTTP thread, which has **no** AsyncLocalStorage context of its own)
  resolves the owning worker via
  `AttentionController.findWorkerByItemId()` / `findWorkerBySessionId()`.
- Cancellation then runs *inside that worker's own workspace context* via
  `sessionWorkspaceStore.run(ws, () => cancelActiveStreamCore())`, so only the intended
  worker's stream is aborted.
- Frontend **stop** and **retry** paths pass a stable `sessionId` target so a stop in one
  session tab never touches another tab's in-flight stream.

See [streaming-and-reattach.md](./streaming-and-reattach.md) for the stream lifecycle.

## 6. Serial-mode equivalence (the regression contract)

`maxWorkers = 1` must be byte-for-byte equivalent to the pre-concurrency runtime:

| Concern | Serial (worker = 1) | Concurrent (worker > 1) |
|---|---|---|
| Loop | original `runLoop` | `concurrentWorkerLoop` × N |
| Workspace | shared `rootWorkspace` | one per worker |
| Attention/triage/deliberation | full pipeline | not run in worker loops |
| Decision recording (`pick`) | `processFocusedItem` | `processFocusedItem` — **same execution point** |
| Entity lock | no-op (no contention) | enforced |
| Handoff log | written on lifecycle (harmless) | injected into prompts |
| Status | instance-level | aggregated across workers |

This equivalence is the reason the refactor could land incrementally (state isolation
first, workers second) and is asserted by the existing serial test suites.

## 7. Known limitations

These are deliberate trade-offs, documented rather than hidden:

1. **Entity-key coverage is per-entity, not global.** `entityKeysOf` covers `task:` /
   `req:` / `conv:` / `user:` / `channel:` and always returns ≥1 key — unresolved items
   (`heartbeat`, group chats without a channel) fall back to `system:{agentId}` — so
   `a2a_message`, `heartbeat`, and group chats **are** entity-locked. The remaining gap is
   the *shared* surface: two workers on **different** entities can still run multi-step
   read-modify-write flows across the same *shared* files or global memory concurrently,
   guarded only by the *soft* signal in the handoff log, not a hard lock. Extending
   coverage to a global write arbiter is an architecture-level follow-up.

   <!-- verified-against-code: 2026-09-11, packages/core/src/mailbox.ts:437-451, packages/shared/src/types/mailbox.ts:83-118 -->

2. **Tool write lock granularity.** `withToolWriteLock` serialises a *single tool call*,
   not an entire task/flow. It narrows but does not eliminate cross-tool interleaving.
   Two further residuals are explicit:
   - **Dynamic tools are capability-unknown.** A tool outside the builtin registry gets
     domain `tool:<name>` (§4.3), so it is not mutually excluded from `file_write` /
     `shell_execute` even if it mutates the same resources. Builtins are safe because a
     test asserts every one of them is classified.
   - **`background_exec` / `process` are protected at *dispatch*, not for the job's
     lifetime.** `background_exec` locks its command's static write targets (fs domain)
     at dispatch; `process` keeps its `background-session` domain for the consumption
     action. The spawned process
     then runs outside the lock and may write files concurrently with other workers.
     Treat long background jobs as a handoff-log *fact*, not as lock-covered.
     `process poll/log` shares the domain: the lock covers the *consumption* action
     (marking the result consumed + resolving the callback entry). In-turn delivery
     (`injectTurnDelta`) consumes the row inside the turn loop, not at tool dispatch.

3. **Write-lock nesting is fail-fast.** A call chain that requests a lock conflicting
   with one it already holds raises `LockNestingConflictError` (§4.3) instead of
   deadlocking. Channel that error into the model's tool result; do not retry the
   identical call.

4. **Backstop timeout cancellation is best-effort.** When `processFocusedItem`'s backstop
   timeout fires, it cancels the in-flight stream and requeues the item. If the underlying
   transport has already detached, an orphaned turn could still complete side effects
   before the requeued item runs — a small double-side-effect window. (Noted in the code
   comment in `attention.ts`.)

5. **Conflict back-off.** Under `conflictPolicy: 'auto'`, a worker that loses the entity
   lock backs off for `250ms × (1 + min(retryCount, 8))` before retrying, instead of
   busy-waiting. `report` additionally emits an `agent:entity-conflict` event.

6. **Cost.** N workers can mean up to N concurrent LLM calls. `maxWorkers` (default 3)
   is the cost ceiling; low-value items can still be aggregated/merged by the mailbox.

7. **Locking is in-process only (P0-3).** `ResourceLockRegistry` and the entity-lock map are
   per-process structures. Two OS processes serving the same agent (desktop app + CLI) can
   therefore both take the "same" lock and interleave writes to `knowledge.md` /
   `NOTEBOOK.md` / the handoff log. Atomic file writes bound the damage (a torn file is never
   parsed back) but do not prevent a lost update. Closing this needs an architecture-level
   mechanism — file-based advisory locks or single-instance election — and is tracked as its
   own piece of work; see [memory-system.md](./memory-system.md) §10.3.

## 8. Testing

Concurrency-specific suites under `packages/core/test/`:

| File | Covers |
|---|---|
| `attention-concurrent.test.ts` | worker pool start/stop, directed cancel, conflict policy |
| `mailbox-concurrent.test.ts` | broadcast wake-up, entity lock/unlock, key derivation |
| `mailbox-sticky-routing.test.ts` | ownership establishment, idle-owner exclusion, busy-owner grace + steal, gone-owner transfer, primary-key-only pinning, unicast owner preference, timed steal wake, serial-mode equivalence |
| `agent-concurrent-activity.test.ts` | per-worker `currentActivity` isolation |
| `agent-write-lock.test.ts` | domain-lock serialisation, per-path/per-entity parallelism, no-leak on throw, **write-tool classification totality**, lock-free HITL tools, unknown-tool per-name domain |
| `resource-locks.test.ts` | domain conflict matrix, FIFO fairness, reentrancy |
| `resource-locks-chain.test.ts` | **nested conflicting acquisition fails fast (no self-deadlock)**, cross-chain exclusion not weakened, parallel siblings still serialised |
| `concurrent-handoff.test.ts` | **`clear()` truncates disk**, **file compaction bound**, id uniqueness across instances, corrupt-line tolerance |
| `context-concurrency-notebook.test.ts` | **history never renders as "in progress"**, live claims render with lock keys + item type, notebook snapshot caps |
| `agent-concurrent-e2e.test.ts` | two chat sessions truly overlap, no session-id bleed, **two items of one session never run in parallel**, no dropped message |
| `memory-session-debounce.test.ts` | **per-session debounce isolation** (two workers' sessions both persist) |
| `attention-directed-cancel.test.ts` | `cancelActiveStream(target)` routing |

`worker = 1` equivalence is covered by the pre-existing attention/mailbox suites, which
continue to pass unchanged.

**Gap:** there is no end-to-end mock test that drives *two workers through two complete
session message chains in parallel*, nor a full regression for "two items of the same
entity arriving concurrently". Adding one is the recommended next hardening step.

---

> This document describes the system **as built**. For the original rationale,
> alternatives considered, and phase plan, see the design memo.
