# docs/design — proposals and rationale

This folder holds **design rationale that the code still cites**, plus the one proposal that is
not shipped yet. Everything else — any dated record of shipped work — has been removed; the
history lives in git (`git log --diff-filter=D -- docs/design/`).

## Rule

A file stays here only if one of these is true:

1. **Code or a doc points at it** for a rationale the code cannot express (a rejected
   alternative, a measured before/after). Then the file is an anchor, and it must stay true to
   the code it explains.
2. **It is not shipped yet.** A proposal leaves this folder in the same PR that implements it.

Anything else belongs nowhere: the architecture docs state how the system works, and git states
how it got there.

## Current contents

| File | Why it is still here |
|---|---|
| `c10-external-adapters-plan-2026-11-19.md` | **Live proposal** — the H3 external-adapter surface is not fully landed; its semantics are frozen at the lines it cites |
| `c10-a-identity-columns-2026-11-22.md` | Rationale for the identity/envelope columns; cited from the storage code |
| `c10-0b-pick-identity-leak-2026-11-22.md` | Rationale for the pick-identity invariant; cited from the mailbox code |
| `c10-c-trust-boundary-2026-11-23.md` | Rationale for the autonomy/trust axioms; cited from the delivery code |
| `c8-residual-mechanisms-2026-11-15.md` | First-principles residual-mechanism analysis; cited from the architecture docs |
| `r12-facts-upgrade-compat-2026-12-12.md` | Upgrade-compatibility matrix (fresh vs upgraded DB); cited from the storage code and the architecture docs |
| `d1-notebook-facts-draft-2026-12-12.md` | The NOTEBOOK-as-projection design; `focus-facts.ts` cites it |
| `agent-model-baseline.md` | The acceptance baseline the refactor was measured against; cited from tests |
| `agent-model-review-2026-12-10.md` | The review draft whose six open questions are now all adjudicated; cited as the rationale for the current model |

If a file stops being cited and is fully shipped, delete it — do not archive it here.
