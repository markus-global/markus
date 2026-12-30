# Markus documentation

One rule for this folder: **a document states how the system works now, or how it is meant to
work.** No changelogs, no "was removed", no banners. History lives in git; a reader who wants to
know what changed runs `git log -- <file>`.

## Read in this order

Five questions, one group each. A group is complete on its own — you do not need the other four
to understand it.

### 1. How a turn runs (execution)

The path from a signal to a stored result, and the cost shape of that path.

| Document | Answers |
|---|---|
| [architecture/architecture.md](./architecture/architecture.md) | The whole system on one page — component map, module map, system diagrams (§0.3) |
| [architecture/agent-runtime.md](./architecture/agent-runtime.md) | What an Agent is: identity, tools, clock, reflex set |
| [architecture/mailbox-system.md](./architecture/mailbox-system.md) | How a signal becomes a turn: enqueue, priority, attention, delivery, inter-agent delivery (§11) |
| [architecture/concurrent-processing.md](./architecture/concurrent-processing.md) | Many agents, many sessions, one process: leases, locks, preemption |
| [architecture/context-assembly.md](./architecture/context-assembly.md) | What enters the prompt and in what order |
| [architecture/prompt-engineering.md](./architecture/prompt-engineering.md) | The prompt as three tiers: stable / semiStable / volatile, and the cache boundaries between them |
| [architecture/tool-system.md](./architecture/tool-system.md) | The tool surface: registration, capability packs, permission gates |
| [architecture/embedded-browser.md](./architecture/embedded-browser.md) | Built-in browser: agent browser session / viewer / conversation context, `present_page`, per-session page ownership & viewport |
| [architecture/tool-loop-harness.md](./architecture/tool-loop-harness.md) | The tool loop itself: iteration limits, elision, per-scenario harness |
| [architecture/streaming-and-reattach.md](./architecture/streaming-and-reattach.md) | Streaming out and re-attaching after a disconnect |

### 2. What it remembers (facts and memory)

One table of evidence-backed conclusions; everything else is a projection of it.

| Document | Answers |
|---|---|
| [architecture/facts.md](./architecture/facts.md) | The facts row contract: families, visibility, evidence, injection |
| [architecture/facts-visibility.md](./architecture/facts-visibility.md) | Visibility policy and pull-rate metrics |
| [architecture/memory-system.md](./architecture/memory-system.md) | Memory media: what is storage, what is a view, who may write |
| [architecture/derived-views.md](./architecture/derived-views.md) | The derived views (knowledge.md, NOTEBOOK.md, `[CLAIMS:]`) and why they have no writers |
| [architecture/cognitive-architecture.md](./architecture/cognitive-architecture.md) | How the agent thinks with those facts: recall, working context, consolidation |
| [architecture/learning-loop.md](./architecture/learning-loop.md) | How a session becomes a durable procedure, and the evolution path |

### 3. Who does what (work and obligation)

| Document | Answers |
|---|---|
| [architecture/work-hierarchy.md](./architecture/work-hierarchy.md) | Goals → projects → requirements → tasks: one owner per level |
| [architecture/state-machines.md](./architecture/state-machines.md) | Every state machine and its legal transitions |
| [architecture/task-attention-economy.md](./architecture/task-attention-economy.md) | Which signal owes whom a turn — obligation versus ambient |

### 4. How humans get in (channels and notifications)

| Document | Answers |
|---|---|
| [architecture/messaging-gateway.md](./architecture/messaging-gateway.md) | External IM platforms: mapping, routing, identities |
| [architecture/notification-delivery.md](./architecture/notification-delivery.md) | Notifications and approvals: destination resolution, dedup, context |
| [architecture/notification-sounds.md](./architecture/notification-sounds.md) | Notification sounds (mirror of `notificationSounds.ts`) |
| [architecture/team-chat.md](./architecture/team-chat.md) | Team chat: channels, membership, member versus guest |
| [architecture/remote-access.md](./architecture/remote-access.md) | Remote access: tunnel, frozen contract, configuration |

### 5. Platform boundaries

| Document | Answers |
|---|---|
| [architecture/configuration-model.md](./architecture/configuration-model.md) | Where each value lives |
| [architecture/limits.md](./architecture/limits.md) | Every numeric limit and the rule for adding one |
| [architecture/architecture-fragility.md](./architecture/architecture-fragility.md) | Where the design is fragile, and what holds it up |
| [architecture/desktop-auto-update.md](./architecture/desktop-auto-update.md) | Desktop packaging and update distribution |

## Other folders

| Folder | Holds |
|---|---|
| [api/reference.md](./api/reference.md) | REST endpoints, generated from the route table |
| [api/guides/websocket.md](./api/guides/websocket.md) | WebSocket events (hand-written — a guide, not a contract) |
| [guides/](./guides/) | Task-oriented how-tos: development, coding tools, release, community, skill ecosystem, mailbox audit |
| [design/](./design/) | Proposals that are not shipped yet. A design leaves this folder when it ships. |
| [records/](./records/) | Point-in-time engineering records. Frozen; superseded by the living docs above. |

## Writing a document

1. **State the invariant first.** Then the mechanism, then the anchors (`file:line`).
2. **One fact, one writer.** If a doc explains a mechanism that lives in code, the code wins —
   a doc that contradicts code is a bug in the doc.
3. **No history.** Do not describe what used to be; describe what is. If a mechanism is gone, the
   document about it is gone too.
4. **No banners.** A page that opens with "superseded" should be deleted or rewritten.
5. **Every numeric limit goes in [limits.md](./architecture/limits.md)**, every configuration
   value in [configuration-model.md](./architecture/configuration-model.md).
