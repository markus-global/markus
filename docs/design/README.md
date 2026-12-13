# docs/design — proposal intake and design records

> **Folder semantics** (from [`docs/README.md`](../README.md)): `architecture/` is *living*,
> `records/` is *frozen history*, and this folder is for work **that is not settled yet**.
> A design doc is supposed to leave this folder in the same PR that implements it.

## The reality, stated honestly

This folder currently holds **21 dated documents, and almost all of them describe shipped work**
(T-card delivery reports, decisions already implemented, upgrade-compatibility designs already
merged). That is exactly the failure mode `docs/README.md` warns about — a folder that keeps
everything stops meaning anything.

They were **not moved to `records/`** for one hard reason: **85 inbound references** from source
comments and other docs point at `docs/design/<file>.md` (grep: `packages/**`, `docs/**`,
`scripts/**`). Moving the files would create dangling references — worse than a mis-sorted
folder. Files stay where they are; their **status is declared here** and by the header line each
record carries.

## Rules for new material

1. **New and unsettled** → a new dated file here, `YYYY-MM-DD-<slug>.md`, English.
2. **No "current state" docs here.** A doc that claims to describe how the system works *today*
   belongs in `architecture/` — otherwise it silently rots while the architecture docs stay green.
   (`docs/architecture/architecture.md §0.3` now owns the system diagrams for this reason.)
3. **When a design ships**, prepend one status block to the file:
   `> **Status**: shipped — commit:<sha> · <one line on what landed / what did not>.`
   That block is the only thing a reader needs to know whether to trust the body.
4. **Purely historical** (audit, post-mortem, no live mechanism) → `records/`, with a header
   saying when and why it moved (see `records/agent-stop-intent-audit-2026-11-08.md` for the form).
5. Local board state (task cards, requirement numbers, deployment readings) **never** goes into
   repo docs — it lives in the agent platform, not in the repository.

## Index (status as of 2026-12-13)

| Document | Kind | Status |
|---|---|---|
| `agent-model-baseline.md` | T1 acceptance baseline | record (shipped) |
| `agent-model-result.md` | T14 merge result / before-after | record (shipped) |
| `agent-model-review-2026-12-10.md` | review draft + decision recommendations | record (decisions U1–U6 all adjudicated; see the one-loop record) |
| `agent-model-t3-elision.md` | tool-result elision design | shipped (T3) |
| `agent-model-T6-trust-acceptor.md` | trust tier + requirement acceptor report | shipped (T6) |
| `agent-model-T7-channel-owner.md` | channel owner report | shipped (T7) |
| `agent-model-T8-human-entry.md` | mention-only delivery + no auto write-back | shipped (T8) |
| `agent-model-T11-ui.md` | UI: owner picker, topic collapse, approval centre | shipped (T11) |
| `t2-ledger-reconciliation-2026-12-10.md` | token rollup / activity types / turn count | shipped (T2) |
| `t7-channel-owner-report.md` | channel owner delivery report | shipped (T7) |
| `t10-claims-injection-e-acceptance.md` | claims-injection acceptance contract | shipped (T10) |
| `d1-notebook-facts-draft-2026-12-12.md` | NOTEBOOK.md → `agent.focus.*` projection | shipped (R13-T3) |
| `r12-facts-upgrade-compat-2026-12-12.md` | facts upgrade compatibility + current-row predicate | shipped (R12) |
| `r13-measurability-conclusion-layer-2026-12-12.md` | instrument → conclusion layer → dead code | shipped (R13-T1…T6) |
| `c8-residual-mechanisms-2026-11-15.md` | first-principles residual mechanism plan | partially shipped (remainder tracked on the board) |
| `c10-external-adapters-plan-2026-11-19.md` | external source adapters (H3) | **live plan** — H3 not fully landed; semantics frozen at the cited lines |
| `c10-a-identity-columns-2026-11-22.md` | identity columns / envelope slots | shipped |
| `c10-0b-pick-identity-leak-2026-11-22.md` | pick identity leak | shipped |
| `c10-c-trust-boundary-2026-11-23.md` | autonomy / trust boundary axioms | shipped |
| `external-signal-decision-loop-2026-11-25.md` | one decision per unclaimed address | shipped |
| `background-callback-in-turn-delivery-2026-11-22.md` | background completion → in-turn delivery | shipped (rework) |

## Where the current state actually lives

- **How the system works today** → [`docs/architecture/`](../architecture/README.md) (entry:
  [`architecture.md`](../architecture/architecture.md), including the system diagram set in §0.3).
- **Dated engineering history** → [`docs/records/`](../records/).
- **The agent-model refactor's current-state record** (7 chapters, 4 appendices, 8 PlantUML
  diagrams) is a delivery artifact of the owner-facing review; its diagrams' canonical home is
  `docs/architecture/architecture.md §0.3` — the record itself is a snapshot, not the SSOT.
