# Chat double-bubble: same-session queued human_chat items become two turns

> Status: implemented (branch `fix/chat-double-bubble-turn-supersede`)
> Date: 2026-12-21
> Incident session: `cs_5c0cc25382b347e7` (Team Chat, Secretary)

## 1. Symptom

The owner sent a message in Team Chat and the UI rendered **two assistant bubbles**
for what looked like one turn:

| bubble | content head | tools row |
|---|---|---|
| A | 「桌面端验证完了，清单已出。总结：…」 (835 chars) | ✓ 53 tool calls · 251.4s |
| B | 「登录那段是个插曲，解释一下：…」 (639 chars) | (none) |

DB (`chat_messages`, session `cs_5c0cc25382b347e7`) shows both rows are real
assistant replies, each with its own `streamId` and its own `workUnitRef`:

| id | role | created_at | streamId | workUnitRef |
|---|---|---|---|---|
| cm_1bf7ae80 | user | 11:30:37 | — | — |
| cm_55b8de40 | user | 11:31:10 | — | — |
| cm_b6ea4f66 | assistant | 11:39:21 | d3bf0e92… | `session:cs_5c0cc25382b347e7:r2` |
| cm_dfe889e0 | assistant | 11:39:30 | 115df5d3… | `session:cs_5c0cc25382b347e7:r2` |

(The earlier "orphan append row without streamId" diagnosis was a misread of the
`$blob` externalisation: after resolving the blob, **both** rows carry full
turn identity.)

## 2. What actually happened

`mailbox_items` for the session:

| item | queued | started | completed | work_unit_ref |
|---|---|---|---|---|
| mbx_f21fc628 | 11:08:37 | — | caught_all (stale_signal) | r1 |
| mbx_6532eea6 (user msg @11:30:37) | 11:30:37 | 11:39:21 | 11:39:30 | r2 |
| mbx_7d643999 (user msg @11:31:10) | 11:31:10 | 11:31:40 | 11:39:21 | r2 |

1. User msg #2 arrives while turn r1 is still streaming. The frontend's
   "interrupt and resend" path cancels the in-flight stream (`cancelProcessing`)
   and enqueues a **new `human_chat` item** (`mbx_6532eea6`).
2. `heuristicDecision` R0 refuses to `merge` a new `human_chat` into a
   `human_chat` whose `cancelToken.cancelled` is set ("user aborted; the new
   message should become a fresh turn"). So the new item just **queues**.
3. 33 s later user msg #3 arrives; same thing: cancel + a **second queued
   `human_chat` item** (`mbx_7d643999`).
4. The r1 item finally yields and is dropped (cancelled). The queue now holds
   **two** queued `human_chat` items for the same session. `insertSorted`
   orders same-priority items LIFO (newest first), so msg #3 runs first, then
   msg #2.
5. Result: **two turns, two assistant rows**, in reverse order — and both turns
   computed the same `workUnitRef` round (r2).

## 3. Root cause (R2)

**Invariant broken: at most one *queued* `human_chat` item exists per
(session, sender).**

The "a newer user message supersedes an older pending one" rule existed **only**
for the *running* item (attention R0 `merge`), and that rule is intentionally
switched off exactly when the user interrupts. There is **no rule** for *queued*
`human_chat` items, so every interrupt leaves a stale queued item behind, and
each stale item becomes its own turn (its own LLM call, its own assistant row).

`prepareChatTurnWorkUnit`'s round collision (`Math.floor(priorMessages/2)+1`)
is a secondary effect of the same bug: two turns for one "round" only happens
because two turns were created.

## 4. Fix

In `AgentMailbox.enqueue()` (the single mailbox write point), before an incoming
`human_chat` item is inserted:

- find queued (`status === 'queued'`) `human_chat` items with the **same
  `metadata.dbSessionId`** and **same `metadata.senderId`** (missing session id
  ⇒ skip, conservative);
- fold their content into the incoming item in arrival order
  (`older\n\n---\n\nnewer`, the separator `mergeByEntity` / `consolidateGroup`
  already use), and mark the older item `merged` (`mergedInto = new item id`);
- resolve the older item's `runtime.responsePromise` with `'[merged]'` so its
  SSE / HTTP handler cannot hang (same settlement contract as heartbeat
  collapse and the R0 merge path).

One item ⇒ one turn ⇒ one assistant row, content in the user's own order.

## 5. Boundaries / what is deliberately not changed

- Different sessions never merge (each session keeps its own turn).
- Different senders (same session) never merge.
- Items without `dbSessionId` (explicit new-session or unknown session) never
  supersede — same conservative rule as the R0 merge condition.
- Already-claimed (`processing`) items are untouched (they are not in the queue).
- R0 `merge` (running turn) and the cancel-skip rule are unchanged.
- No change to `persistAssistantMessage`: both rows in the incident were
  legitimate writes from two distinct turns; the persistence layer is not a
  second writer.

## 6. Test plan (red first)

`packages/core/test/mailbox-human-chat-supersede.test.ts`

1. two queued `human_chat` items, same session + sender → only the newest stays
   queued; content = `old\n\n---\n\nnew`; the older is `merged` with
   `mergedInto` = newest id.
2. same session, **different sender** → both stay queued.
3. **different session** → both stay queued.
4. item without `dbSessionId` → no supersede.
5. the superseded item's `responsePromise.resolve` is called once with
   `'[merged]'`.
6. a dequeued (processing) older item → not touched by the new enqueue.

## 7. Verification (local, same order as CI)

- `npx vitest run packages/core/test/mailbox-human-chat-supersede.test.ts` — 3 red first
  (supersede / `[merged]` settlement / processing untouched), then 6/6 green.
- `npx vitest run packages/core/test/mailbox` — 30 files, 275 tests, all green.
- `npx vitest run packages/core/test/attention` — 8 files, 106 tests, all green.
- `npm run typecheck` — exit 0 (`tsc -b` + web-ui `tsc --noEmit`).
- `npm run lint` — 0 errors.
- `node scripts/architecture-guard.mjs` — pass (28 hits, all whitelisted; 35/35 invariants).
- `node scripts/security-guard.mjs` — ok.
- `npm run test` — 10885 passed; 2 failed, both pre-existing / external and unrelated
  to this change:
  - `packages/cli/test/commands-start-integration.test.ts > auto-runs quickInit when config is missing`
    (documented pre-existing red: 60000ms timeout),
  - `packages/core/test/multimodal-providers.test.ts > SiliconFlow multimodal > generates image with Kolors model`
    (live external API: `CU_EXCEEDED: Credits exhausted`).
- `npm run test:web-ui` — 226 files, 2409 tests, all green.
