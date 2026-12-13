# docs/design — proposals only

This folder holds **designs that are not shipped yet**. It has exactly one rule:

> A design leaves this folder in the same PR that implements it.

Shipped work is not archived here: the [architecture docs](../architecture/) state how the system
works now, and `git` states how it got there (`git log --diff-filter=D -- docs/design/`).

## Current contents

| File | What it is | Status |
|---|---|---|
| `c10-external-adapters-plan-2026-11-19.md` | External source adapters — Part 2 (H3 surface: inbound modes, ack deadlines, public-URL requirement) | **Open** — not shipped; its semantics are frozen at the lines it cites |

## What is deliberately not here

- **Records of shipped work** — any dated design, delivery report or review draft whose content is
  now in the code. They were removed; git keeps them.
- **Rationale the code needs** — if a code comment must justify a decision the code cannot express,
  the justification belongs in that comment (or in the architecture doc for that mechanism), not in
  a separate file that nobody opens.

## How to add one

Name it `YYYY-MM-DD-<slug>.md`, open with the problem and the invariants it must protect, and end
with the acceptance criteria. When the last card of it ships, delete the file in that same PR.
