# Tool System

> **2026-12-24 — CLI-only tool transport:** the model-visible business tool schema was removed; business tools go through `markus tool` (see §1.4). §1.0.1–§1.3 retain the selector mechanics that now feed the native control-plane candidate set, and any `discover_tools` references there describe the prior mechanism.

> Last updated: 2026-12

How Markus decides **which tools an agent can see**, how tool results are shaped and
returned, how the **tool-execution loop** drives the model until it is done, and how
**subagents** are spawned with budget guardrails.

Related docs: [agent-runtime.md](./agent-runtime.md) (SSOT for packs/budgets),
[prompt-engineering.md](./prompt-engineering.md) (how tool definitions and
results are packed into context), [mailbox-system.md](./mailbox-system.md) (the attention
loop that owns each turn), [streaming-and-reattach.md](./streaming-and-reattach.md) (how
tool progress and tool errors reach the client), [coding-tools.md](../guides/coding-tools.md)
(external coding CLIs, a distinct concern from the general tool loop).

---

## 1. Tool Selection

Not every registered tool is sent to the model on every call. Sending the full registry
would inflate the system/tool prefix (token tax) and dilute the model's attention. The
[`ToolSelector`](../../packages/core/src/tool-selector.ts) chooses a working set per call
**within a Scenario Capability Pack** ([agent-runtime.md](./agent-runtime.md) §2).

### 1.0 Spec: Scenario Capability Packs

This table is the **single authoritative pack definition**. `agent-runtime.md` §2.1 points here
instead of carrying its own copy; on 2026-11-15 the two copies had already drifted (one put
`heartbeat` in `reflex`, the other in `converse`, and one omitted `workflow_action`). The code
(`packages/core/src/capability-packs.ts`) is the final authority and agrees with this table.

MUST: Each scenario maps to exactly one pack: `reflex` | `converse` | `execute` | `govern`.

| Pack | Scenarios |
|------|-----------|
| `reflex` | `memory_consolidation` (dream), `memory_flush`, `distillation` |
| `converse` | `heartbeat`, `chat`, `a2a`, `group_chat`, `comment_response`, `requirement_action`, `workflow_action` |
| `execute` | `task_execution` |
| `govern` | `review` |

`scenarioToPack()` ends in `default: return 'converse'`, so every scenario name not listed above
(including `loop`) lands in `converse`. `govern` is reached by `review` alone.

`heartbeat` is `converse`, not `reflex`: a heartbeat turn is a full conversational turn with the
same capability as a chat turn, and it no longer runs on a slim reflex toolset.

MUST: `reflex` default allowlist MUST be the slim core in AGENT-RUNTIME §2.2
(MUST NOT include `package_install`, `goal_*`, `spawn_subagent(s)`, `deliverable_create`, …).

MUST: Default `converse` MUST NOT include `spawn_subagents` or `deliverable_create`
(available via `discover_tools` only).

MUST: `execute` MUST include code/shell/coding capability groups.

Test IDs: `A-pack-reflex-tools`, `A-pack-converse-no-spawn`, `A-pack-execute-has-code`.

### 1.0.1 Spec: progressive disclosure — no budget eviction

MUST: Boot/create/restore MUST **register** skill/MCP/Feishu tools without `activateTools`.
LIVE schemas enter only via `discover_tools`. Sticky `recentToolNames` MUST NOT re-activate
skill/MCP namespaces.

MUST NOT: Shrink the tool face to fit a token budget. There is no eviction mechanism: every
first-party tool is immune and external tools enter only via sticky activation, so no legal
eviction victim exists. The tool face is a FIXED segment — when the prompt is too big, ContextOS
compresses the VARIABLE segment (history). Availability is a hard invariant, not a budget line.

MUST: `discover_tools.description` is a pure function of the tool registry and
the skill catalog — never of the per-turn selection — because `tools` serialises
ahead of `system` + `messages`, so any per-turn drift there invalidates the whole
cached prefix. Regression guard:
`packages/core/test/tool-selector.test.ts` → `CACHE: discover_tools description is
byte-stable regardless of per-turn recentToolNames`.

MUST: Activated skill bodies inject as `## Activated Skills` (not under the converse
`dynamicContext` 800-char cap).

Test IDs: `A-pack-execute-has-code`; tool-face survival suites `action-tool-reachability`,
`task-lifecycle-tool-reachability`, `capability-packs` (face far beyond any former budget,
nothing dropped).

### 1.0.2 Spec: action tools are always present

History (2026-10-13 → 2026-11-20): the face used to be capped by a token budget and evicted
by tier + schema size, so an agent under pressure could silently lose the tools that let it
**act** — create / update / submit work, read its ledger, look at its queue, answer a human.
Action tools are eviction-immune and no eviction mechanism exists (§1.0.1). The face is never shrunk for size; the whitelist below
is now a reachability assertion, not an eviction exemption.

| Rule | Statement |
|---|---|
| Whitelist is derived | `ACTION_TOOL_GROUPS` in `packages/core/src/capability-packs.ts` groups action tools by need (`task`, `ledger`, `human`); `ACTION_TOOL_IDS` is derived from those groups, never hand-listed. |
| Fail closed on a ghost id | A name in the whitelist that is absent from the tool registry is a startup/test error, not silently filtered. The live sample: `request_user_input` was copied out of prose into an intended whitelist and did not exist in the registry. |
| Action tools are not situational extras | They are selected unconditionally for the active pack, never treated as optional keyword additions. |
| The face is never shrunk for size | No budget eviction exists (§1.0.1). Context pressure compresses history, never the tool face. |
| Single switch | One derived set answers "is this tool required", and selection and the reachability assertion both read it. |

### 1.1 Selection inputs

`selectTools()` unions the following sources into the working set **for the active pack**:

| Source | What it adds | Notes |
|--------|--------------|-------|
| **Pack core** | Pack-specific always-on tools | Replaces unbounded global BASE for converse/reflex |
| **Role tools** | `isManager` / `isTaskExecution` / `isReview` within pack rules | e.g. execute unions `code` + `shell` + `coding` |
| **Keyword groups** (`TOOL_GROUPS`) | Accelerator when message matches | MUST respect toolDef budget |
| **Group membership is a delivery requirement** | A new tool that matches no group and is not in `BASE_TOOL_NAMES` is unreachable in practice — it exists, but no turn ever selects it, so it is only obtainable by a model that thinks to call `discover_tools` | Adding a tool without registering it here (or as base) is an incomplete delivery, not a tuning detail — see `tool-selector-activation.test.ts` |
| **Recent tools** (`recentToolNames`) | Session reactivation | Sticky but budget-capped |
| **`discover_tools`** | Always appended | Progressive disclosure entry point |
| **`notify_user` / `request_user_input`** | Always appended (non-dream) | Human communication + HITL |

### 1.2 Design rationale (Pi / Hermes)

- **Pi** ships ~4 default tools and leans on `bash` + progressive discovery, keeping the
  tool tax near zero. **Hermes** registers a large registry (~70 tools) but keeps the
  active toolset stable per session.
- Markus sits between: a small always-on core + on-demand discovery + keyword acceleration.
  The core-plus-discover shape is the right one; the weakness is relying on **keyword
  matching** as the *only* path to many groups.

### 1.3 Spec: core-always-on + discover (keyword as accelerator only)

- **Behavior**: A fixed **core tool set** is present on every call regardless of message
  content. Long-tail tools are reachable via `discover_tools`. Keyword-group matching only
  *accelerates* (pre-loads likely tools); it is never the sole gate for a core capability.
  Session-aware reactivation (`recentToolNames`) is retained.
- **Invariants**:
  - Core tools are present for *any* input, including empty, synthetic-continuation, and
    short follow-up messages.
  - A previously-used tool remains available for the rest of the session.
  - `discover_tools` is always present.
- **Design rationale**: Fixes the miss where a short follow-up or a
  synthetic `[Continue…]` continuation message failed to re-match keywords and
  dropped tools the turn actually needed (e.g. multimodal).
- **Testing** (`packages/core/test/tool-selector.test.ts` — the "B2:" cases):
  - Core tools + `discover_tools` present for empty / whitespace / synthetic / short input,
    and a missing message does not throw.
  - Historical multimodal-continuation case keeps `generate_image` via `recentToolNames`.
- **Status**: implemented (base/core + `discover_tools` + `notify_user`/`request_user_input`
  are added unconditionally; keyword matching is now explicitly an accelerator and a
  blank/undefined message is handled safely).


### 1.4 Spec: CLI tool gateway

The model-visible tool face is a small native control plane; the rest of the
registered tools are exposed through `markus tool list / describe / call`
(plus `markus tool skill ...`). This is the only business-tool transport (the
earlier native mode was removed before 1.0). Historical sessions keep their
messages and old `toolSchemas` as read-only history; they do not restore a
native business-tool face.

- **Transport**: `shell_execute` is the carrier. At execution time it mints a
  process-local `mkt_*` token bound to the agent and `_shellContextId` and
  injects `MARKUS_AGENT_ENDPOINT`/`MARKUS_AGENT_TOKEN` (persistent shells export
  it before the command; one-shot spawns pass it in `env`). `background_exec`
  mints the same per-call credential into its child's spawn env (same
  `_shellContextId`, TTL covering the session's `timeout_seconds` window), so
  `markus tool` works inside a background command too. Tokens use a **sliding
  window**: every successful resolve renews `expiresAt = now + TTL`, the token
  lapses one TTL after its last use, and the default TTL is
  `SHELL_TIMEOUT_MAX_MS` (30 min) + a 5 min margin (35 min) so a command that
  runs to its full timeout can still call the CLI at the end (`background_exec`
  stretches the same TTL to cover `timeout_seconds`, capped at 24 h).
  `Agent.stop()` revokes the agent's outstanding tokens (single writer: the stop
  path). The endpoint is the API server's URL (default
  `http://localhost:8056`). The token never enters argv.
- **HTTP gateway**: `/api/agent-tools/list`, `describe`, `call`, `skill` require
  `Authorization: Bearer <agent-tool-token>` and deliberately do not accept the
  human session cookie. Source address is not an authorization boundary; the
  server bind address controls reachability. APIServer resolves the token to
  agent/session and calls the same Agent execution path (`executeTool`) so
  profile allowlists, write locks, approval callbacks, activity logs and result
  offloads still apply. The model-turn schema gates (pack / scenario /
  work-context / loop) are not applied here: a gateway caller supplies explicit
  tool args (for example `task_id`), and the tool schema validates them. Skills
  are loaded through `markus tool skill use`, which injects instructions and
  registers its MCP tools; the gateway does not need a sticky activation gate
  because no business schema is emitted. A separate HTTP callback does not
  inherit the turn's AsyncLocalStorage, so `executeToolInternal` captures the
  worker workspace, `taskAsyncContext` (taskId / requirementId / workUnitRef /
  task-scoped tools / submission), `mailboxTurnContext`, `chatSubagentContext`
  and the caller's held-lock context; `runInGatewaySessionContext` re-enters all
  of them. `effectiveArgs` still injects `_shellContextId`,
  `_browserSessionId` and `_terminalSessionId` from the token's session id.
  This capture is internal convenience for `shell_execute` callers; an external
  CLI caller needs only a valid endpoint + token and explicit arguments. The
  capture cache is LRU-bounded (128 sessions, touched on both read and write),
  so a hot session is not evicted by cold insertions.
- **CLI client**: `markus tool` is a normal HTTP client. It reads the endpoint
  from `MARKUS_AGENT_ENDPOINT`, `--server`, `MARKUS_API_URL`, then defaults to
  `http://localhost:8056`; the token comes from `MARKUS_AGENT_TOKEN` or
  `MARKUS_AGENT_TOKEN_FILE`. `shell_execute` provides them for Markus agents,
  but any other agent runtime or script with the same token can invoke it.
  An *explicit* `--server` wins over `MARKUS_API_URL`; the root option's
  commander default (`MARKUS_API_URL || localhost`) is not treated as an
  explicit flag (otherwise the `MARKUS_API_URL` branch would be unreachable).
- **CLI timeouts**: read/control requests (`list`, `describe`, `skill ...`)
  abort after 60 s (`MARKUS_AGENT_TIMEOUT_MS` overrides, `0` disables).
  `markus tool call` has **no default timeout**: approval-gated tools are
  executed inside the gateway handler and block until a human decides, so a
  client-side deadline would abort a legitimate approval wait. Opt in per call
  with `--timeout <ms>`. A client abort is **not** cancellation: the server
  keeps running the tool (`invokeGatewayTool` is awaited to completion), so a
  timed-out call may still have effects — callers must observe state rather
  than assume nothing happened. This is also true when the shell kills the CLI
  process (e.g. `shell_execute` timeout): the server-side execution is orphaned.
- **`skill import` paths**: `<path>` is resolved on the **server process** cwd
  (the process running `markus start`), not the caller's cwd — pass an absolute
  path.
- **Desktop distribution**: `packages/cli/dist/markus.mjs` is the single bundled
  artifact (`bin.markus` and Desktop's `app.asar/dist/markus.mjs` both point at
  it). The desktop `build.mjs` copies it to `dist/markus.mjs`; electron-builder
  unpacks `dist/markus.mjs` plus `node_modules/ws/**` (the only bare package the
  bundle still imports statically — everything else is bundled), and the
  `~/.markus/bin/markus` shim runs it with `ELECTRON_RUN_AS_NODE=1`.
  `scripts/smoke-cli-bundle.mjs` (`pnpm smoke:cli-bundle`, CI job
  `cli-bundle-smoke`, run after `pnpm --filter @markus-global/cli build:bundle`)
  executes the real bundle against a stub gateway (`tool list` / `tool call` /
  `--timeout` / missing token) and cross-checks that packaging wiring, so the
  "Desktop ships `markus tool`" claim stays verified rather than asserted.
- **MCP**: MCP servers are not a separate transport. Global MCP
  servers and the `mcpServers` declared by assigned skills register ordinary
  gateway tools named `<server>__<toolName>` (for example
  `chrome-devtools__navigate_page`, `feishu-lark__docx.builtin.search`). For a
  skill that is not connected yet, `markus tool skill use <skill>` runs the
  skill MCP activator, registers the server's tools and returns
  `available_tools`; then `markus tool list --query <server>`,
  `markus tool describe <name>` and `markus tool call <name> --args-file -`
  are the only steps. Chrome connects lazily on first use; its browser session
  identity (`_browserSessionId`) comes from the token's sessionId. Native Feishu
  helpers (`feishu_send_message` / `feishu_send_image`) are registered when
  Feishu is configured and also appear in `markus tool list`. MCP tools never
  enter the native schema and, once registered, need no sticky activation gate.
  Per-agent access is therefore "is this tool registered on this agent":
  global MCP servers apply to all agents; an assigned skill's `<server>__*`
  tools connect only for that agent. `assignmentOnly` skills (computer-use)
  are hidden and denied by the skill catalog / activation paths for unassigned
  agents, and removing the assignment deactivates their MCP tools. The
  per-agent profile `toolWhitelist` / `toolBlacklist` now also filters the
  gateway catalog and calls, and the per-turn `allowedTools` guard remains.
- **Built-in browser tools (`chrome-devtools__*`)**: one tool list serves three backends
  (desktop embedded `WebContentsView` / Chrome-extension bridge / npx
  `chrome-devtools-mcp`). `chooseChromeDevtoolsBackend()` in `markus-browser-mcp.ts` is the
  single routing decision; `EMBEDDED_ONLY_TOOLS` (`present_page`) returns one shared "not
  supported by this backend" message for the other backends.
  `BrowserSessionManager` wraps tools per `agentId::sessionId`, injects the caller's own
  page as `_pageId` (explicit `pageId` wins), and the desktop backend marks `[selected]`
  from that caller page — there is no process-global selected page. `present_page` asks
  the user to look at a page: a non-blocking invitation, never an automatic panel open.
  Agent pages are session resources viewed in the user's right-panel browser tab (never
  auto-opened, tab close only unbinds). Full design:
  [embedded-browser.md](./embedded-browser.md).
- **Native set**: `AGENT_TOOL_GATEWAY_NATIVE_NAMES` in `capability-packs.ts`
  (shell_execute, view_image, generate_image, notify_user, request_user_input,
  end_turn, schedule/cancel wakeup, heartbeat interval, rest, right-panel
  toggles) plus `terminal__*`. Non-native, non-retired tools are filtered from
  the LLM schema, deferred native tools are added back where their scenario gate
  allows, and `discover_tools` is removed from the face. The system prompt uses
  the `markus tool` discovery wording unconditionally.
- **Human CLI**: the top-level `markus` lifecycle surface is `start`, `init`,
  `doctor`, `update`, and the agent-facing `tool`; process supervision lives
  under a hidden `admin`. The human business CRUD commands are no longer
  registered (their modules remain for tests/tooling). `markus tool` is the
  canonical agent-facing entry, not a human API client.
- **Prompt catalog (frozen baseline)**: the `## Business Tool Catalog` block in the
  STABLE system-prompt tier is rendered from `Agent.getGatewayToolCatalogForPrompt()`
  — a **per-agent snapshot frozen at the first prompt build** (group + name + one-line
  summary, no schemas), built from the agent's own registry with the static filter
  only (native/retired excluded + profile whitelist/blacklist). It is never
  recomputed, so per-turn `allowedTools`, task-scoped tools and late registry
  changes (skill/MCP activation) cannot rewrite the cached prefix. It is **not** the
  same set as `markus tool list`: `getGatewayToolCatalog(sessionId)` stays the live
  per-call authority (session/turn scoped). Documented relation (no parity claim):
  at freeze time the prompt catalog covers the same static baseline as the CLI list,
  but a prompt-listed tool can still be denied by a per-turn `allowedTools` gate or
  a task-scoped tool map, and a tool registered after the freeze appears in the CLI
  list only. Guard: `packages/core/test/gateway-catalog-stability.test.ts`.
  Measured cost (2026-12-26 real session, 161 tools): 21,282 chars ≈ 5,323 heuristic
  tokens in the STABLE prompt vs 4,050 tokens for the 17-tool native control plane, so
  the catalog is now the largest fixed-prefix item. Before/after readings:
  [docs/records/2026-12-26-agent-tool-cli-gateway-measurement.md](../records/2026-12-26-agent-tool-cli-gateway-measurement.md).
- **Loop guard & activity for gateway calls**: every `markus tool call` is recorded
  in the loop detector under `gateway:<tool>` and checked immediately (5 identical
  calls → warning, 10 → critical). For an **in-turn** call (the turn's activity is
  live) the warning is appended to the session as `[SYSTEM] Loop detected` and a
  critical finding trips the same tool-loop break the native detector uses
  (`checkToolLoopGuard` — the single decision point for both sync and streaming
  loops); each in-turn call also emits a lightweight `tool_start` / `tool_end` pair
  on the turn's activity (`metadata.via = 'gateway'`, `arguments`; `tool_end` also
  carries `durationMs` and `success`). Outside a turn
  (no live activity, e.g. a free-standing external CLI caller) neither the warning
  nor the activity entry is emitted.
- **Limits**: per-turn `allowedTools` (for example comment_response) is
  respected by the gateway; approval-gated calls still use the existing
  blocking callback (no async approval-id resume protocol), and MCP/browser
  descriptor paths are not specially validated in this cut. Historical chat
  messages / old `toolSchemas` are preserved for display and display only.
  `maxToolIterations` still counts native loop rounds only — gateway calls run
  inside `shell_execute` (one native round can contain many gateway calls); the
  repetition guard for those is the `gateway:<tool>` loop record above, not the
  iteration cap. The prompt catalog is a frozen snapshot: a tool registered later
  (skill/MCP activation) is reachable through `markus tool list` / `describe`
  immediately but does not appear in the prompt until the agent is recreated.

---

## 2. Tool Result Envelope

Tool results are strings the model reads back as `tool` messages. A consistent envelope
lets the model, the tool loop (loop detection, error handling), and the activity UI agree
on success vs failure. Canonical helpers live in
[`tools/result.ts`](../../packages/core/src/tools/result.ts):

```
toolOk(data)  → {"...data", "status":"success", "success":true}
toolErr(msg)  → {"...extra", "status":"error", "error":"<msg>"}
```

`isToolErrorResult(result)` recognizes the failure conventions currently in use:
`status: 'error' | 'denied' | 'rejected'`, `success: false`, or a truthy top-level
`error` without `success: true`.

### 2.1 Spec: strict, uniform failure detection

- **Behavior**: `isToolErrorResult` must classify a genuine failure as an error even when
  the tool returned a **non-JSON plain-text** error string (e.g. `"Error: ..."`), not only
  structured JSON. New tools use `toolOk` / `toolErr`; legacy shapes remain recognized but
  emit a one-time `warn` to drive migration.
- **Invariants**:
  - Plain-text error strings are detected as failures (not silently treated as success).
  - `{ success: true, error: null }` is still success (defensive).
  - Canonical `toolOk` / `toolErr` round-trip correctly.
- **Design rationale**: A failure mis-read as success corrupts the loop detector and the
  activity UI (shows a failed step as done). Mirrors Pi's "errors are values" discipline.
- **Testing** (`packages/core/test/tool-result.test.ts` — "B1: recognises non-JSON
  plain-text errors" / "…does not misclassify ordinary plain text"):
  - Plain-text errors (`Error:`, `Failed…`, `TypeError:`, `Traceback…`, `Cannot…`,
    `Unable to…`, `Fatal…`) → `isToolErrorResult === true`.
  - Ordinary prose (including mid-sentence "error") and success strings → `false`.
  - Legacy `{error}` / `{success:false}` still detected.
- **Status**: implemented (anchored `PLAIN_TEXT_ERROR_RE` fallback in
  `isToolErrorResult`).

### 2.2 Large tool-result offload

Results larger than `TOOL_RESULT_OFFLOAD_CHARS` (12,000 chars) are written to
`{dataDir}/tool-outputs/…` and replaced with a **preview + file path** so the model can
`file_read` the rest in chunks (browser snapshots get a larger 30k preview;
`file_read` output is exempt to avoid an offload loop). See
[`Agent.offloadLargeResult`](../../packages/core/src/agent.ts).

- **Spec**: The offload replacement is a clearly-marked, machine-recognizable envelope
  carrying the full-content **path**, so downstream summarization never drops the pointer.
  When a tool cannot complete because output was offloaded/omitted, it returns an explicit
  `{ ok:false, path, reason }`-style result rather than an optimistic success.
- **Testing** (`packages/core/test/memory-store.test.ts` — "addLongTermMemory result (B1)"):
  a normal `knowledge.md` write returns `{ ok: true }`; an over-cap write is refused with
  `{ ok: false, reason }`, and the `memory_update` / `memory_update_longterm` tools return a
  structured `status:'error', ok:false` result (recognized by `isToolErrorResult`). Offload
  returns a result containing the file path.
- **Status**: implemented for the `knowledge.md` refusal path — `addLongTermMemory` is alive
  (packages/core/src/tools/memory.ts:364) and its on-disk SSOT is `knowledge.md`
  (memory/store.ts:627 — "always knowledge.md after ensure (never write legacy MEMORY.md)").
  It returns a structured result surfaced by the memory tools. Offload envelope with path
  is unchanged (already machine-recognizable).

---

## 3. Tool-Execution Loop

A "turn" runs the model, executes any tool calls it emits, appends the results, and calls
the model again — until the model stops requesting tools (or a safety cap is hit). Markus
runs this loop in several entry points in [`agent.ts`](../../packages/core/src/agent.ts):
streaming chat (`handleMessageStream`), non-streaming chat (`handleMessage`), task
execution (`executeTask` / `executeTaskConcurrent`), and respond-in-session
(`respondInSession`). (Completion is the typed `end_turn` signal.)

Shared safety behavior across paths:

- **Iteration cap** `DEFAULT_MAX_TOOL_ITERATIONS = 200` (task execution is uncapped by
  design; heartbeat runs with smaller caps).
- **Tool arg casing aliases** so snake_case vs camelCase never causes an infinite retry.
- **Loop detection** to break repeated identical tool calls.
- **`max_tokens` continuation** via a synthetic `[Continue…]` user message.
- **Parallel tool execution** on the streaming path; interrupt-aware sequential execution
  where preemption matters.

### 3.1 Spec: shared turn helper (incremental consolidation)

- **Behavior**: The common sub-steps of the loop — tool execution, error classification
  (`isToolErrorResult`), loop termination, and the `max_tokens` continuation
  decision — are extracted into shared helpers invoked by all paths, so behavior does not
  diverge between entry points. This is an **incremental** consolidation, not a rewrite of
  the ~7k-line file. The first extraction covers the two loop-control decisions that were
  copy-pasted at every loop site: `shouldContinueToolLoop(response)` (keep iterating
  while the model still wants tools or was cut off by `max_tokens`) and
  `needsMaxTokensContinuation(response)` (a `max_tokens` cutoff without tool calls needs a
  "continue" nudge). Error classification (`isToolErrorResult`) was already shared, and loop
  termination now reads the typed `end_turn` signal (`endTurnRequested`) instead of a text
  completion marker — see [mailbox-system.md](./mailbox-system.md) "Completion protocol".
- **Invariants**: all paths produce identical decisions for the same
  (tool result, finishReason, `end_turn`) inputs; existing loop/casing/`max_tokens` behavior is
  preserved (regression-guarded by the agent-loop tests). The helpers are pure and always
  return a `boolean` (never a truthy `toolCalls.length`).
- **Design rationale**: aligns with Pi's `pi-agent-core` and Hermes's single
  `conversation_loop` — one authoritative loop, many entry points.
- **Testing** (`packages/core/test/agent-loop.test.ts` — the "B5:" cases): unit tests for
  `shouldContinueToolLoop` / `needsMaxTokensContinuation`; the full loop suites
  (`agent-loop`, `agent-core`, `agent-extended`) run green as an equivalence guard.
- **Status**: implemented (pure `shouldContinueToolLoop` / `needsMaxTokensContinuation`
  exported from `agent.ts`, wired at all five loop sites). Further sub-step extraction
  (unified tool-execution/error-append) remains incremental future work.

---

## 4. Subagents

`spawn_subagent` and `spawn_subagents` run focused child agents with a **fresh, isolated
message history** that inherits the parent's tools and returns synchronously as a
`tool_result`. See [`tools/subagent.ts`](../../packages/core/src/tools/subagent.ts).

Current guardrails:

- `SUBAGENT_MAX_PARALLEL = 10` caps concurrent children per `spawn_subagents` call.
- Each child has its own `maxIterations` (defaults to the parent's tool-iteration cap; the
  hard default is otherwise unbounded).

### 4.1 Design rationale (Hermes)

Hermes treats subagents as **processes**: independent iteration budgets, and it documents
that parent + child total iterations can exceed the parent cap — but bounds delegation with
`delegation.max_iterations`. Markus has per-child caps and a parallel-count cap but **no
aggregate budget** across a fan-out.

### 4.2 Spec: aggregate fan-out budget

- **Behavior**: A `spawn_subagents` fan-out enforces an **aggregate** iteration/cost ceiling
  across all children (in addition to per-child caps and `SUBAGENT_MAX_PARALLEL`). Exceeding
  it returns a structured error result rather than launching unbounded work.
- **Invariants**:
  - Total child iterations/cost for one fan-out cannot exceed the aggregate ceiling.
  - Under the ceiling, parallel execution behaves as today.
  - Over the ceiling, the tool returns `{ status:'error', … }` (recognized by
    `isToolErrorResult`).
- **Design rationale**: 10 parallel children × a large per-child cap can silently multiply
  CU/token spend; an explicit aggregate budget makes the cost bounded and observable.
- **Testing** (`packages/core/test/subagent-tools.test.ts` — the "B4:" cases):
  `runSubagentLoop` with a shared budget stops after exactly `remaining` iterations and marks
  its result; `spawn_subagents` with looping children returns `budgetExceeded: true` and the
  aggregate ceiling.
- **Status**: the breaker mechanism exists (`runSubagentLoop` accepts `aggregateBudget` /
  the legacy `sharedBudget` and reports `budgetHit: 'aggregate'`), but **its only
  producer is gone**: `spawn_subagents` does not pre-allocate a shared pool, because doing so made the
  breaker behave as the fan-out's schedule and let siblings starve each other. Scheduling now lives
  in `work_units.budget` / `used`; the per-child budget is independent and finite
  (`SUBAGENT_DEFAULT_ITERATION_BUDGET`). `SUBAGENT_MAX_AGGREGATE_ITERATIONS` is therefore derived
  *from* the per-child default (a cost ceiling, not an input to it) and applies only to a caller
  that supplies a breaker explicitly. Per-child `maxIterations` and `SUBAGENT_MAX_PARALLEL` still apply.
