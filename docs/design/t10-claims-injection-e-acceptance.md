# T10 — Verification-Field Acceptance Contract (E1–E8)

Design record for **T10** (`tsk_b9c413e4ae0e15b35e2571e0`, core scope). This file is the
content anchor for the card's compressed E block: the card keeps an 8-line summary plus a
pointer here. Where this file and the card disagree on *detail*, this file wins; where they
disagree on **E3/E4 wording**, the program owner's ruling note of 2026-12-10 16:38:53 wins
and is quoted verbatim there.

Scope of the change: `packages/core/src/tools/fact-tools.ts` only. No type change, no export
change, no schema, no migration. The write-side rules (E3) live in `packages/org-manager`
and are owned by the data & governance engineer (`tsk_8e7a6861d01ebca1b221ab17`).

---

## E1 — Facts (measured twice: `refactor/agent-model-v1` @ f6b920f0 and T9 tip c487807a)

- `FactVerification` **already carries** `verified_at?: string` and `work_unit_ref?: string`
  (`packages/core/src/facts/fact-service.ts:26-38`) ⇒ this work changes no type, no export
  surface, no schema, no migration.
- `verify()` is the only place that stamps a verdict
  (`packages/org-manager/src/fact-service.ts:282-289`, `verified_at: this.now()`), and the only
  place that enforces `evidence_refs >= 1` (`:252-270`, C9-E).
- The inline path does nothing of the sort: `validate()` (main `:406-415` / T9 tip `:549-561`)
  only rejects self-verification, and `insert()` (main `:420` / T9 tip `:563`) stores
  `JSON.stringify(verification)` verbatim with no stamp.

## E2 — Defect (core side, fixed by this card)

`readVerification()` (`packages/core/src/tools/fact-tools.ts:39-52`) returns only
`result / verified_by / evidence_refs`, silently dropping `verified_at` **and** `work_unit_ref`.
Two write entry points share that parser: `fact_assert` (`:70` → `:130`) and `fact_supersede`
(`:70` → `:161`), so one fix covers both.

## E3 — Why "pass-through" must ship with "writer rejects" (hard ordering constraint)

Verbatim from the owner ruling (2026-12-10 16:38:53):

> Write-side card `tsk_8e7a6861` completes first; this card's E block lands on top of it. Both
> cards belong to a **single cumulative PR**, as two adjacent commits inside that PR.
> `blocked_by` can only express "first", not "same batch" — the batch is guaranteed by the
> single PR, and it must not be split into two PRs.

Rationale (three independent reasons, also from the ruling):

- **a.** Pass-through only, writer rules missing ⇒ any timestamp the model supplies lands in
  the database as-is (forgeable time) — worse than today's silent drop.
- **b.** Writer rules only, core still trimming ⇒ the model's keys are eaten at the tool layer,
  the writer's rejection can never fire, so the model treats a silent discard as success
  (silent false success — more insidious than a).
- **c.** The intermediate state (writer rules present, core still trimming) exists only inside
  the branch / cumulative PR; because both commits ship in one PR it **never reaches main**.

Core does **not** duplicate the rejection rule (validation has exactly one home, the writer).
Core's only obligation is to stop trimming, so the rejection can reach the model.

## E4 — Test shape: red first, then green (two legs)

**a. Rejection leg.** `fact_assert.execute` with `verification.verified_at` **or**
`verification.work_unit_ref` ⇒ `status: 'rejected'`, and **zero rows** in the database.
The assertion must bite row count / row state, not the error message string.
(Red form, on `red_base`: the fields are eaten and the row is created anyway.)

**b. Persistence leg.** With only `{result, verified_by, evidence_refs}` ⇒ the row is created;
assert **per key**: the three keys `deepEqual` a literal object, `verified_at` is a valid ISO
timestamp inside the closed interval `[t0, t1]` (stamped by the writer), and `work_unit_ref`
is `undefined`.

**Forbidden:** `deepEqual` on the whole `verification` object against a three-key literal —
after stamping it legitimately carries a fourth key, so whole-object equality turns into a
*new* false red. (Same family as "an assertion stricter than the contract is a false red".)

**c.** `fact_supersede` shares the same parser; at least one assertion of shape (a) or (b).

**d. Anchor discipline.** All of the above run on the `commit:<sha>` the write-side card
delivers, never on the `c487807a` tree dressed up as that commit; line numbers come from the
`<sha>:<line>` table delivered with it, never recomputed locally after a rebase.

**Red base (content anchor, not a timestamp).** `red_base` is the commit where this card's E
code exists and `tsk_8e7a6861`'s code does not — in practice: commit only the E block on top
of `c487807a`. Run leg (a) there and expect *row created, carrying the model-supplied
timestamp* = red; archive the test output plus `commit:<sha>`. Then rebase onto the write-side
card and rerun ⇒ rejected, no row = green. **Both readings go into `completion_evidence`;
green alone does not pass acceptance.**

## E5 — Exit matrix (other exits of the same promise, judged one by one)

1. `facts-block.toFactView` carries only `{result}` (`facts-block.ts:104-105`) —
   **deliberate trimming** (the context block only orders by verdict state). Do not "fix" it.
2. `thread-stage` carries only `{result, verifiedBy}` (`thread-stage.ts:131-133`) — deliberate
   trimming as well.
3. The admin fact-audit page **already** ships `verifiedAt` and `workUnitRef`
   (`api-server.ts:9495-9503`) ⇒ the UI is an existing consumer: this fix moves inline-verified
   rows from "always empty" to "populated". The beneficiary is the UI, not a new field.

## E6 — Known limitation (registered, not fixed here)

For an inline row, `work_unit_ref` means "the verifier's turn", which the assertor cannot know
at assert time. The writer therefore does not fill it and the audit page shows that column
empty — an honest empty, not a fabricated value.

## E7 — Prereq injection text must follow

The `completion_evidence` example injected before review **must include `evidence_refs`** (once
the writer rules land, an inline verification without a pointer is rejected), and the example
**must not contain `verified_at` / `work_unit_ref`** — a model copying the example would be
rejected by the writer. This constrains the injected text only; it does not change writer
semantics.

## E8 — The model-visible promise has THREE exits, not one

`verification` is described to the model in three places, all of which must change in one go:

- `fact_assert` field description (`fact-tools.ts:122-126`),
- `fact_supersede` field description (`:159`),
- `fact_verify` description plus `required` (`:222-236`).

One wording for all three: "`verified_at` is stamped by the writer and `work_unit_ref` by the
verifying turn; supplying either key as a caller is rejected."

Two hard constraints:

1. **Do not put these two keys into any `inputSchema.properties`.** A schema declaration means
   "the contract allows it"; rejecting it in business logic then contradicts the schema, and
   the model only learns "randomly rejected".
2. **Do not touch `fact_verify`'s `required: ['fact_id', 'result', 'evidence_refs']`.** There,
   `evidence_refs` is genuinely mandatory (checked at `om :300`) — a different rule from the
   inline path's whitelist.

Text changes must ship **in the same batch** as the writer's validation (`tsk_8e7a6861`):
text first = the text lies.

---

## Acceptance summary (the 8 lines the card carries)

| # | Checkable statement |
|---|---|
| E1 | `FactVerification` already has both fields; no type/export/schema change is needed. |
| E2 | `readVerification` stops dropping `verified_at` and `work_unit_ref`; both write entry points share it. |
| E3 | Write-side card lands first, in the same cumulative PR as two adjacent commits; core never re-validates. |
| E4 | Leg (a) rejected + zero rows; leg (b) per-key assertions with an ISO stamp inside `[t0,t1]`; both readings required. |
| E5 | The two deliberate projections stay untouched; the admin audit page is the existing consumer. |
| E6 | `work_unit_ref` stays empty on inline rows — registered, not fabricated. |
| E7 | The prereq example keeps `evidence_refs` and omits the two writer-owned keys. |
| E8 | Three model-visible descriptions change together; the two keys stay out of `inputSchema.properties`. |

---

## C1-d — rendered ids: assert the SHAPE and the POSITION, plus a reverse leg

Owner ruling (2026-12-10 16:45): "the row contains a full fact id" may **not** be asserted as
"the field is non-empty" — a truncated id passes a non-empty check just as happily, and
`claim_get(id)` only accepts a full id, so a truncated id fails *silently*. Assert the shape
and the position; add a reverse leg so the test cannot simply follow the implementation.

**Measured shape (not guessed).** The only writer of fact ids is `generateId('fact')`
(`packages/shared/src/utils/id.ts:3-6`): `fact_` + `randomBytes(12).toString('hex')` ⇒
`^fact_[0-9a-f]{24}$`, always 29 characters. Two traps:

- `packages/storage/src/sqlite-storage.ts:63` is a **second, different** `generateId`
  (`prefix_` + the first 16 hex chars of a UUID). It does not mint fact ids; anchoring the
  assertion on it yields a 21-character regex that no real row matches.
- `insert(input, forcedId?, forcedAt?)` (`packages/org-manager/src/fact-service.ts:420-421`)
  keeps an escape hatch. `git grep forcedId -- packages/ scripts/` returns only its
  declaration and the `forcedId ?? generateId('fact')` fallback ⇒ no caller supplies it
  today. If a future migration ever does, re-anchor this assertion deliberately; do not
  silently loosen the regex.

**Live-data check (2026-12-10).** `sqlite3 ~/.markus/data.db "select count(*),
min(length(id)), max(length(id)) from facts"` ⇒ `216|29|29`, and all 216 match
`fact_[0-9a-f]*` ⇒ the assertion is green on real data, not only on fixtures.

**Assertion (both legs in the same test file):**

1. **Positive** — every rendered line matches `^·?\s?fact_[0-9a-f]{24}\b`: the id is the
   *first token* of the line, after at most the `· ` bullet. Not "somewhere in the line" — an
   id-shaped string buried inside a `value` must not satisfy it. The exact separator between
   id and predicate is pinned by the golden fixture, not by this regex.
2. **Reverse** — render one view with its id deleted (and once with a truncated id) and the
   same regex must go red. Otherwise the test only mirrors the implementation.
3. The structural invariants stay: total characters ≤ cap **including the footer**; priority
   order (`task.completion_evidence` > `task.rejection_reason` > verified > others) and then
   dictionary order is stable; truncation always emits a footer — never a silent cut.
4. **The forbidden way to make this green is raising `FACTS_BLOCK_MAX_CHARS` /
   `FACTS_BLOCK_MAX_FACTS`.** Ids cost ~29 chars each, so the character cap binds first and
   the block keeps ~12–14 rows instead of 20; that is a prompt-budget decision outside this
   card, and no assertion would red after the cap is raised (silent loosening). Replace the
   frozen-count assertions with the invariants above instead.

**Why all of it together.** A row that renders but cannot be pulled is worse than no row: it
hands the reviewer a draft evidence line with no way to call `claim_get` / `fact_verify`.

**Two footers, one window semantics.** Both blocks are fed by a `queryActive` call that
carries a `limit`, so **neither** sees "the whole fact set":

- `agent-manager.ts:3964` passes `limit: 20` ⇒ `[FACTS:]` sees a window too. An earlier
  version of this section claimed its `+N more` count was "known because the block gets the
  whole set" — that was **wrong** and is withdrawn. `facts.length - kept.length` is the
  number of rows omitted *inside the window*, nothing more.
- The index directory holds a window of L rows, so its footer must never print a count (C2-c).

Both blocks therefore obey one rule (16:47 ruling, C below): **N = rows unrendered inside
this window; never a total; no footer may claim completeness.** The two blocks differ only
in that the directory may not print N at all, while `[FACTS:]` may print it as a
window-scoped number.

## C — 2026-12-10 16:47 rulings folded in (orderBy, footer semantics, budget)

Source: reviewer comment `tc_ea9cfddaac1243b1`. Re-verified against branch tip, not the
commit the message named.

**C-1 `agent-manager.ts:3964` gains three arguments in the same commit as C2-d②.**

```
queryActive({ subjectKind:'task', subjectId, injections:['prereq'],
              states:['active','draft'], orderBy:'created_at_desc', limit:20 })
```

- Verified on `task/tsk_ab61c13f9db667ce5fe86144` tip `1939d104`:
  `orderSql = created_at_desc ? 'created_at DESC, predicate ASC' : 'predicate ASC, created_at ASC'`
  (`packages/org-manager/src/fact-service.ts:421-424`) ⇒ the tie-break the ruling assumes
  **does exist**; equal `created_at` is broken by `predicate ASC`, deterministically.
- `injections` is already expressible on that tip (core `FactQuery:182-186`, filter at
  `om:384-386`) ⇒ no port gap; but note `om:384` is `if (query.injections &&
  query.injections.length > 0)` — an **empty array means "no filter"**, so callers must
  always pass a non-empty literal or omit the field, never `[]`.
- Today's call passes no `orderBy` ⇒ the candidate set is the lexicographic first 20, and
  the priority selection happens *inside an already truncated set*. Not reachable on live
  data (≤3 rows per subject) but the L2 fixture (>20 rows, one subject) hits it.

**C-2 Footer N semantics.** N = rows unrendered inside the window. The words 「只有这些」 and
any other completeness claim are forbidden in both blocks.

**D — Budget: measured, not estimated.** Real DB `~/.markus/data.db`, 92 active rows, 71
subjects (`select ... from facts where superseded_by is null`):

| block | preview cap | mean line | rows that fit |
|---|---|---|---|
| `[FACTS:]` (id 29 + predicate + value + refs) | ≤200 | **260** chars (`task.completion_evidence` subset: 264) | **7.5** in 1940 |
| index directory (`[CLAIMS:]`) | ≤40 | **107** chars (p50 107, max 114) | **10.6** in 1136 |
| index directory | ≤80 | 147 chars | 7.7 |

`predicate` length avg 23.9, max 31. So the reviewer's directory numbers hold (≤40 → ~10–11
rows); the `[FACTS:]` estimate of 12–14 rows **does not** — with ids plus a ≤200 preview the
block holds ~7 facts. Nobody may raise `FACTS_BLOCK_MAX_CHARS` / `FACTS_BLOCK_MAX_FACTS` or
the 1200-char directory budget to make a test green.

**D-1 The uncapped value is not "budget hygiene", it is today's silent total omission.**
`lineOf` (`facts-block.ts:76`) renders `stableJson(value)` with no cap. Measured max rendered
`task.completion_evidence` value = **3807** chars, so a single line can exceed the whole 2000
budget. `renderFactsBlock` breaks at `chars + lineLen > maxChars` (`:99`) and
`completion_evidence` is priority 0, i.e. the **first** row examined ⇒ that subject renders
`header` + `+N more` with **zero fact lines**. Simulated over the live DB: **6 of 71 subjects
render zero lines today** (`tsk_55656102…`, `tsk_df3169e6…`, `tsk_1a844a6f…`,
`tsk_770c2c4a…`, `tsk_e15c0f4e…`, `tsk_988293e3…`); with a ≤200 cap that count is **0**.

⇒ acceptance gains a must-have leg: **a fixture whose single value exceeds the budget must
still render that fact, truncated with `…` — never drop it and print `+N more`.** Red before
the cap, green after. Without this leg the cap looks like a cosmetic change.

**D-2 "truncation ⇒ must stay pullable" has two axes; only one is satisfiable.**

| axis | what is dropped | is a pull path available? |
|---|---|---|
| per-row value `…` | part of one `value` | **yes** — the same row prints its full `fact_…` id ⇒ `claim_get(id)` |
| row-list window | whole rows | `[FACTS:]`: yes (single subject ⇒ `fact_query` for the same subject re-reads them). **Directory: no** — dropped rows print no id, and the frozen 6-key `fact_query` cannot enumerate "all subjects" |

⇒ the directory footer question in "Open" is no longer a wording question: under D, option 1
(footer states only that more exist) is admissible **only** as a named, registered known
limitation ("window remainder unreachable this round — this is not a content limit"), because
as written it otherwise equals hiding data. Options 2/3 change block shape / the model-facing
contract. Implementation waits for that one word.

## Open — the index directory footer has no valid tool pointer yet (needs one ruling)

Two rulings name different texts, and neither works for a **cross-subject** directory:

- C2-c (card, 16:40:16): footer reads 「更多 · claim_get」. Invalid: `claim_get` takes an id
  only, and the rows dropped by the window have no id printed anywhere ⇒ the pointer is dead
  for exactly the rows the footer is about.
- 16:45 ruling: footer reads `use fact_query for this subject (active only)`, "same sentence
  in both places". Invalid for the directory: the directory spans all subjects, so "this
  subject" has no referent, and the frozen 6-key `fact_query` cannot enumerate "all
  subjects" either. (The sentence *does* fit the `[FACTS:]` task block, which is
  single-subject; for that block it is adopted as written.)

Options for one ruling, in cost order:

1. **Directory footer states only that more exist** (`… more not shown here`), no tool
   pointer; register "window remainder unreachable this round" as a known limitation.
2. **Group the directory by subject** so "for this subject" becomes meaningful — changes the
   block shape, not just the footer.
3. **Add paging / an unbounded read to `fact_query`** — a new model-facing contract, not this
   card.

Until the ruling lands, the implementation must not guess: footer text goes to the owner and
the acceptance test asserts only "no fabricated count" plus "a footer is present".
