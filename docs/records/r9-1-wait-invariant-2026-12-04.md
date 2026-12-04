# R9-1 — one execution point for "this wait must come back"

Status: implemented (0.13.0 · R9-1). SSOT for problem/evidence/acceptance is requirement
`req_eca662503bf243a6f744b2fd`; this record explains the design and the test plan.

## Symptom (measured 2026-12-04)

An agent could say "I am waiting" and then never come back. Not theoretical: the CTO's own
runtime had four `rest` subscriptions with `expiresAt: null` (`~/.markus/logs/runtime-2026-12-01.log`,
`sub_mx44f0x2_2`, `sub_mx4ajzyb_2`, `sub_mx4alauw_2`, `sub_mx4jd41r_1`, all `wakeOn: mailbox-any`).
The notes said "wake me and I will rest again" — the intent was to wake, the subscription had no
deadline, so the 60s `trigger-expiry` sweep had nothing to sweep and only a new mailbox item could
ever wake the agent.

Second observable: a rest storm — `agt_22b9cc65…` registered five subscriptions (4h/8h/6h/8h) in
eleven seconds (2026-12-04 11:13:49–11:14:00). Nothing deduplicated them.

## Root cause (R2 — one invariant, several execution points)

"This wait has at least one wake cause" is a module-level claim (see the header of
`packages/core/src/trigger.ts`), but no code enforced it:

1. `trigger.ts` computed `expiresAt = ttl > 0 ? at + ttl : null` — the platform *offered* a
   permanent sleep. `tools/trigger.ts` documented the same capability in the tool schema
   (`timeoutMs: 0 = no expiry`), so an agent could ask for it explicitly.
2. `dispatch()` also compared `expiresAt` against now before matching — a **second expiry
   judgment** in the matcher, copied across semantics (matching asks "does this item satisfy the
   condition", expiry asks "has the deadline passed").
3. `subscribe()` keyed by subscription id only — N waits per agent were legal, so the storm had no
   structural stop.

The fix deletes the capability instead of guarding its symptoms: an unbounded wait becomes
**unrepresentable**, and expiry gets exactly one owner.

## Design

### 1. The type says it

`Subscription.expiresAt` is now `number` (was `number | null`). "Never expires" is not a value any
caller can write, so `sweepExpired` and every future reader need no null branch. TypeScript pointed
at every former null-consumer; none were left on purpose.

### 2. `TriggerRegistry.subscribe()` — the only writer, validated at construction

* `timeoutMs` omitted → `SUBSCRIPTION_DEFAULT_TTL_MS` (registry default). `Agent#restOn` keeps its
  own explicit default (`DEFAULT_REST_WINDOW_MS`, 8h) — one policy per layer, both explicit.
* `timeoutMs` present must be a **finite number > 0**. `0`, negative, `NaN` and `Infinity` are
  rejected with `InvalidWaitError` carrying an actionable message.
* **Policy decision: reject, do not clamp.** Clamping would silently rewrite the agent's stated
  window — the platform deciding content (R4). A rejected wait returns a machine-readable error to
  the tool, so the agent can retry with a valid window and learns the rule from the failure.
* The wake-cause invariant is therefore structural: `expiresAt` is always set, so every wait has at
  least one wake cause (its deadline), and `wakeOn` only adds an earlier one.

### 3. At most one wait per agent — new declaration supersedes the old

`subscribe()` removes every existing subscription of the same agent before inserting the new one and
returns `{ subscription, superseded }`. `Agent#restOn` logs the superseded ids (`rest superseded a
previous wait`) so the replacement is observable, not silent. This is the structural stop for the
rest storm: five `rest` calls in one turn leave exactly one wait, the last one declared.

Supersession (not rejection) is the correct semantic because `rest` is a *statement of current
intent* — the newest statement is the true one; refusing it would leave the agent parked on a stale
condition.

### 4. Expiry has one execution point

`dispatch()` no longer looks at `expiresAt`; it is a pure predicate over the wake condition plus the
`once` rule. `sweepExpired()` is the only place that compares `now >= expiresAt`, driven by the
agent's single `trigger-expiry` clock source (`TRIGGER_EXPIRY_SWEEP_INTERVAL_MS`, 60s).

Consequence worth naming: between the deadline and the next sweep (≤60s) a matching item still
matches, and the agent is woken by the real event instead of the expiry notice. That is the better
wake of the two, and it can happen only once because the subscription is consumed. No timer is
introduced per subscription; the clock source stays the single sweep.

The cross-semantics guard from #516 (`if (!sub.wakeOn) return` in the expiry handler) stays deleted.
`wakeForTriggerMatch` keeps its `if (!sub.wakeOn) return` — there it is *match* semantics ("a wait
without a condition matches nothing"), and it is now commented as such so it cannot be copied onto
the expiry path again.

## Test plan (red first)

New file `packages/core/test/wait-invariant.test.ts`:

| # | Assertion | Fails before the change because |
|---|---|---|
| 1 | `rest` tool with `timeoutMs: 0` returns `status: 'error'` and registers no wait | before: `status: 'resting'` with `expiresAt: null` |
| 2 | registry `subscribe({timeoutMs: 0 \| -1 \| NaN \| Infinity})` throws | before: creates an unexpiring wait |
| 3 | every created subscription has a finite numeric `expiresAt` | before: type allowed `null`, value was `null` for 0 |
| 4 | two `rest` calls through the live Agent (real assembly: tool → `restOn` → registry) leave exactly one wait, the last one | before: two waits |
| 5 | the first (superseded) wait's condition no longer matches | before: both alive, first still fires |
| 6 | `dispatch` matches an expired-but-unswept wait (expiry is not the matcher's business) | before: dispatch silently dropped it → a second expiry judgment existed |

Existing suites updated for the new `subscribe()` return shape (`{subscription, superseded}`):
`trigger-subscription.test.ts`, `rest-expiry-wake.test.ts`.

Falsification (recorded in the delivery note): remove the `ttl > 0 && Number.isFinite` guard and
tests 1–3 go red; restore `dispatch`'s expiry comparison and test 6 goes red; drop the supersession
loop and tests 4–5 go red.

## Boundary

* Persistence and restart recovery: **R9-2**. This cut keeps waits in memory.
* UI contract ("waiting for what / back by when", unbounded waits in red): **R9-3**. With this cut
  the UI can no longer receive an unbounded wait from the runtime at all.
* No mailbox semantics change (nothing here touches enqueue/match/reply). No per-subscription timer.
