# Markus -- Technical Architecture

> Last updated: 2026-12

This is the **entry point** for Markus technical documentation. Each domain has one
authoritative document; a mechanism is described in full only in its home document
and cross-referenced elsewhere. Start here, then follow the map below.

---

## 0. Documentation Map

### 0.1 Document Index

> **The full, categorised index is [`docs/README.md`](../README.md).** The table below lists only this
> document's home folder (`docs/architecture/`) plus its immediate neighbours; see the index for
> `guides/`, `api/`, `design/` and `records/`.

| Document | Domain (single responsibility) |
|----------|-------------------------------|
| [architecture.md](./architecture.md) *(this file)* | System overview, package structure, core concepts, channels, deployment, observability |
| [architecture-fragility.md](./architecture-fragility.md) | Why this system keeps producing fragile bugs, and the structural rules that prevent it |
| [agent-runtime.md](./agent-runtime.md) | Agent lifecycle, execution model, workspace isolation; state-ownership contract (Appendix A) |
| [cognitive-architecture.md](./cognitive-architecture.md) | Unified cognitive cycle, deterministic context assembly, heartbeat integration |
| [memory-system.md](./memory-system.md) | Memory layers (ROLE / knowledge / session / notebook / activity), storage compaction, memory flush |
| [prompt-engineering.md](./prompt-engineering.md) | System prompt architecture, LLM call taxonomy, prompt caching, output token resolution |
| [context-assembly.md](./context-assembly.md) | Message assembly & context compression — token budget, compaction pipeline, ContextOS fixed/variable split |
| [tool-loop-harness.md](./tool-loop-harness.md) | Tool loop harness + scenario-specific prompt assembly (scenario × context, scenario × tool face) |
| [mailbox-system.md](./mailbox-system.md) | Agent mailbox (priority queue) + attention controller (serial focus, interrupts, yield, cancel) |
| [remote-access.md](./remote-access.md) | Remote access — frozen contract v1.0.0 (user-supplied tunnel, Hub as entry/registry/auth gate) |
| [notification-delivery.md](./notification-delivery.md) | Notification delivery to humans — user/IM notifications and agent→user messages |
| [state-machines.md](./state-machines.md) | FSMs for tasks, requirements, callbacks, mailbox items, notebook |
| [derived-views.md](./derived-views.md) | The four observation tables (`agent_activities`, `agent_activity_logs`, `execution_stream_logs`, `task_logs`) with their nullable `work_unit_ref`, the single source of "running" (`work_units`), plus thread-stage and inbox derivation |
| [concurrent-processing.md](./concurrent-processing.md) | How one agent handles multiple sessions / mailbox items in parallel |
| [tool-system.md](./tool-system.md) | Tool selection, tool result envelope, tool-execution loop, subagent spawn & budgets |
| [streaming-and-reattach.md](./streaming-and-reattach.md) | SSE streaming, soft-disconnect, active-stream ring + UI snapshot, reattach, structured events, client resilience; LLM provider timeout/retry governance lives in [prompt-engineering.md §1.3](./prompt-engineering.md) |
| [learning-loop.md](./learning-loop.md) | Agent self-improvement, distillation, memory consolidation |
| [messaging-gateway.md](./messaging-gateway.md) | Messaging gateway — bot instances, channel refs, bindings, conversation keys; outbound notification fan-out |
| [configuration-model.md](./configuration-model.md) | Configuration & file locations — single reference for where each value lives |
| [limits.md](./limits.md) | Every numeric limit + the admission rule (who is hurt if it is missing) |
| [facts-visibility.md](./facts-visibility.md) | facts visibility policy + pull-rate metrics (D1 step 6, Chinese — translation owed) |
| [notification-sounds.md](./notification-sounds.md) | Notification sounds — mirror of `notificationSounds.ts` (code wins on disagreement) |
| [team-chat.md](./team-chat.md) | Team Chat page (web-ui): state model and interaction reliability contracts |
| [../api/reference.md](../api/reference.md) | REST API reference (generated from the route table) |
| [../api/guides/websocket.md](../api/guides/websocket.md) | WebSocket events (hand-written guide) |
| [../guides/guide.md](../guides/guide.md) | Setup, deployment, and usage guide |
| [../guides/coding-tools.md](../guides/coding-tools.md) | External coding CLI integration (Claude Code / Codex / Cursor Agent) |
| [../guides/remote-access.md](../guides/remote-access.md) | Remote access configuration |
| [../guides/release-and-distribution.md](../guides/release-and-distribution.md) | Release process and distribution |
| [../records/deliverable-sharing-2026-08-12.md](../records/deliverable-sharing-2026-08-12.md) | Sharing deliverables to Markus Hub — design + as-built (implemented both ends) |
| [agent-liveness-redesign.md](../../packages/org-manager/docs/agent-liveness-redesign.md) | Liveness / self-healing audit record (heartbeat-storm root cause + completion state of refactors 1–4); the current design lives in §3.10 below |

### 0.2 Relationship Graph

```mermaid
flowchart TD
  ARCH[ARCHITECTURE - entry point]

  subgraph cognition [Cognition]
    COG[COGNITIVE-ARCHITECTURE]
    MEM[MEMORY-SYSTEM]
    PROMPT[PROMPT-ENGINEERING]
  end

  subgraph execution [Execution]
    MAILBOX[MAILBOX-SYSTEM]
    FSM[STATE-MACHINES]
    TOOLS[TOOL-SYSTEM]
    STREAM[STREAMING-AND-REATTACH]
  end

  subgraph integration [Integration and Reference]
    CODING[CODING-TOOLS]
    API[API]
    GUIDE[GUIDE]
  end

  ARCH --> cognition
  ARCH --> execution
  ARCH --> integration

  MAILBOX -->|item terminal states| FSM
  MAILBOX -->|preempt aborts stream| STREAM
  COG -->|context assembly| PROMPT
  PROMPT -->|packing triggers flush| MEM
  PROMPT -->|tool defs and results| TOOLS
  TOOLS -->|tool errors surfaced as events| STREAM
  PROMPT -->|deterministic bounded recall| MEM
```

---

## 0.3 System Diagrams (PlantUML)

Seven system-level views. Each answers **one** question and names the single invariant it
protects; the mechanism details stay in that mechanism's home document (linked under each
diagram). Diagrams use PlantUML so they can be rendered in any Markdown viewer with a
PlantUML plugin (or `plantuml` locally). When a diagram and the code disagree, **the code
wins** — send a PR to this file.

> Delivery state (cards / remaining work / dependency graph between them) is **not**
> architecture; it lives in the dated delivery records, not here.

### 0.3.1 Concept model — seven concepts, one entry point each

```plantuml
@startuml
!theme plain
title Concept model: seven concepts, one entry point each

package "Runtime" {
  [① Agent\nidentity + tools + clock] as A
  [⑥ Interrupt\nmailbox item types;\nrecord-family silent] as I
}
package "Work" {
  [② Card\none owner + one state + one review round] as C
  [⑦ Mandate\nApprovalTier + governance trust_level] as M
}
package "Shared" {
  [③ Channel\nhuman dialogue · member/guest distinct] as CH
  [④ Conclusion\nfacts table · index same-source] as K
  [⑤ EventLog\ncanonical turns + token rollup] as E
}

I --> A
I --> C
C --> M
M --> A
A --> CH
A --> K
A --> E
component "derived views\nknowledge.md / NOTEBOOK.md\n/ [CLAIMS:] directory" as V
K ..> V : projections (zero writers)
@enduml
```

**Invariant**: one action ⇒ one named owner (criterion ①). Each concept box has exactly one
write entry point; everything else is read/project. Details: [agent-runtime.md](./agent-runtime.md),
[work-hierarchy.md](./work-hierarchy.md), [state-machines.md](./state-machines.md).

### 0.3.2 One turn — from a signal to storage

```plantuml
@startuml
!theme plain
autonumber
actor "Human / external system" as SRC
participant "Entry\napi-server · IM adapter" as IN
participant "mailbox\nitem types · record-family silent" as MB
participant "AttentionController\npriority + lease + preemption" as AT
participant "ContextEngine\nsystem prefix + inbox + history" as CE
participant "LLM tool loop" as LLM
database "stores\nagent_activities · facts · tasks\nNOTEBOOK.md / knowledge.md (derived)" as DB

SRC -> IN : speak / click / webhook
IN -> MB : enqueue(source_type, payload)\nwork_unit_ref written on the item (sole writer)
note right of MB
  record-family pure notifications are
  NOT enqueued at all — only premise-
  terminating task transitions deliver
end note
MB -> AT : mailbox:new-item (coalesce window)
AT -> AT : dequeue → lock entity → pick decision
AT -> CE : processFocusedItem(item)
note right of AT : turn count uses ONE canonical\nwindow query over agent_activities
CE -> LLM : first call
loop every tool call
  LLM -> CE : needs resend
  CE -> LLM : whole history + all tool definitions again
  note over CE, LLM : cost grows quadratically here
end
LLM -> DB : tool writes (facts / card / conclusion)
LLM --> AT : text reply / end_turn
AT -> MB : completed · requeue · bounced
@enduml
```

**Invariant**: one turn = one tool loop; every call re-sends the session. Cost is therefore
Σ(session length × call count) — quadratic in the wrong direction. Details:
[mailbox-system.md](./mailbox-system.md), [agent-runtime.md](./agent-runtime.md),
[derived-views.md](./derived-views.md).

### 0.3.3 Cache structure — three tiers, two system-level breakpoints

```plantuml
@startuml
!theme plain
title Physical structure of one request: stable + semiStable (cached) + volatile tail

rectangle "system prefix (cacheable)" {
  rectangle "stable · 13 segments\nL0 platform rules · changes only on release" as S1
  rectangle "★ cache breakpoint ① (system)" as B1
  rectangle "semiStable · few segments + ROLE body\nPolicies · Your Identity · Team Data Directory · Workspace" as S2
  rectangle "★ cache breakpoint ② (system)" as B2
}
rectangle "session history (append-only)\nmessage-level breakpoints: turn origin + rolling tail (mid-turn only)" as H
rectangle "volatile tail (not cached)\nper-turn data: attention, task board, history, [FACTS:] / [CLAIMS:] (always last)" as V
rectangle "segments whose content changes every turn\norg context · About the Owner · Environment\nscenario policy · activated skills" as T5
rectangle "time / locale / language rows carry own ## headings\n⇒ change-gating invalidates only that section" as TL

S1 --> B1
B1 --> S2
S2 --> B2
B2 --> H
H --> V
T5 --> V
TL --> V
@enduml
```

**Invariant**: a segment's cache tier must match its change frequency. Anything that changes
per turn belongs to the volatile tail; anything that changes per release belongs to stable.
Details: [prompt-engineering.md](./prompt-engineering.md),
[context-assembly.md](./context-assembly.md).

### 0.3.4 Obligation — which signal owes whom a turn

```plantuml
@startuml
!theme plain
title Obligation: which signal owes whom an action
start
:one signal arrives;
if (who owns this?) then (a human named you)
  :obligation A: the named party\nruns one turn; replying is their call;
elseif (no name, but you own the channel?) then (yes)
  :obligation B: channel owner\nresolveChannelOwner is the sole judgment\n(team channel = manager; own channel = role=owner);
elseif (card assigned to you / bounced back?) then (yes)
  :obligation C: card assignee or rework side;
elseif (your registered wait fired?) then (yes)
  :obligation D: wait expired or satisfied;
else (someone else talking / report / webhook)
  :Ambient: record a watermark, do not wake;
  stop
endif
note right
  agent→agent has no private channel:
  two legitimate exits — write a Conclusion,
  or open a card
end note
:one turn;
stop
@enduml
```

**Invariant**: obligation has exactly four sources; everything else is ambient (visible, not
owed). Mailbox item *types* are carriers, not obligations. Details:
[task-attention-economy.md](./task-attention-economy.md),
[mailbox-system.md](./mailbox-system.md).

### 0.3.5 Card — the state machine and where evidence is written

```plantuml
@startuml
!theme plain
title Card state machine: declarative transition matrix (one write entry)
[*] --> pending
pending --> in_progress : human approves (manager tier ⇒ reviewer approves)
pending --> blocked : unresolved dependencies
pending --> cancelled : rejected / cancelled
in_progress --> review : submitReview (no self-review)
in_progress --> blocked : blocked by dependency
in_progress --> failed : execution-layer non-retryable error
in_progress --> cancelled : human cancels
blocked --> in_progress : dependency satisfied / resumed
review --> completed : reviewer passes (verifier ≠ author)
review --> in_progress : sent back (execution round + 1)
review --> failed : review-layer non-retryable error
completed --> [*]
cancelled --> [*]
failed --> [*]
note right of review
  Evidence is written by the GATE, not remembered by the model:
  · completion-evidence assertion sits in the service layer,
    so REST and agent entry points pass the same gate
  · pending subtasks not resolved ⇒ submission rejected
  Evidence rows feed humans/audit views only, never a prompt
end note
@enduml
```

**Invariant**: state transitions are a data matrix, not scattered `if`s; completion evidence is
produced by the gate at the method layer. Details: [state-machines.md](./state-machines.md),
[work-hierarchy.md](./work-hierarchy.md).

### 0.3.6 Memory — one table, everything else is a projection

```plantuml
@startuml
!theme plain
title Memory media map: facts is the only source of truth

database "facts table (single row contract)\ncurrent row = not superseded AND not deleted\nunique index materialises that predicate" as DB

package "family policy (data, not if-else)" {
  [agent.focus.* · per-tier TTL · sole write entry] as F
  [agent.procedure.* · no TTL] as P
  [agent.conclusion.* · requires evidence] as C
  [task.* / requirement.* · audit views only] as A
  [memory.consolidation_* · writer deleted · pending rollback] as X
}

package "derived views (zero writers)" {
  [knowledge.md = procedure + conclusion projection] as V1
  [NOTEBOOK.md = focus projection\n(direct writes denied by the write guard)] as V2
  component "[CLAIMS:] directory = subject + recency top-N" as V3
}

database "observations.json\nprivate raw record · no migration" as OBS

DB --> F
DB --> P
DB --> C
DB --> A
DB --> X
P --> V1
C --> V1
F --> V2
C --> V3
OBS --> DB : distillation (sole path)
@enduml
```

**Invariant**: one fact, one writer (criterion ②); a file is an export, not storage. Deleting is
a tombstone event, so "current row" is a two-condition predicate. Details:
[memory-system.md](./memory-system.md), [facts.md](./facts.md).

### 0.3.7 Injection — how one fact reaches a turn

```plantuml
@startuml
!theme plain
title Injection: how one fact reaches a turn
start
:turn starts, prompt assembled;
if (needed every turn?) then (yes · prereq)
  :goes into the matching system-prefix tier\n(stable / semiStable / volatile tail);
  note right : test = change frequency vs cache tier
elseif (indexable by subject?) then (yes · index)
  :only a directory row enters\n([CLAIMS:] / task-board summary, capped) ;
  :agent pulls the full text when needed;
else (no · on-demand)
  :not injected; read via tools
  (kb_read / fact_get);
endif
:turn ends;
stop
@enduml
```

**Invariant**: a fact enters a prompt by exactly one of three modes — prereq (cache-aligned),
index (directory row + pull), or on-demand — never by "add another block". Details:
[facts.md](./facts.md), [context-assembly.md](./context-assembly.md),
[prompt-engineering.md](./prompt-engineering.md).

---

### 0.4 Cross-Document Conventions

- **Single source of truth**: a mechanism is fully specified only in its home document.
- **Spec sections**: feature specs follow a fixed template — Behavior / Invariants /
  Design rationale (with Pi/Hermes comparison where relevant) / Testing (required
  cases + test files) / Status (planned | implemented).
- **Doc/code accuracy**: documented behavior must match the code. When they diverge,
  fix the code or the doc in the same change; never leave a documented-but-unimplemented
  behavior unmarked.

---

## 1. Overview

Markus is an **AI Digital Workforce Platform** that lets organizations hire, manage, and coordinate multiple AI Agents that work proactively like real employees. The platform provides a full governance framework including project management, task approval, workspace isolation, formal delivery review, knowledge sharing, and periodic reporting.

```
┌─────────────────────────────────────────────────────────────────┐
│                        Web UI (React)                            │
│  Chat · Agents · Tasks · Team · Dashboard · Settings            │
│  Governance · Projects · Knowledge · Reports                     │
└──────────────────────────┬──────────────────────────────────────┘
                           │ HTTP + WebSocket
┌──────────────────────────▼──────────────────────────────────────┐
│                    API Server (Node.js)                           │
│  REST API · WebSocket · Auth (JWT) · Static file serve          │
└──┬──────────┬──────────┬──────────┬──────────┬─────────────────┘
   │          │          │          │          │
┌──▼────┐ ┌──▼─────┐ ┌──▼──────┐ ┌▼───────┐ ┌▼────────────────┐
│OrgSvc │ │TaskSvc │ │AgentMgr │ │Project │ │Governance Layer │
│Org    │ │Tasks   │ │Agent    │ │Service │ │Report·Deliver   │
│Mgmt   │ │+ Approve│ │Lifecycle│ │Reqs    │ │Trust·Archive    │
└──┬────┘ └──┬─────┘ └──┬──────┘ └┬───────┘ └┬────────────────┘
   │         │          │         │           │
┌──▼─────────▼──────────▼─────────▼───────────▼───────────────┐
│                Agent Runtime (@markus/core)                   │
│  Agent · Mailbox · AttentionController · ContextEngine        │
│  Notebook · Memory · PendingCallback                           │
│  Goal/Loop · LLMRouter · Heartbeat · Tools · MCP · Review     │
└──────────────────────────┬──────────────────────────────────┘
                           │
              ┌────────────▼──────────────┐
              │      SQLite (node:sqlite)  │
              │  tasks · projects · reqs   │
              │  deliverables · reports    │
              │  users · chat · audit_logs │
              └───────────────────────────┘
```

---

## 2. Package Structure

```
packages/                   # 12 workspace packages (external/ is vendored, not a workspace)
├── shared/             # Shared types, constants, utils (governance/project/knowledge types)
├── core/               # Agent runtime (core engine) + ReviewService
├── storage/            # SQLite persistence + Repository layer
├── org-manager/        # Org management + REST API + governance (Project/Report/Knowledge/Trust)
├── comms/              # Communication adapters (Feishu, etc.)
├── a2a/                # Agent-to-Agent protocol types + DelegationManager
├── gui/                # GUI automation (VNC + OmniParser)
├── web-ui/             # Web admin UI (governance/project/knowledge/report pages)
├── desktop/            # Electron desktop app wrapping the platform
├── remote/             # Remote-access agent (`RemoteAccessAgent`)
├── chrome-extension/   # Chrome browser extension (packaged as markus-browser-extension.zip)
└── cli/                # CLI entry point + service assembly
```

---

## 3. Core Concepts

### 3.1 Agent (Digital Employee)

Each Agent consists of:

| Component | Description |
|-----------|-------------|
| `ROLE.md` | Role definition and system prompt |
| `HANDBOOK.md` | AGENT HANDBOOK — shared working Know-how for all agents (not injected into ROLE); hard rules live in L0 Collaboration Rules; single source at `templates/roles/HANDBOOK.md`, read on demand via injected absolute path |
| `SKILLS.md` | Skill list (tool permissions) |
| `HEARTBEAT.md` | Scheduled proactive tasks (e.g. daily issue checks) |
| `POLICIES.md` | Behavior rules and boundaries |
| `NOTEBOOK.md` | Read-only **derived view** of the `agent.focus.*` facts (situational state, triage output) — rendered by `renderFocusNotebook` (contract: focus-facts.ts:17, impl :343); the single write mouth is `upsertFocusEntry` (focus-facts.ts:250) |
| `knowledge.md` (+ `NOTEBOOK.md`) | Long-term knowledge + working state. Both files are facts-derived read-only views: `knowledge.md` = projection of `agent.procedure.*` + `agent.conclusion.*` (`buildKnowledgeViewFromFacts`, knowledge-view.ts:253); `NOTEBOOK.md` = projection of `agent.focus.*`. The **facts table is the single source of truth** (memory-system.md §12). `MEMORY.md` / `memories.json` / `state.md` are legacy read-only sources migrated in at load (`state.md` → `state.md.migrated`) |
| `CONTEXT.md` | Organization context (shared knowledge base) |

The runtime also supports **spawning lightweight LLM subagents** (`spawn_subagent` / `spawn_subagents`) for delegated subtasks. Subagent limits (parallelism, retry policy, preview truncation) are centralized in `packages/shared/src/limits.ts` rather than hardcoded. The parent agent has a **configurable tool-use iteration limit** (`AgentOptions.maxToolIterations`, system settings; default 200, range 1–10000) on chat-style harnesses — task execution and subagent loops remain uncapped by default.

**Agent role types:**
- `worker` -- Regular digital employee, executes tasks
- `manager` -- Org leader, handles task routing, team coordination, reporting

**Agent trust levels (Progressive Trust):**

| Level | Condition | Permissions |
|-------|-----------|-------------|
| `probation` | New Agent or score < 40 | All tasks require human approval |
| `standard` | score >= 40, >= 5 deliveries | Routine tasks auto-approved |
| `trusted` | score >= 60, >= 15 deliveries | Higher autonomy, can review others |
| `senior` | score >= 80, >= 25 deliveries | Highest autonomy, key reviewer |

### 3.2 Mailbox & Attention (Serialised Per Entity, Concurrent Across Entities)

Each agent routes **every LLM invocation** through a per-agent **Mailbox** (priority queue), and an **AttentionController** decides which item the agent focuses on. By default the agent runs a **pool of concurrent worker loops** (`agent.concurrent`, default `enabled: true, maxWorkers: 3`); each worker is an independent consumer of the mailbox, but the mailbox serialises **per entity** (task / requirement / conversation / user) via an entity-affinity lock, so a single line of work is never processed by two workers at once. With `maxWorkers = 1` the behaviour is the original strictly-serial attention model. See [concurrent-processing.md](./concurrent-processing.md).

Key components:
- **AgentMailbox** — Priority queue accepting 16 item types (`MailboxItemType`, packages/shared/src/types/mailbox.ts:6-21 — including `external_signal`) such as `human_chat`, `a2a_message`, `callback_result`, `heartbeat`, `memory_consolidation`, and task/requirement events (see [mailbox-system.md](./mailbox-system.md))
- **AttentionController** — Event-driven focus loop; reacts to new mail with interrupt signals. Runs either a single serial loop (`maxWorkers = 1`) or a pool of concurrent worker loops
- **Concurrent worker pool** — `N` independent consumers of the mailbox; each mounts an isolated `SessionWorkspace` via `AsyncLocalStorage` and writes to a shared `ConcurrentHandoffLog` so workers stay aware of one another ([concurrent-processing.md](./concurrent-processing.md))
- **Entity-affinity lock** — mailbox-level guarantee that one task/requirement/conversation/user is never processed by two workers at once
- **Yield Points** — Safe checkpoints in the tool loop where the agent can pause to evaluate interrupts
- **Decision Engine** — Produces decisions: `continue`, `preempt`, `cancel`, `merge`, `defer`, `drop`. Heuristic rules handle clear cases (e.g., user chat always preempts); an **LLM interrupt judge** handles ambiguous cases with semantic understanding (e.g., "stop publishing" → cancel, "hold off for now" → preempt)
- **Preempt vs Cancel** — `preempt` pauses current work (item deferred, session preserved for later resumption); `cancel` permanently stops current work (item dropped, will NOT be resumed)
- **Deferred Item Auto-Resume** — Items deferred by preemption or explicit deferral are automatically resurfaced when the agent is idle (`resurfaceDue()`)
- **Triage with Read-Only Tools** — When multiple items compete for attention, the triage LLM can invoke a curated set of read-only tools (`task_list`, `task_get`, `requirement_list`, etc.) to gather context before deciding priority

Agents now have tools to actively manage their mailbox queue and cognitive workspace:

- `check_mailbox` (read-only inspection, all scenarios)
- `defer_mailbox_item` / `drop_mailbox_item` (queue management)
- `notebook_upsert` / `notebook_clear` / `notebook_read` (cognitive workspace management)

This shifts from system-driven to agent-driven cognition. The deliberation threshold is lowered to 2 items, making agent-driven triage the norm.

**PendingCallbackRegistry** tracks async operations (A2A messages, `background_exec`, etc.). Completions route back through the mailbox as `callback_result` items. If the launching turn is still running, `injectTurnDelta` delivers the full result in-turn and consumes the row; otherwise the row drives a lineage continuation. A result already consumed in-turn (or via `process poll/log`) suppresses the redundant completion turn. Lineage (origin session + scenario + work-unit) is persisted in the registry row itself.

External callers use the mailbox API exclusively:
- `agent.sendMessage()` — Awaitable chat/notification
- `agent.sendMessageStream()` — Streaming chat (SSE)
- `agent.sendTaskExecution()` — Task execution via `task_status_update` (fire-and-forget)
- `agent.sendSessionReply()` — Post-task session reply
- `agent.enqueueToMailbox()` — Fire-and-forget notification

Internal processes (heartbeat, daily report, memory consolidation) also enqueue to the mailbox, ensuring **no LLM call bypasses the attention controller**. The mailbox timeline (items + decisions) forms the agent's **episodic memory ground truth**.

**Task status notifications** (`task_status_update` with `invokesLLM: false`) are **informational only** — the side-effect system in `updateTaskStatus()` handles all real actions automatically (execution start/cancel, reviewer notification, dependency unblocking). These notifications exist as episodic memory and triage decision context, not as work items requiring agent processing.

See [mailbox-system.md](./mailbox-system.md) for the complete design.

### 3.2.1 Cognitive System

The agent cognitive system is a continuous cycle backed by persistent stores and deterministic context assembly:

```
Stimulus (Mailbox) → Triage → Deterministic Context Assembly → Main LLM → Action
                                    ↓
                   knowledge.md (injected) + NOTEBOOK.md (working state)
```

| Component | Storage / Location | Role |
|-----------|-------------------|------|
| **Notebook** | `agent.focus.*` facts → `NOTEBOOK.md` (read-only derived view) | Bounded cognitive workspace — situational state, triage decisions, working-memory keys; cap/evict/TTL enforced at the single point `enforceFocusInvariants` (focus-facts.ts:150) |
| **Memory** | `agent.procedure.*` + `agent.conclusion.*` facts → `knowledge.md` (read-only derived view) | Long-term knowledge; rendered by `buildKnowledgeViewFromFacts` (knowledge-view.ts:253). Facts are the single source of truth (memory-system.md §12) |
| **Goal/Loop** | `GoalConfig` on Requirements | Persistent objectives with heartbeat integration |
| **PendingCallbackRegistry** | `packages/core/src/pending-callback.ts` | Async operation tracking; completions → mailbox `callback_result` |

**Deterministic context assembly** — the former Cognitive Preparation Pipeline (CPP: the 0–3 pre-call LLM phases appraise / retrieve / reflect, plus `cognitive.ts`, `CognitivePreparation`, `selectCognitiveDepth` and `CognitiveDepth`) has been **removed**. Between triage and the main LLM call the ContextEngine injects a small, bounded, LLM-free situational block (recent activity + working-memory keys) together with its own deterministic relevant-memory retrieval. Deeper cross-domain recall is agent-driven via `memory_search` / `kb_search`. Prompt sections produced today: `## Cognitive Context` (deterministic) and `## Relevant Memories`; `## Retrieved Context` and `## Reflection` are no longer produced.

**Goal/Loop mechanism** — Requirements can carry a `GoalConfig` (`loopEnabled`, `completionCriteria`, `maxIterations`, etc.) turning them into standing objectives. Heartbeat injects active goals; agents manage them via `goal_create`, `goal_update`, and `goal_status` tools.

See [cognitive-architecture.md](./cognitive-architecture.md) for the full design with theoretical foundations.

### 3.3 Organization Structure

```
Organization (Org)
 ├── Teams -- Working groups of Agents and humans with shared goals
 │    ├── Manager -- Approves work, sets direction
 │    └── Members -- Agents and humans executing tasks
 ├── Projects -- Scopes with repos and governance rules
 │    ├── Requirements -- User-authorized work items
 │    │    └── Tasks -> Subtasks -- Atomic work units
 │    ├── Knowledge Base -- Shared knowledge (ADRs, conventions, gotchas, etc.)
 │    └── Governance Policy -- Approval rules, task caps
 └── Reports -- Periodic reports + plan approval + human feedback
```

**Relationship model:**
- A Team can participate in multiple Projects; a Project can be worked on by multiple Teams
- Each Task belongs to one Project and traces to a Requirement
- Each Project can link multiple code repositories

### 3.4 Memory and Knowledge System

**Two-file cognitive model** replaces the former volatile working memory + `memories.json` system (`memories.json` / `MEMORY.md` / `state.md` are legacy read-only sources, migrated into `knowledge.md` at load). Since R13-T3/R13-T4 **both files are facts-derived read-only views** — the `facts` table is the single source of truth (authoritative statement: [memory-system.md](./memory-system.md) §12):

| File | Role | Prompt injection |
|------|------|-----------------|
| **`NOTEBOOK.md`** | Read-only projection of non-expired `agent.focus.*` facts — situational state, triage/working-memory outputs; sole write mouth `upsertFocusEntry` (focus-facts.ts:250), renderer `renderFocusNotebook` (:343) | Always loaded as `## Notebook` |
| **`knowledge.md`** | Read-only projection of `agent.procedure.*` + `agent.conclusion.*` facts (`buildKnowledgeViewFromFacts`, knowledge-view.ts:253); observations excluded | Curated sections as `## Your Knowledge`; observations excluded |

The **dream cycle** (`memory_consolidation`) does not write `knowledge.md` as a writer: it consolidates through the memory tools directly (agent-manager.ts:3650-3654), and `knowledge.md` is only a facts-derived projection (facts.md §10; memory-system.md §12). Post-task learning uses a separate `distillation` scenario ([learning-loop.md](./learning-loop.md) §0 / §2).

**Memory layers (Tulving's classification):**

| Layer | Storage | Role |
|-------|---------|------|
| **Procedural** | `role/ROLE.md` + skills | How the agent operates. Identity, behavioral rules. |
| **Semantic** | `knowledge.md` curated sections | What the agent knows. Agent-organized knowledge. |
| **Episodic** | `sessions/*.json` (current) + SQLite `agent_activities` (past) | What happened. Current conversation + searchable activity history. |
| **Working Memory** | `agent.focus.*` facts (`NOTEBOOK.md` derived view) | Persistent, agent-managed keyed entries (`notebook_upsert` / `notebook_clear` / `notebook_read`). |

The agent retrieves past episodes via the `recall_activity` tool (keyword search on summary/keywords). Daily logs (`daily-logs/`) are a write-only audit trail for humans — never read back into prompts.

See [memory-system.md](./memory-system.md) for the complete architecture.

**Project knowledge base (three scopes):**

| Scope | Description | Tools |
|-------|-------------|-------|
| `personal` | Agent personal memory | `memory_save` / `memory_search` |
| `project` | Project-level shared knowledge | `kb_search` / `kb_read` |
| `org` | Org-level shared knowledge | `kb_search` (scope=org) |

Knowledge categories: `architecture`, `convention`, `api`, `decision`, `gotcha`, `troubleshooting`, `dependency`, `process`, `reference`

### 3.5 Tool System

**Built-in tools (all Agents have by default):**

| Tool | Description |
|------|-------------|
| `shell_execute` | Run shell commands; all git operations (`status` / `diff` / `log` / `commit` …) go through it |
| `file_read` / `file_write` / `file_edit` / `apply_patch` | File read/write/edit/structured multi-file patch (writes blocked to other agents' directories and to single-writer memory files — `knowledge.md` / `NOTEBOOK.md` / `state.md` must be changed via the memory tools) |
| `list_directory` | List directory contents with sizes and types |
| `grep_search` / `glob_find` | Content search (ripgrep) / find files by name pattern |
| `web_fetch` / `web_search` / `web_extract` | HTTP requests / web search / structured extraction from a page |
| `spawn_subagent` / `spawn_subagents` | Spawn lightweight LLM subagents for focused subtasks (parallel support) |
| `notify_user` | Send proactive message to user (appears in chat + notification bell) |
| `request_user_approval` | Request user decision/approval (blocks until user responds; supports custom options + freeform) |
| `recall_activity` / `recall_context` | Query own execution history (activities + tool call logs) / recall chat or channel context |
| `fact_assert` / `fact_query` / `fact_verify` / `fact_supersede` | Write and read the facts table (§5); the only way knowledge is produced |
| `memory_search` / `memory_save` / `memory_update` / `notebook_read` / `notebook_upsert` | Search observations, save an observation, curate a knowledge section, read/write the notebook |
| `task_create` / `task_list` / `task_update` / `task_get` / `task_assign` / `task_note` | Task board ops (constrained by governance policy) |
| `task_submit_review` | Submit delivery for review |
| `requirement_propose` / `requirement_list` | Requirement management |
| `deliverable_create` / `deliverable_search` / `deliverable_list` | Shared deliverables |

**Git commit metadata injection:** When an Agent runs `git commit`, `shell_execute` auto-injects `--author` and `--trailer` with Agent ID, name, Team, Org, Task ID, etc., so all commits are traceable.

### 3.6 Task System

See [Task & Requirement State Machines](./state-machines.md) for the complete FSM specification.

Tasks and requirements share a **unified status vocabulary**: `pending`, `in_progress`, `blocked`, `review`, `completed`, `failed`, `rejected`, `cancelled`, `archived`. Not every status applies to both types, but the same name always means the same thing.

#### Standard Task State Flow

```
pending ──► in_progress ──► review ──► completed ──► archived
   │             │    ▲         │
   │             │    │         └── revision ──► in_progress
   │             ▼    │
   │          blocked ┘
   ▼             │
rejected       failed ──► (retry) ──► in_progress
```

- Workers submit via `task_submit_review`. The system notifies the reviewer.
- `rejected` = proposal denied before work. `cancelled` = stopped after work began.

#### Scheduled (Recurring) Task State Flow

```
pending → in_progress → review → completed → (scheduled rerun) → in_progress → ...
```

- After completion, scheduled tasks wait for `nextRunAt` then restart.
- Scheduled tasks go through the same review pipeline as standard tasks.

#### Requirement State Flow

```
pending ──► in_progress ──► completed
   │  ▲
   ▼  │
rejected ── resubmit ──┘     any ──► cancelled
```

- User-created requirements auto-approve to `in_progress`.
- Agent proposals start as `pending`, need human approval.
- Rejected requirements can be resubmitted by the agent (with optional updates), returning to `pending`.
- Completion is automatic when all linked tasks terminate.

#### Unified Status Reference

| Status | Label | Description |
|--------|-------|-------------|
| `pending` | Pending | Created, awaiting human approval |
| `in_progress` | In Progress | Approved, work is active |
| `blocked` | Blocked | On hold (dependencies, manual pause) |
| `review` | In Review | Execution done, awaiting reviewer |
| `completed` | Completed | Successfully finished |
| `failed` | Failed | Unrecoverable error |
| `rejected` | Rejected | Proposal not approved |
| `cancelled` | Cancelled | Deliberately stopped |
| `archived` | Archived | Historical record |

**Task governance policy:**

| Approval tier | Trigger | Approver |
|---------------|---------|----------|
| `auto` | Low-priority agent-created tasks | No approval (starts `in_progress`) |
| `manager` | Standard agent-created tasks | Team Manager Agent |
| `human` | High/urgent priority, shared-resource impact | Human (HITL) |

**Human-created tasks** always start as `pending` regardless of approval tier, with no HITL approval request or notification. The human user explicitly starts execution from the UI ("Start Execution" button). Agent trust level dynamically adjusts effective approval tier (e.g. senior Agent's manager-level tasks may auto-approve).

### 3.7 Context Engine (System Prompt Assembly)

Before each conversation, the ContextEngine dynamically builds the system prompt:

1. Role definition (ROLE.md — Identity store)
2. Shared behavior norms (HANDBOOK.md: workflow, governance, knowledge sharing)
3. Identity and org awareness (colleague list, manager, human members)
4. **Current project context** (project name, repos, governance rules)
5. **Current workspace** (agent workspace path, shared workspace, users/ and team/ directories)
6. **System announcements** (urgent/high-priority announcements)
7. **Human feedback** (annotations and instructions from report reviews)
8. **Project knowledge highlights** (high-importance verified knowledge entries)
9. **Your Knowledge** (knowledge.md curated sections — observations excluded; a health banner is appended once usage reaches ≥70%)
10. **Notebook** (NOTEBOOK.md — cognitive workspace; agent-managed working state)
11. Active Goals (when heartbeat or goal-aware context)
12. Task board (currently assigned Tasks)
13. Current conversation identity (sender info)
14. Environment info (OS, toolchain, runtime)

(The former item 6, **Agent trust level**, was removed as a prompt segment in R13-T4 — see the history note at `context-engine.ts:1160`; the `agents.trust_level` DB column and the TrustService approval tier remain live (`sqlite-storage.ts:195` / `:2441`). Org context / owner profile / environment / scenario policy / activated skills likewise moved out of the system text into the volatile tail in R13-T5 — see [prompt-engineering.md](./prompt-engineering.md) §2.)

See [prompt-engineering.md](./prompt-engineering.md) for the complete section ordering and [cognitive-architecture.md](./cognitive-architecture.md) for deterministic context assembly (the former cognitive preparation pipeline was retired).

### 3.8 LLM Routing

```
LLMRouter
  ├── Primary Provider (OpenAI / Anthropic / DeepSeek)
  └── Fallback Provider (auto-switch, retry on failure)
```

- Supports streaming (SSE) and non-streaming modes
- Timeouts: chat 60s / stream 120s
- Auto-fallback to backup provider on failure
- **Exception**: `CU_EXCEEDED` / `MARKUS_RATE_LIMITED` (Markus Cloud credits) must **not** fall back to user BYOK providers — surface top-up/upgrade instead

### 3.9 Billing client (Hub CU)

Desktop does **not** own a separate personal ledger. Plan, quota, and keys come from the user's **Hub organization**. Authoritative Hub docs (sibling repo `markus-hub`):

- Subscription / CU / Waffo: `docs/subscription-billing.md`
- OpenRouter keys / hard-stop / reconcile: `docs/model-service.md`

Client touchpoints:

| Surface | Role |
|---------|------|
| `MarkusProvider` | Member OR key; on 402 / soft stop → `POST /api/user/cu/sync` once, then retry or emit `CU_EXCEEDED` only if Hub remaining is zero |
| `LLMRouter` | Must not route Markus credit exhaustion to BYOK |
| OverviewUsage / claim UI | Reads `GET /api/user/plan`; Free claim deep-links to Hub `?claim=1` |

Frozen response-field contract (keep in sync with Hub handlers): [`packages/core/test/hub-billing-contract.test.ts`](../../packages/core/test/hub-billing-contract.test.ts) — mirrors Hub `billing-crossflows` plan + `cu/sync` keys (`remainingCu`, `openrouter.remainingUsd`, `planSource`, buckets, etc.).

### 3.10 Agent Liveness / Self-Healing (Liveness SSOT + single Conservator arbiter)

**Design in one line: one liveness source of truth + one bounded safety net + a convergent state
machine, everything else deduplicated.**

Background (audit record: [agent-liveness-redesign.md](../../packages/org-manager/docs/agent-liveness-redesign.md)):
three independent verdict loops — dirty / stale / stall — each did its own thing, and the backstop
loop had neither a shared arbiter nor a cap, which once produced a heartbeat storm ("once every 2
minutes": a single agent logged 600+ scheduled heartbeat check-ins over a few hours). Refactors 1–4
converged the mechanism as follows:

1. **Liveness SSOT**: `agents.last_heartbeat` is written only by core (on every heartbeat completion
   *and* skip, including the skip path); every observer reads that one field (live-view for
   real-time, the persisted column for cross-process / diagnostics). The heartbeat timestamp is the
   only evidence that an agent is alive.
2. **Tighter heartbeat semantics**: a heartbeat = liveness report + low-frequency inspection (6h by
   default). The **skip paths** (human-chat defer / idle / deep-sleep) are reduced to a pure
   timestamp (`recordHeartbeatSkip()`, which never calls the LLM); LLM inspection happens only when
   state actually changed — fingerprinted by `heartbeatStateFingerprint()` (queue-content signature
   + activeTaskIds signature). Every heartbeat trigger funnels through `heartbeat:trigger` → the
   single handler in `agent.ts`, which runs the patrol directly (`runHeartbeatPatrol()`); the
   `mailbox.enqueue('heartbeat')` queue-row path is gone — cut 9 made `rest` the only sleep
   entry, so there is no rollback channel back to queue rows.
3. **Single safety-net arbiter (Conservator)**: `packages/org-manager/src/agent-conservator.ts`
   **collapses the dirty / stale / stall verdicts into one component** (as of refactor 4 the
   decision primitives are inlined and the component is fully self-contained):
   - `evaluateConservator` (pure function) fuses the dirty verdict + the stuck verdict
     (dead-dependency, stale-heartbeat) + the expiry verdict (heartbeat / activity freshness) into a
     **single action ladder**: `ok → observe → wake → reconcile → human-review`;
   - `AgentConservator` (periodic arbiter, 30s polling, guarded startup) applies **exponential
     backoff** (base·2^(n−1), capped at 8h) + a **per-episode attempt cap** + **convergence proof**
     (an episode is not reset while the agent has not left the processing-like states; human-review
     notifies once per episode and then stops automatic action);
   - Fix A merge: three failed trigger-heartbeats in a row escalate to human-review
     (`CONSERVATOR_MAX_WAKE_ATTEMPTS=3`), which structurally rules out the "once every 2 minutes"
     periodic solution;
   - the display path exposes `runtime.stall` / `runtime.dirty` through `evaluateConservator` (shape
     fully compatible with the old frontend) — read-only derivation, never written back.
4. **Convergent state machine**: the 27 scattered `setStatus` write sites in core are all collapsed
   into a single intent-based derivation function `transitionStatus` + application function
   `applyStatus` (`packages/core/src/agent.ts`) — error is sticky (idle no longer overwrites error),
   aggregate-state guard (activeTasks > 0 / busy concurrent workers ⇒ idle is rejected), `force` as
   the explicit escape hatch, `reset` clears errors, `offline` is unconditional; heartbeat
   inspection / conservator arbitration / Normal transitions all go through it, removing
   race-induced overwrites.
5. **Persistence path completed**: the status payload carries every authoritative field (status /
   lastHeartbeat / activeTaskIds / currentActivity / lastError) and writes them in one callback;
   `SqliteAgentRepo.updateLastHeartbeat` persists to the DB.

The old standalone modules (`agent-dirty.ts` / `agent-stall.ts` / `agent-dirty-reconciler.ts`) were
deleted in refactor 4; all verdict logic converged into the Conservator / core state machine.
Related regression tests: `packages/org-manager/test/agent-conservator.test.ts` (19 cases:
stuck-working heartbeat storm, heartbeat grace, exponential backoff, attempt-cap convergence,
degraded / dead-dependency), `packages/org-manager/test/agent-stall-api.test.ts` (API display
contract), `packages/core/test/heartbeat-liveness.test.ts` (skip = pure timestamp + fingerprint
inspection), `packages/core/test/agent-status-machine.test.ts` (state-machine convergence).

---

## 4. Governance Framework

### 4.1 Global Controls

| Function | Description |
|----------|-------------|
| `stopAllAgents(reason)` | Stop all Agents with reason. Cancels active LLM streams, stops attention loops, requeues in-flight items. |
| `startAllAgents()` | Start all stopped Agents. Attention loops restart, deferred items resurface. |
| `emergencyStop()` | Emergency stop: cancel all active streams and stop all Agents |
| `agent.stop(reason)` | Stop a single agent. Cancels active LLM stream, stops attention, sets status to `offline`. |
| System announcements | Broadcast to all Agents and UI, injected into Agent system prompt |

#### Stop State Persistence

Agent stopped state is persisted across process restarts. There is a single "not running" status: `offline`. The former `paused` status has been unified into `offline`.

- **Individual agent**: `agent.stop()` sets status to `offline`, which is written to the `agents.status` DB column via the `stateChangeHandler`. On restart, `startRestoredAgentsInBackground` skips agents whose DB status is `offline`, keeping them stopped.
- **Team-level stop**: `stopTeamAgents(teamId)` stops each member agent individually. Persistence is implicit — each member's `offline` status is stored in DB. On restart, stopped team members remain offline.
- **Global stop**: `stopAllAgents()` stops every agent individually. On startup, `isGlobalStopped()` dynamically checks whether all agents are offline.

#### Agent Management Tools

Agents can manage other agents' lifecycle through tools with role-based permissions:

- **Manager** (`agentRole: 'manager'`): gets `agent_stop` / `agent_start` tools, scoped to their own team members only.
- **Secretary** (worker with `secretary` role): gets `team_stop` / `team_start` tools for managing any team.

### 4.2 Workspace Isolation

Each agent has a dedicated workspace (`~/.markus/agents/<agentId>/workspace/`). The hard enforcement is that agents **cannot write to other agents' directories** (prevents cross-agent interference) and **cannot write single-writer memory files** (`knowledge.md` / `NOTEBOOK.md` / `state.md`) via `file_write` / `file_edit` / `apply_patch` / shell — those must go through the memory tools (the write gate rejects direct writes and points at the right tool). All other file access (read and write) is unrestricted, allowing agents to respond to any user request. Prompt-based guidance encourages agents to work within their own workspace and use worktrees for project code.

- The platform enforces: cross-agent write isolation (deny writes to other agents' directories) + single-writer memory files (deny direct writes to `knowledge.md` / `NOTEBOOK.md` / `state.md`)
- The platform provides via prompt: workspace path, project context, best-practice guidance
- The agent decides: branching strategy, worktree layout, merge workflow
- Workflow details like branching conventions and review process are defined by **role templates and team norms**, not by the platform

**Git command governance** (three-tier model):

| Tier | Operations | Behavior |
|------|-----------|----------|
| **Allow** | `add`, `commit`, `fetch`, `log`, `diff`, `status`, `branch -a/-l`, `checkout -b`, `switch -c`, `worktree add/list/remove`, `push origin <task-branch>` | Execute immediately |
| **Approval** | `checkout <existing-branch>`, `switch <existing-branch>`, `push ... main/master`, `merge`, `rebase` | Pause execution, request HITL approval via `HITLService`; agent receives approval or rejection with reason |
| **Deny** | `push --force/-f` | Always blocked |

The approval tier integrates with the existing HITL approval pipeline (`HITLService.requestApprovalAndWait()`). Human reviewers can approve or reject with a comment; the agent receives the feedback and adjusts. This mechanism is extensible: new dangerous operations can be added via `SecurityPolicy.requireApproval` (config-driven) or new pattern arrays in `shell.ts` (code-driven).

### 4.3 Formal Delivery and Review

```
Agent completes work
  -> task_submit_review (summary, branch, test results)
  -> Quality gates (TypeScript build, ESLint, Vitest)
  -> Merge conflict pre-check (dry-run merge)
  -> Task state -> review
  -> Reviewer accept / request revision
  -> accept -> merge branch -> completed
  -> revision -> Agent reworks -> resubmit
```

### 4.4 Periodic Reports

| Report type | Frequency | Content |
|-------------|-----------|---------|
| Daily | Daily | Task done/in-progress/blocked, token usage |
| Weekly | Weekly | Progress, cost trends, next week plan (may include plan approval) |
| Monthly | Monthly | Monthly summary, cost analysis, quality metrics |

**Plan approval flow:** Weekly reports' work plans need human approval -> approved plans auto-create tasks -> Agents must not start before plan approval

**Human feedback:** Annotations, comments, and instructions on reports can:
- Be sent to specific Agents
- Be broadcast as system announcements
- Be saved to project knowledge base
- Auto-create new tasks

### 4.5 Archival and Lifecycle

- Completed tasks auto-archive after configurable days (`autoArchiveAfterDays`)
- Task logs and audit logs retained for configurable periods

### 4.6 Stall Detection

| Condition | Threshold | Action |
|-----------|------------|--------|
| Task `in_progress` too long | > 24h or 2x avg completion time | Warn Agent -> report to Manager |
| Task `review` unhandled | > 12h | Report to human |
| Task `pending` not started | > 4h | Remind Agent -> reassign |

### 4.7 Agent Lifecycle & Sourcing

Agents can be sourced from two paths:

| Source | Tool | Flow |
|--------|------|------|
| **Local package** | `package_install` | `package_list` → choose agent/team/skill → `package_install` → onboard |
| **Markus Hub** | `hub_install` | `hub_search` → `hub_install` (download + install in one step) → onboard |

The **Secretary** agent is the sole default agent (builder agents have been removed). The Secretary holds all building skills (`agent-building`, `team-building`, `skill-building`). All agents have package tools (`package_list`, `package_install`) and hub tools (`hub_search`, `hub_install`).

The `BuilderService` (`packages/org-manager/src/builder-service.ts`) encapsulates artifact install/list logic, used by both the HTTP API and agent tools.

---

## 5. Database Schema

One SQLite database. The DDL lives in `packages/storage/src/sqlite-storage.ts` (`SCHEMA_SQL`) and schema changes ship as idempotent migrations applied on open (`MIGRATIONS`), so a table's live columns are the union of both. 41 tables, grouped below by the domain that owns them.

Two of them are the single sources of truth the rest of this document keeps pointing at:

- **`facts`** — what a piece of work proved: one row per `subject_kind` + `subject_id` + `predicate` + `value_json`, with the identity triple `work_unit_ref` / `asserted_by` / `source_refs_json`. It is append-only: value/predicate/identity columns are protected by the `facts_no_rewrite` trigger, the only mutations are `supersede` (`superseded_by` / `superseded_at`) and `retract` (tombstone `deleted_at`). At most one non-superseded row per subject+predicate, enforced by the partial unique index `ux_facts_active`.
- **`work_units`** — one row per unit of work (a chat turn, a task execution epoch, an A2A delivery), keyed by the idempotent `ref` (unique index `uq_work_units_ref`). `facts.work_unit_ref`, `mailbox_items.work_unit_ref`, `task_logs.work_unit_ref` and `agent_activities.work_unit_ref` all resolve here.

Nothing else is a store of knowledge. `knowledge.md` / `NOTEBOOK.md` are rendered views over `facts` (§3.4), the project knowledge base is `deliverables` rows with `source='knowledge'` plus the directories named in `projects.knowledge_base_paths`, reports live in `ReportService` memory for the process lifetime, and team announcements live in the team data directory as `ANNOUNCEMENT.md`.

### 5.1 Organization & identity

| Table | Responsibility | Key columns |
|-------|----------------|-------------|
| `organizations` | Tenant root: plan limits, manager, external ingress policy, Hub link | id, name, owner_id, plan, max_agents, manager_agent_id, org_slug, cross_org_policy, external_ingress, hub_org_id, hub_synced_at, settings, created_at, updated_at |
| `teams` | Team inside an org; owns a shared data directory and an optional manager | id, org_id, name, description, manager_id, manager_type, created_at |
| `agents` | Digital employee: role, status, LLM config, autonomy, heartbeat | id, name, org_id, team_id, role_id, role_name, status, skills, llm_config, agent_role, heartbeat_interval_ms, autonomy, trust_level, agent_alias, container_id, tokens_used_today, profile, last_heartbeat, created_at, updated_at |
| `users` | Human user (auth, invites, UI preferences) | id, org_id, name, email, role, team_id, password_hash, invite_token, invite_expires_at, preferences, created_at, last_login_at |
| `external_agent_registrations` | External agent identities admitted to the org, plus platform binding | external_agent_id, org_id, agent_name, markus_agent_id, capabilities, platform, platform_config, agent_card_url, openclaw_config, connected, last_heartbeat, registered_at, updated_at |

### 5.2 Work & governance

| Table | Responsibility | Key columns |
|-------|----------------|-------------|
| `projects` | Project: repositories, teams, governance + archive + report policy, bound knowledge dirs | id, org_id, name, description, status, repositories, team_ids, governance_policy, archive_policy, report_schedule, onboarding_config, knowledge_base_paths, created_by, created_at, updated_at |
| `requirements` | Authorized work (需求): approval state, completion criteria, acceptor | id, org_id, project_id, milestone_id, title, description, status, priority, source, created_by, approved_by, approved_at, rejected_reason, rejected_by, blocked_reason, tags, completion_criteria, acceptor, created_at, updated_at |
| `milestones` | Project-owned checkpoint grouping requirements | id, org_id, project_id, name, description, due_date, created_by, created_at, updated_at |
| `tasks` | Task card: assignee/reviewer, execution round, dependencies, subtask + schedule payloads | id, org_id, title, description, status, priority, execution_mode, assigned_agent_id, reviewer_agent_id, reviewer_type, execution_round, subtasks, requirement_id, blocked_by, blocked_reason, workflow_run_id, workflow_step_id, result, deliverables, notes, project_id, created_by, updated_by, started_at, completed_at, task_type, schedule_config, open_question, decisions, created_at, updated_at, status_changed_at, due_at, approval_tier |
| `task_logs` | Append-only task timeline (notes, progress, checkpoint events) | id, task_id, agent_id, seq, type, content, metadata, work_unit_ref, execution_round, created_at |
| `task_comments` | Threaded task discussion; @mentions are the wakeup signal | id, task_id, author_id, author_name, author_type, content, attachments, mentions, created_at |
| `requirement_comments` | Threaded requirement discussion | id, requirement_id, author_id, author_name, author_type, content, attachments, mentions, created_at |
| `deliverables` | Human-facing artifact registry (files, dirs, knowledge docs, Hub shares) | id, type, title, summary, reference, format, tags, status, source, knowledge_root, content, task_id, agent_id, project_id, requirement_id, diff_stats, test_results, artifact_type, artifact_data, access_count, hub_share_id, share_status, share_url, share_visibility, share_reason, created_at, updated_at |
| `approvals` | Creation-approval / decision gates: options, responders, answers, applied intent | id, agent_id, agent_name, type, title, description, details, status, requested_at, responded_at, responded_by, response_comment, expires_at, options, allow_freeform, selected_option, approver_user_ids, target_user_id, questions, answers, applied_at, applied_intent |
| `status_transitions` | Audit trail of entity state-machine transitions | id, entity_type, entity_id, from_status, to_status, changed_by_id, changed_by_type, changed_by_name, reason, created_at |

### 5.3 Attention, memory & notification

| Table | Responsibility | Key columns |
|-------|----------------|-------------|
| `mailbox_items` | Agent attention queue. `payload` + `metadata` hold the signal body; the envelope columns carry delivery routing and are NULL on rows written before envelopes existed (read path warns and falls back) | id, agent_id, source_type, priority, status, payload, metadata, queued_at, started_at, completed_at, deferred_until, merged_into, retry_count, claimed_by, lease_until, dedup_key, envelope, work_unit_ref, signal_class, intent, message_id, entity_kind, entity_id, drop_reason, bounce_target |
| `work_units` | One row per unit of work; `status` / `budget` / `used` drive the concurrency and iteration ledger, `parent_id` self-references for delegation | id, parent_id, ref, agent_id, address_ref, task_id, model, status, budget, used, claimed_by, lease_until, stop_reason, result_ref, context_ref, archived_at |
| `facts` | Structured, immutable facts: the single source of truth for knowledge | id, subject_kind, subject_id, predicate, value_json, work_unit_ref, asserted_by, source_refs_json, verification_json, confidence, created_at, superseded_by, superseded_at, scope_kind, scope_id, visibility, state, ttl_ms, injection, deleted_at |
| `fact_pull_counts` | Per-fact inject/search pull counter; separate table because `facts` rows are not updatable | fact_id, kind, count, last_at |
| `agent_decisions` | Decision log (attention triage, end-turn, overrides) with reasoning | id, agent_id, decision_type, mailbox_item_id, context, reasoning, outcome, work_unit_ref, source, overrode, created_at |
| `user_notifications` | Persistent notification bell for humans | id, user_id, type, title, body, priority, read, action_type, action_target, metadata, created_at |

### 5.4 Conversation

| Table | Responsibility | Key columns |
|-------|----------------|-------------|
| `chat_sessions` | A user↔agent session; `is_main` marks the activity-log session | id, agent_id, user_id, title, is_main, metadata, created_at, last_message_at |
| `chat_messages` | Messages inside a chat session | id, session_id, agent_id, role, content, metadata, tokens_used, created_at |
| `channel_messages` | Team channels, group chats and DMs (key format in §8) | id, org_id, channel, sender_id, sender_type, sender_name, text, mentions, metadata, reply_to_id, created_at |
| `group_chats` | Group chat registry keyed by channel key | id, org_id, name, channel_key, creator_id, creator_name, created_at |
| `group_chat_members` | Membership of a group chat | group_chat_id, member_id, member_type, member_name, role, added_at |
| `user_read_cursors` | Per-user per-conversation read position (unread counts) | user_id, conversation_key, last_read_at, last_read_id, updated_at |

### 5.5 Activity & audit

| Table | Responsibility | Key columns |
|-------|----------------|-------------|
| `agent_activities` | One row per agent activity (chat turn, task epoch, heartbeat) | id, agent_id, mailbox_item_id, type, label, task_id, started_at, ended_at, work_unit_ref, total_tokens, total_tools, success, summary, keywords, created_at |
| `agent_activity_logs` | Ordered tool/turn log for an activity | id, activity_id, work_unit_ref, seq, type, content, metadata, created_at |
| `execution_stream_logs` | Streamed execution events addressed by `source_type`/`source_id`/`seq` | id, source_type, source_id, agent_id, seq, type, content, metadata, work_unit_ref, execution_round, created_at |
| `audit_logs` | Org-level audit events | id, event_type, agent_id, user_id, details, metadata, created_at |

### 5.6 Integration, workflow & scheduling

| Table | Responsibility | Key columns |
|-------|----------------|-------------|
| `integrations` | Org-scoped platform integration (credentials, forwarding rules) | id, org_id, platform, display_name, enabled, config, forward_rules, last_verified_at, last_error, created_at, updated_at |
| `platform_instances` | One connectable platform instance (bot/app) with capabilities | id, org_id, platform, label, config, capabilities, enabled, last_verified_at, last_error, created_at, updated_at |
| `channel_bindings` | Maps a native external channel to an agent mailbox address; `revoked_at` releases it | id, org_id, scope, instance_id, native_id, kind, agent_id, address, revoked_at, created_at |
| `external_sources` | Inbound signal sources (webhook / RSS) delivering to a bound address | id, org_id, agent_id, kind, address, config, enabled, cursor, last_event_at, last_error, created_at, updated_at |
| `agent_subscriptions` | Declared recurrence/expiry rules for waiting events | agent_id, id, wake_on, note, created_at, expires_at, once, fired_at |
| `pending_callbacks` | Registered wakes with deadline, lease and delivery mode | id, agent_id, origin_session_id, type, delivery_mode, command, note, correlation_id, origin_scenario, work_unit_ref, wake_at, recurring_ms, registered_at, timeout_ms, claimed_by, lease_until |
| `workflow_runs` | One execution of a workflow template (pinned template snapshot) | id, team_id, workflow_name, run_number, requirement_id, task_ids, params, role_mapping, status, triggered_by, project_id, started_at, completed_at, template_version, template_hash, template_snapshot |
| `workflow_schedules` | Recurring workflow schedule and its next run | team_id, workflow_name, schedule, next_run_at, total_runs, last_run_at, paused, last_role_mapping, updated_at |

### 5.7 Infrastructure

| Table | Responsibility | Key columns |
|-------|----------------|-------------|
| `attachments` | Content-addressed index for images/files; bytes live in `~/.markus/blobs/<sha>` | sha256, mime, bytes, name, created_at |
| `data_migrations` | Background data-move progress (distinct from `PRAGMA user_version` = structural version) | id, status, cursor, processed, total, last_error, updated_at |

---

## 6. Authentication & Multi-User System

- JWT Cookie (`markus_token`, 7-day validity)
- Initial account: `admin@markus.local` / a randomly generated bootstrap password (printed once to the console on first run; onboarding wizard prompts user to set real name, email, and password)
- Roles: `owner` > `admin` > `member` > `guest`
- Only `owner` / `admin` can manage team members and Agents

### 6.1 User Management

| Operation | Access |
|-----------|--------|
| Create / invite user | `owner` / `admin` |
| Set role | `owner` / `admin` (cannot promote above own role) |
| Delete user | `owner` / `admin` (cannot delete self or higher roles) |
| Invite link | Generated per user; expires in 7 days; new user sets password via link |

**Invite flow:** Admin creates user (name, email, role) → system generates invite token → invite link displayed → new user opens link → sets password → joins the platform (`hasJoined` flag set).

### 6.2 Chat Session Isolation

Each human user has their own chat sessions with agents. Chat sessions are scoped by `user_id`:
- `chat_sessions.user_id` tracks which human owns the session
- `GET /api/agents/:agentId/sessions` filters by authenticated user
- Agent "Main Sessions" (activity logs) are shared (visible to all users)
- Historical sessions with `user_id = NULL` are auto-migrated to the first user on startup

### 6.3 User Context Files

Each human user has a profile file maintained by the Secretary agent:

| File | Path | Purpose |
|------|------|---------|
| `USER.md` | `~/.markus/users/{userId}/USER.md` | User preferences, communication style, context notes |
| `TEAM.md` | `~/.markus/teams/{teamId}/TEAM.md` | Team norms, conventions, shared practices |

These files are injected into agent context when interacting with the corresponding user, allowing agents to personalize their behavior.

### 6.4 Slash Commands

The Web UI chat supports slash commands dispatched via `POST /api/agents/:id/command`:

| Command | Action |
|---------|--------|
| `/goal [description]` | Prompt agent to create a standing goal via `goal_create` |
| `/status` | Request concise status: active goals, tasks, mailbox, recent activity |
| `/notebook` | Return current notebook entries (read-only snapshot) |
| `/task [description]` | Prompt agent to create a task via `task_create` |

Commands are rendered via `SlashCommandMenu` in the chat input. `/notebook` returns data directly; others enqueue a `human_chat` message to the agent.

---

## 7. WebSocket Events

Connection: `ws://localhost:8056`

| Event | Trigger |
|-------|---------|
| `agent:update` | Agent state change (idle/working/offline/error) |
| `agent:mailbox` | New item enqueued to an agent's mailbox |
| `agent:decision` | Agent attention decision (pick/defer/drop/triage) |
| `agent:attention` | Attention controller state change |
| `agent:focus` | Agent switches to a new mailbox item |
| `agent:triage` | Agent triage deliberation result (reasoning, process/defer/drop) |
| `agent:started` | Agent process started |
| `agent:stopped` | Agent process stopped |
| `task:update` | Task state update (including review/accepted/archived) |
| `task:create` | New task created |
| `requirement:created` | Requirement proposed |
| `requirement:approved` / `rejected` / `updated` / `completed` / `cancelled` | Requirement lifecycle |
| `notification` | User notification — targeted by userId (triggers NotificationBell refresh) |
| `chat:proactive_message` | Agent activity log or proactive message (main session) |
| `chat:message` | New channel/DM/group chat message (targeted to members) |
| `chat:group_created` | Group chat created |
| `chat:group_updated` | Group chat membership changed |
| `chat:group_deleted` | Group chat deleted |
| `chat` | Agent sends message in channel |
| `system:announcement` | System announcement broadcast |
| `system:pause-all` | Global pause event |
| `system:resume-all` | Global resume event |
| `system:emergency-stop` | Emergency stop event |

**EventBus Architecture**: Each `Agent` has a private `EventBus`; the `AgentManager` has a separate manager-level `EventBus`. Agent events are forwarded to the manager's bus via `forwardAgentEvents()` so that `start.ts` WS broadcast handlers receive them. See [`mailbox-system.md`](./mailbox-system.md) §19 for the full forwarding table.

---

## 8. Channel System

| Channel format | Purpose |
|----------------|---------|
| `#general` / `#dev` / `#support` | Team channels, @mention triggers Agent |
| `group:{teamId}` | Team group chat (all team members) |
| `group:custom:{id}` | Custom group chat (manually managed members) |
| `notes:{userId}` | Personal notes (not routed to any Agent) |
| `dm:<id1>:<id2>` | Direct message between two humans — the two user ids sorted, so both sides derive the same key (self-notes use `notes:<userId>` instead); not routed to any Agent |

### 8.1 Multi-User Communication Model

Markus supports multiple human users and agents communicating through various channels. The communication model varies by context:

**Agent communication contexts and output visibility:**

| Context | Agent output visible to | How to reach humans | How to reach agents |
|---------|----------------------|--------------------|--------------------|
| **Chat** (human_chat) | Directly visible to the chatting human (real-time stream) | Speak naturally — output is streamed live | `agent_send_group_message` / `task_comment` @mention |
| **Task Execution** | Visible in task execution logs (Work page) | `notify_user` for critical updates | `agent_send_group_message` / `task_comment` @mention |
| **Heartbeat** | Not visible to anyone | `notify_user` (only way) | `agent_send_group_message` / `task_comment` @mention |
| **Comment Response** | Not directly visible | `task_comment` / `requirement_comment` (comment thread) | `agent_send_group_message` / `task_comment` @mention |
| **Review** | Not directly visible | `task_update` + optionally `notify_user` | `agent_send_group_message` / `task_comment` @mention |
| **Memory Consolidation** | Not visible; purely internal | N/A (no communication) | N/A |

**Human-to-human communication:**

| Channel | Delivery mechanism | Notification |
|---------|-------------------|--------------|
| DM (`dm:<id1>:<id2>`) | WebSocket push to recipient + persisted to `channel_messages` | Bell notification (type `direct_message`) with click-to-navigate |
| Group chat (`group:*`) | WebSocket push to all human members + persisted | Bell notification (type `group_message`) with click-to-navigate |
| @mention in comments | Persisted in task/requirement comments | Bell notification with click-to-navigate to task/requirement |

**Key tools for agent communication:**

| Tool | Purpose | When to use |
|------|---------|-------------|
| `notify_user` | Proactive message to human (chat + bell) | Any non-chat context when human attention needed |
| `request_user_approval` | Block until human decides | Decisions, approvals, input needed |
| `task_comment` / `requirement_comment` | Post in comment thread | Responding to comments on tasks/requirements |

---

## 9. Heartbeat Tasks

A patrol is **not** on a timer. `AgentClock` owns the process's only timers — two sources,
`mailbox-maintenance` (defer release / lease reclaim / stale cleanup) and `trigger-expiry`
(`rest(wakeOn)` expiry and scheduled wakeups; contract in `agent-runtime.md` §12.1) — and no heartbeat source is registered on it.
A patrol runs when the liveness fallback asks for one (`agent.triggerHeartbeat()`, reached
from the manager / API server dirty-state check); the default resting behaviour is `rest`:
a match re-enters the agent on the item that arrived (no extra `woke` row is written), and
an unmatched — or condition-less — wait comes back as a mailbox `system_event` when its
window expires. The wake condition is optional, the wake is not. When a
patrol does run:

- Each run executes checks with `[HEARTBEAT CHECK-IN]` prompt under the "Patrol, Don't Build" principle
- **Active goals check**: injects standing objectives from requirements with `GoalConfig.loopEnabled`
- **Callback timeout check**: surfaces timed-out `PendingCallbackRegistry` entries
- **Heartbeat includes task retrospective**: calls task_list to check active tasks and update stale states
- **Lightweight actions allowed**: check status, send messages, create tasks, retry failed tasks, quick reviews, save insights
- **Complex work goes into tasks**: if something needs heavy implementation, heartbeat creates a task and notifies the user
- Infinite loop protection via a configurable tool-iteration safety cap (default 200, `maxToolIterations`), not artificial per-heartbeat limits
- **Background process completions**: `background_exec` results route through `PendingCallbackRegistry` → mailbox `callback_result` items (heartbeat also surfaces timed-out callbacks). If the launching turn is still running, `injectTurnDelta` delivers the full result in-turn and consumes the row (no separate completion turn); otherwise the row drives a lineage continuation, and same-origin queued completions coalesce into one turn
- **Governance mode**: in_progress tasks are not auto-resumed on service start; requires manual trigger

---

## 10. Agent Awareness Model (Three Layers)

Agents understand the workflow and governance rules through three layers:

| Layer | File | Role |
|-------|------|------|
| **HANDBOOK.md (static norms)** | `templates/roles/HANDBOOK.md` | Shared working Know-how for all Agents: workflow map, task governance, workspace discipline, formal delivery, knowledge management, trust mechanism, Git commit norms, reports and feedback. Single source of truth, shipped with the build, upgrades on rebuild/release — not copied per-agent |
| **ContextEngine (dynamic injection)** | `packages/core/src/context-engine.ts` | Injected per interaction: current project context, workspace info, system announcements, human feedback, trust level, project knowledge highlights |
| **Tools (mechanical enforcement)** | `packages/core/src/tools/` | Enforcement: `task_create` blocks until approved, `task_submit_review` replaces direct completion, file writes blocked to other agents' directories, git commit auto-injects metadata |

**Design principles:**
- Things Agents need for **decisions** -> put in Context (project goals, governance rules, requirement context)
- Things Agents need to **act on** -> implement as Tools (submit review, manage deliverables, contribute knowledge)
- Things that must be **enforced** -> implement as transparent tool behavior (workspace limits, approval blocking, commit metadata injection)

---

## 11. Observability

> Persisted observation rows (activity / activity logs / execution stream / task logs)
> are **history, not state**. "Is this agent working right now" is answered only from
> `work_units` (`status='running'` + `claimed_by` + `lease_until`). See
> [derived-views.md](./derived-views.md).

`AgentMetricsCollector` ([`packages/core/src/agent-metrics.ts`](../../packages/core/src/agent-metrics.ts))
aggregates per-agent counters (tokens, cost, CU, requests, tool calls, errors, heartbeat
success, response time) from the audit callback and event bus, and exposes
`AgentMetricsSnapshot` over the API for the dashboard.

### 11.1 Spec: harness-health metrics (C2)

The existing counters cover cost/throughput but not the harness-discipline signals this
architecture depends on. This spec adds four metrics so regressions in context and
completion behavior are visible.

- **Behavior**: the collector additionally tracks:
  - **compression count** — how often per-call context packing had to compress (over budget),
  - **empty-turn rate** — share of non-chat turns that produced NO output at all, plus
    **turn-ended-via-tool rate** — share that closed themselves out via the typed `end_turn`
    signal (see [mailbox-system.md](./mailbox-system.md) "Completion protocol"),
  - **prompt cache-hit rate** — from provider usage where reported (see the injection-point
    audit in [prompt-engineering.md §2.2](./prompt-engineering.md)),
  - **per-turn cost** — cost attributed per completed turn.
- **Invariants**: each metric increments on its triggering event and is exposed in the
  snapshot under `AgentMetricsSnapshot.harness`; adding them does not change agent behavior
  (measurement only).
- **Wiring**:
  - *compression count* — `ContextEngine.prepareMessages` sets `usage.compressed` when it
    runs token-budget compression; `Agent` calls `recordCompression()` at the chat/stream/
    task consumers.
  - *empty-turn / end_turn rates* — the `Agent` attention delegate calls `recordTurn({ isChat,
    emptyReply, endedTurnViaTool })` after each mailbox turn (chat turns are excluded from the
    denominator).
  - *cache-hit rate* — accumulated from the `cacheReadTokens`/`cacheWriteTokens` already
    present on `llm_request` audit events, over total prompt-side tokens.
  - *per-turn cost* — `estimatedCost / turnsCompleted` (0 when no USD cost is reported, e.g.
    CU-billed providers).
- **Design rationale**: Hermes emphasizes observable execution; these are the metrics that
  tell you whether packing, marker discipline, and caching are actually holding.
- **Testing** (`packages/core/test/agent-metrics.test.ts` — the "C2:" cases): firing each
  triggering event increments the corresponding counter and surfaces in `snapshot.harness`.
- **Status**: implemented (`HarnessHealthMetrics` on the snapshot; `recordCompression` /
  `recordTurn` + cache-token accumulation in `AgentMetricsCollector`, wired in `agent.ts`
  and `context-engine.ts`).

---

## 12. Non-Goals

Markus is deliberately a **product runtime for a digital workforce**, not a minimal coding
harness. To keep scope disciplined (in the spirit of Pi defining itself by what it refuses),
the following are explicit non-goals for the core runtime unless a concrete product need
arises:

- **In-core session tree / branch summaries** — long-collaboration branching is on the
  roadmap, not core today (Pi's strength; deferred).
- **Fully autonomous skills self-improvement loop** — agents can use skills/store and dream
  consolidation, but a default closed loop where the agent authors/edits its own `SKILL.md`
  is roadmap, not core (weaker than Hermes here by choice, for now).
- **Maximal always-on tool registry** — Markus keeps a small always-on core + discovery
  rather than exposing the full registry every call (see [tool-system.md](./tool-system.md)).

---

## 13. Deployment

### Quick start (npm)

```bash
npm install -g @markus-global/cli
markus start
```

Open the dashboard at `http://localhost:8056`.

### Local development (from source)

```bash
pnpm install && pnpm build
cp markus.json.example ~/.markus/markus.json   # Add API keys
node packages/cli/dist/index.js start
```

Same dashboard URL: `http://localhost:8056`.

### Environment Variables

| Variable | Description |
|----------|-------------|
| `OPENAI_API_KEY` | OpenAI API key (primary LLM) |
| `ANTHROPIC_API_KEY` | Anthropic API key (optional) |
| `DEEPSEEK_API_KEY` | DeepSeek API key (fallback) |
| `DATABASE_URL` | SQLite path override (default: `~/.markus/data.db`, format: `sqlite:/path/to/db`) |
| `JWT_SECRET` | JWT signing key (recommended for production) |
| `AUTH_ENABLED` | Enable login auth (default true) |
