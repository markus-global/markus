/**
 * Centralized limits for agent-facing context and tool responses.
 *
 * Every numeric limit that controls what agents see — in tool responses,
 * execution prompts, reviewer notifications, or system prompts — is
 * defined here with a documented rationale.  Call sites import from this
 * module instead of using inline magic numbers.
 *
 * Guidelines for changing these values:
 *   • Increasing a limit gives agents more context but costs more tokens.
 *   • Decreasing a limit saves tokens but may cause agents to miss critical
 *     information (especially notes used for human↔agent communication).
 *   • After changing, grep for the constant name to find all affected paths.
 */

// The stale-drop set is a **projection of the registry** (see
// `TRIAGE_STALE_DROP_TYPES` below). The registry is the only writer of
// "is this type droppable by age"; this module must not keep a second copy.
import { MAILBOX_TYPE_REGISTRY, producibleIn, type ChannelMode, type MailboxItemType } from './types/mailbox.js';

// ─── Tool Response Limits ────────────────────────────────────────────────────
// These control what `task_get` / `task_list` return to the calling agent.

/** Max notes returned by `task_get` in default (non-full) mode.
 *  Notes are the primary human↔agent communication channel — must be
 *  generous enough to cover an ongoing conversation without requiring
 *  `full=true` every time. */
export const TASK_GET_NOTES_DEFAULT = 50;

/** Max deliverables returned by `task_get` in default (non-full) mode.
 *  Deliverables are rarely >10; cap prevents accidental token explosion
 *  for long-running scheduled tasks that accumulate deliverables. */
export const TASK_GET_DELIVERABLES_DEFAULT = 20;

/** Max status transitions returned by `task_get`/`requirement_get` in default mode.
 *  Shows the most recent transitions; older ones are omitted with a hint. */
export const TASK_GET_STATUS_HISTORY_DEFAULT = 10;

/** Max requirements returned by `requirement_list`.
 *  Prevents token explosion when many requirements accumulate over time. */
export const REQUIREMENT_LIST_DEFAULT = 50;

/** Max comments returned in `task_get` / `requirement_get` default mode.
 *  Most recent comments are shown; older ones are trimmed with a hint. */
export const ENTITY_COMMENTS_DEFAULT = 20;

// ─── Execution Prompt Limits ─────────────────────────────────────────────────
// These control how much context the agent receives when resuming a task
// (previous execution logs, notes, dependency context, comments).

/** Max notes included in the task execution prompt.
 *  These appear in "Task Notes (accumulated knowledge)" and in the
 *  no-prior-context notes section.  Covers the recent conversation
 *  history; older notes are summarized by the "N of M" hint. */
export const PROMPT_TASK_NOTES_MAX = 30;

/** Max characters per note in the execution prompt.
 *  Long notes (e.g. pasted logs) are truncated to keep the overall
 *  prompt within token budget. */
export const PROMPT_TASK_NOTE_CHARS = 1200;

/** Max notes per dependency task shown in the execution prompt.
 *  Dependencies are secondary context — show enough for continuity. */
export const PROMPT_DEP_NOTES_MAX = 5;

/** Max characters per dependency note. */
export const PROMPT_DEP_NOTE_CHARS = 500;

/** Max characters for a dependency task's description. */
export const PROMPT_DEP_DESC_CHARS = 300;

/** Max execution rounds shown in the "Execution timeline" prompt section.
 *  More rounds → more context for retries; 3 is usually sufficient. */
export const PROMPT_EXECUTION_ROUNDS_MAX = 3;

/** Max characters per execution log entry in the prompt. */
export const PROMPT_LOG_ENTRY_CHARS = 800;

/** Max recent error entries shown in the execution prompt. */
export const PROMPT_RECENT_ERRORS_MAX = 10;

/** Max human/external comments included in the execution prompt.
 *  These are high-signal; 5 recent items cover most feedback threads. */
export const PROMPT_HUMAN_COMMENTS_MAX = 5;

// ─── Reviewer Notification Limits ────────────────────────────────────────────

/** Max notes included in the reviewer notification message.
 *  Reviewer gets a compact summary; they can `task_get` for full detail. */
export const REVIEWER_NOTES_MAX = 5;

// ─── System Prompt (Task Board) Limits ───────────────────────────────────────
// These appear in the agent's system prompt to provide situational awareness.

/** Max of the agent's own active tasks shown in the system prompt. */
export const SYSTEM_MY_TASKS_MAX = 15;

/** Max team tasks (assigned to others) shown in the system prompt. */
export const SYSTEM_TEAM_TASKS_MAX = 10;

/** Max characters of task description in the system prompt task board.
 *  Just enough to identify the task; full description comes from
 *  execution context or `task_get`. */
export const SYSTEM_TASK_DESC_CHARS = 150;

// ─── Project / Requirement Context ───────────────────────────────────────────

/** Max characters for project description in execution prompt. */
export const PROMPT_PROJECT_DESC_CHARS = 300;

/** Max characters for requirement description in execution prompt. */
export const PROMPT_REQUIREMENT_DESC_CHARS = 500;

/** Max files listed in reviewer notification before "N more" hint. */
export const REVIEWER_FILE_LIST_MAX = 10;

/** Max characters for deliverable title/summary. */
export const DELIVERABLE_TITLE_CHARS = 200;

/** Max characters for revision reason in notification. */
export const REVISION_REASON_CHARS = 200;

// ─── Task Execution Retry Policy ─────────────────────────────────────────────

/** Max retries after transient errors (network, rate-limit). */
export const TASK_MAX_RETRIES = 3;

/** Max retries for mailbox items whose turn produced NO output at all.
 *  Keeps retry budget low because repeated failures with the same model
 *  are unlikely to self-correct. */
export const MAILBOX_ITEM_MAX_RETRIES = 2;

/**
 * THE completion protocol — a single, typed signal.
 *
 * Completion used to be signalled by a magic STRING the model had to emit
 * (`<<HANDLE_COMPLETE>>`). That protocol needed an instruction appended to every
 * mailbox message, a `<think>`-aware detector, a leak regex for malformed variants,
 * stripping at three display/persist sites, AND a whole extra LLM continuation call
 * to recover a missing token — and it still mis-judged legitimate turns as
 * "completion marker missing" → the item was requeued and eventually dropped
 * (8 in one day, 2026-10-04). Deleted in docs/records/platform-hardening-2026-10.md §6.
 *
 * The typed signal replaced it: an agent ends a turn by CALLING the `end_turn` tool
 * (unconditionally injected — see capability-packs.ts
 * `TOOL_DEF_PROTECTED`). A tool call cannot be paraphrased into prose, cannot leak
 * into a reply, and needs no detection heuristic or cleanup. This sentinel is how the
 * agent reports that typed fact to the mailbox/attention layer.
 *
 * Also returned by scheduled heartbeats to mean "this self-check completed" — a more
 * accurate statement than the old "here is a magic token".
 *
 * Internal-only: produced by the agent's `AttentionDelegate` wrapper (whose return
 * value only the attention controller reads) and by the heartbeat path. It never
 * reaches a peer or the UI: the reply a `sendMessage` caller receives is resolved
 * inside `processMailboxItemCore`, before the wrapper runs, and the delivery path
 * suppresses an empty reply.
 */
export const END_TURN_REPLY_SENTINEL = '[end_turn]';

/**
 * Legacy-token scrubber for the **retired** text-marker protocol.
 *
 * `<<HANDLE_COMPLETE>>` is no longer injected or detected (see above), but it is
 * still present in historical sessions, daily logs and `knowledge.md` sections that
 * get replayed into context — a model can imitate what it sees and emit the token
 * into a user-visible reply. Scrubbing it at the display/persist boundary keeps that
 * historical artefact out of what users read. Also matches the malformed variants a
 * weak model produced (`<HANDLE_COMPLETE>`, `< HANDLE_COMPLETE >`).
 *
 * This is a bounded compatibility shim, NOT part of the protocol.
 * **Removal criterion:** delete this function and its 2 call sites once no stored
 * session, daily log or knowledge file contains the token.
 */
const LEGACY_COMPLETION_TOKEN_RE = /<{1,2}\s*HANDLE_COMPLETE\s*>{1,2}/gi;

/** Strip the retired `<<HANDLE_COMPLETE>>` token (and its malformed variants). */
export function stripLegacyCompletionToken(text: string): string {
  return text.replace(LEGACY_COMPLETION_TOKEN_RE, '');
}

/** Max auto-retries when execution finishes without task_submit_review. */
export const TASK_MAX_NO_SUBMIT_RETRIES = 8;

/**
 * Progressive retry delays in milliseconds — exponential backoff with cap.
 *
 * Sequence: 30s, 1min, 2min, 4min, 8min, 10min (capped).
 * Each entry is the base delay for the corresponding attempt index (0-based).
 * Entries beyond the array length use the last value.
 */
export const TASK_RETRY_DELAYS_MS: readonly number[] = [30_000, 60_000, 120_000, 240_000, 480_000, 600_000];

/** Apply ±20% random jitter to a delay to avoid thundering-herd retries. */
export function withJitter(baseMs: number, factor = 0.2): number {
  const jitter = baseMs * factor * (2 * Math.random() - 1);
  return Math.max(0, Math.round(baseMs + jitter));
}

/** Delay (ms) before re-queuing a preempted task, giving the higher-priority
 *  item time to enter processing first. */
export const PREEMPT_REQUEUE_DELAY_MS = 3_000;

// ─── System Prompt: Memory & Knowledge Injection ─────────────────────────────
// These control how much memory context is injected into the system prompt.
// All agents see this on every LLM call — tuning affects quality vs. token cost.

/** Max characters for the unified "## Your Knowledge" section from knowledge.md.
 *  knowledge.md curated sections are loaded as a single block — no separate SOPs/lessons/etc.
 *  8000 chars ≈ ~2000 tokens — fits ~5 sections of agent-organized knowledge. */
export const SYSTEM_KNOWLEDGE_CHARS = 8000;

/** @deprecated Use SYSTEM_KNOWLEDGE_CHARS. Kept for backward compat. */
export const SYSTEM_SOPS_CHARS = 3000;
/** @deprecated Use SYSTEM_KNOWLEDGE_CHARS. Kept for backward compat. */
export const SYSTEM_LONGTERM_MEMORY_CHARS = 5000;

/** Hard cap on individual knowledge.md section content (chars).
 *  Prevents any single section from growing unbounded. */
export const MEMORY_MD_SECTION_MAX_CHARS = 3000;

/** GROWTH CEILING on the **CURATED REGION ON DISK** (chars) — NOT an injection ceiling.
 *
 *  ⚠️ This is NOT "the size of knowledge.md", and it is NOT "how much knowledge one
 *  turn injects". knowledge.md holds two kinds of content with different injection
 *  semantics and **separate** budgets (see MEMORY_OBSERVATIONS_MAX_CHARS):
 *
 *    • curated sections (`## <key>`) → eligible for injection every turn.
 *    • `## _observations`           → NOT injected, searched on demand.
 *
 *  What this constant bounds is the first region's size *on disk*: how much curated
 *  knowledge the agent may accumulate. It is enforced at the ONE write path
 *  (`MemoryStore`): a write that would **grow** the region past this line is
 *  **refused** (fail-closed, nothing written), while shrinking — merging, deleting,
 *  equal-size rewrites — always lands. That asymmetry is the point: the region is
 *  injected into every prompt, so the only way to add knowledge is to make room for
 *  it in the same operation.
 *
 *  History: this used to be report-only and the prompt merely *asked* the agent to
 *  slim down. Nothing enforced it, so regions drifted (a live agent read 21 178 /
 *  15 000 = 141% while 8 of its 11 sections stopped fitting into the prompt). A
 *  budget stated as a fact but enforced nowhere is a suggestion, and the model pays
 *  for it by losing sections it cannot see.
 *
 *  The injection ceiling is `knowledgeInjectionCapChars(knowledgeTokCap)` (i.e.
 *  min(SYSTEM_KNOWLEDGE_CHARS, knowledgeTokCap × 4) = 6000 / 4800 / 0), which is
 *  what `prepareKnowledgeForPrompt` truncates to and what the in-prompt banner
 *  reports (`MemoryHealth.injectedChars` / `injectionCapChars`).
 *
 *  15 000 chars ≈ 5 sections × 3 000. */
export const MEMORY_MD_CURATED_MAX_CHARS = 15_000;

/**
 * H19 — HARD ceiling for the curated (injected) region: the last-resort bound on
 * regions that were already over the growth ceiling before it was enforced. Writes
 * that would exceed it are refused (fail-closed, nothing written).
 *
 * With the growth ceiling in force, a region can only end up above
 * `MEMORY_MD_CURATED_MAX_CHARS` if it was already there, and only shrinking writes
 * reach this ceiling at all. It is kept as the outer bound on what can ever be
 * injected, and so that a legacy oversized region can still be compacted step by
 * step instead of deadlocking on the first write.
 *
 * Replaces the old `compressLongTermMemory()` behaviour, which silently archived the
 * LARGEST section bodies into `knowledge-archive.md` and left pointer stubs. That was
 * value-blind, invisible to the agent, inconsistent with the per-section policy
 * ("content is never silently truncated"), and was the root of H13. Measured: it never
 * legitimately fired for ANY agent (0 of 94 ever exceeded the soft budget).
 */
export const MEMORY_MD_CURATED_HARD_MAX_CHARS = 3 * MEMORY_MD_CURATED_MAX_CHARS;

/** Usage percent of the **injected-payload** budget at which the in-prompt health
 *  banner fires (and at which the `memory_stats` hint suggests consolidation).
 *
 *  The measured object is `MemoryHealth.injectionUsedPercent`
 *  = injectedChars / injectionCapChars for THIS turn — not the curated region
 *  against `MEMORY_MD_CURATED_MAX_CHARS` (that pair is reported separately as
 *  `curatedPercent`, report-only). Kept as ONE constant so the banner and the tool
 *  hint can never drift apart — see docs/architecture/architecture.md ("Your
 *  Knowledge") + docs/architecture/cognitive-architecture.md §3. */
export const MEMORY_HEALTH_WARN_PERCENT = 70;

/** Usage percent of the **observation-buffer** budget at which the periodic memory
 *  **dream cycle** (semantic prune / merge / promote, an LLM call) runs.
 *
 *  Deliberately the SAME constant as `MEMORY_HEALTH_WARN_PERCENT`: the pressure that
 *  makes the in-prompt banner warn the agent is the SAME pressure that makes the
 *  platform do its automatic part. That keeps the warning from ever being a dead end.
 *
 *  Why this exists at all (H14): the dream used to gate on `entries.length >= 50` — an
 *  *entry count*, while the budget is measured in *characters*. A buffer of a few LARGE
 *  entries (real entries carry `data-meta` JSON, ≈960 chars each) can sit at 99% of its
 *  30 000-char budget with ~31 entries — the count never approaches 50, so the dream
 *  silently never ran and the buffer was only ever trimmed *mechanically* (lossless
 *  oldest-first archive), never *semantically* cleaned. One budget, two measures —
 *  the same anti-pattern fixed in H1–H3/H12. Now the trigger and the banner share ONE
 *  measure, so they can never drift apart. */
export const MEMORY_DREAM_TRIGGER_PERCENT = MEMORY_HEALTH_WARN_PERCENT;

/** Secondary, count-based pressure signal for the dream cycle: many tiny entries are
 *  cheap in bytes but expensive to search. Not the primary gate (see above) — the byte
 *  budget is. Kept so a buffer of hundreds of small fragments still gets consolidated. */
export const MEMORY_DREAM_MIN_ENTRIES = 50;

/** Usage percent at which the health banner escalates to the 🔴 critical marker. */
export const MEMORY_HEALTH_CRITICAL_PERCENT = 90;

/** Hard cap on the `## _observations` buffer size (chars) — a budget of its OWN,
 *  deliberately independent of MEMORY_MD_CURATED_MAX_CHARS.
 *
 *  Why independent: the observation buffer is the agent's raw, search-on-demand
 *  scratch log, not prompt payload, so it is allowed to be larger than the
 *  injected budget — summing the two would make the injected cap unsatisfiable.
 *
 *  ADVISORY line (docs §24, R2+R4): exceeding it is **reported, never acted on**.
 *  The platform does NOT move, archive or delete observations on its own — the
 *  buffer is the agent's own scratch log, and choosing what to drop is the agent's
 *  decision (tools: `memory_organize`, `memory_update mode:"delete"`).
 *
 *  History: this used to be a hard cap whose enforcement silently evicted the OLDEST
 *  observations into an archive file on BOTH the write path and the load path. That
 *  made "how much knowledge stays live" depend on the storage format (H25: the same
 *  34 entries measured 25 716 chars as markdown but 35 182 as pretty JSON, so the
 *  format change alone evicted healthy data). Silent, format-dependent eviction is
 *  exactly the class of behaviour this redesign removes. */
export const MEMORY_OBSERVATIONS_MAX_CHARS = 30_000;

/** Hard ceiling on the observation log — the ONLY point at which a write is refused.
 *
 *  Deliberately pathological (≈7× the advisory line): it exists so a runaway loop
 *  cannot grow the file without bound, not to police an agent's habits. Hitting it
 *  blocks NEW appends (with an actionable error) and touches nothing that is already
 *  stored — a safe failure mode, unlike silently discarding the agent's history. */
export const MEMORY_OBSERVATIONS_HARD_MAX_CHARS = 200_000;

/** Hard cap on the **session-fragment** store (`session-fragments.json`) — the
 *  platform-managed payload of session compaction (paged-out raw history, kept so
 *  `session_retrieve` can recover it verbatim: "compaction == pagination, not
 *  deletion").
 *
 *  Why it is its OWN file and its OWN budget (H16): a fragment is a **platform**
 *  artifact (pagination), not **agent** knowledge. Historically fragments were mixed
 *  into `## _observations`, which meant (a) they consumed the agent's observation
 *  budget even though the agent did not author them and cannot consolidate them, and
 *  (b) the semantic dream cycle was handed raw transcripts to "dedupe/promote". The
 *  two are now structurally separate. Larger than the observation buffer because this
 *  is a lossless raw-history safety net, not a prompt payload. Over-cap trims the
 *  OLDEST fragments losslessly into `session-fragments-archive.json` (still searchable). */
export const MEMORY_FRAGMENTS_MAX_CHARS = 60_000;

/** Max characters for a curated knowledge.md SECTION KEY.
 *  Keys are headings of a durable knowledge base, not free text — see
 *  `normalizeSectionKey` in packages/core/src/memory/store.ts. */
export const KNOWLEDGE_SECTION_KEY_MAX_CHARS = 64;

/** Legacy stub width — the max chars a curated section body was reduced to when the old
 *  load-time convergence shrank it (the heading was always preserved, so the topic stayed
 *  discoverable via the knowledge index line and `memory_search`).
 *
 *  Retained for reference/back-compat only: since H19 nothing produces these stubs any more
 *  (curated over-budget is REPORTED, and the store only refuses at the hard ceiling). The
 *  H13/H20 residue repair still heals stubs written by older builds. */
export const KNOWLEDGE_STUB_MAX_CHARS = 400;

/** Hard cap on a single observation/top-level section body (chars).
 *  Kills runaway knowledge.md ballooning from nested-serialize feedback
 *  loops (observed: one split-block grew to 50MB). */
export const MEMORY_ENTRY_MAX_CHARS = 4_000;

/** knowledge.md file size (bytes) beyond which the store self-heals at boot by
 *  re-serializing observations. ~1MB is far above any legitimate file given the
 *  per-entry and total caps; catches bloated/corrupt files from the old
 *  nested-serialize feedback bug. */
export const KNOWLEDGE_MD_SELF_HEAL_BYTES = 2 * 1024 * 1024;

/** @deprecated Lesson/best-practice taxonomy removed. Use unified knowledge. */
export const SYSTEM_LESSON_ENTRIES_MAX = 10;
/** @deprecated Lesson/best-practice taxonomy removed. Use unified knowledge. */
export const SYSTEM_BEST_PRACTICE_ENTRIES_MAX = 10;

/** Max characters for shared deliverables context in system prompt.
 *  Deliverables are team-wide knowledge; 3000 chars provides useful context
 *  without overwhelming the prompt. */
export const SYSTEM_DELIVERABLES_CHARS = 3000;

/** Max characters for the daily activity log summary in system prompt.
 *  Provides recent context; 1500 chars covers key events from the day. */
export const SYSTEM_DAILY_LOG_CHARS = 1500;

/** Number of recent days of daily logs to include. */
export const SYSTEM_DAILY_LOG_DAYS = 1;

/** Max characters for the shared user profile (USER.md) in system prompt.
 *  Owner preferences and communication style; kept compact. */
export const SYSTEM_USER_PROFILE_CHARS = 1500;

/** Max chat sessions shown in system prompt for continuity. */
export const SYSTEM_CHAT_SESSIONS_MAX = 5;

/** Max characters for the manager daily report activity log in heartbeat. */
export const HEARTBEAT_DAILY_LOG_CHARS = 3000;

/** Max characters for project description in system prompt. */
export const SYSTEM_PROJECT_DESC_CHARS = 200;

/** Max characters for project deliverable content preview. */
export const SYSTEM_DELIVERABLE_PREVIEW_CHARS = 200;

/** Max characters for mailbox merged context shown in system prompt. */
export const SYSTEM_MAILBOX_MERGED_CHARS = 500;

/** Max characters for mailbox item summary/reasoning preview. */
export const SYSTEM_MAILBOX_ITEM_PREVIEW_CHARS = 120;

// ─── Pagination Defaults ─────────────────────────────────────────────────────

/** Default page size for task_list tool. */
export const TASK_LIST_PAGE_SIZE = 20;

/** Max page size for task queries (prevents accidental full-table scans). */
export const TASK_LIST_PAGE_MAX = 100;

// ─── Auto-Archive Policy ─────────────────────────────────────────────────────

/** Days after which completed tasks are auto-archived.
 *  30 days gives reviewers/users plenty of time to revisit results
 *  before the task moves to the archive filter. */
export const ARCHIVE_COMPLETED_AFTER_DAYS = 30;

/** Days after which failed/rejected/cancelled tasks are auto-archived.
 *  Terminal-but-unsuccessful tasks are less likely to be revisited;
 *  7 days keeps the board clean without losing traceability. */
export const ARCHIVE_TERMINAL_AFTER_DAYS = 7;

/** Days after which completed/failed/rejected/cancelled requirements are auto-archived.
 *  Aligned with task archival for consistency. */
export const ARCHIVE_REQUIREMENT_AFTER_DAYS = 30;

/** Interval between automatic archive scans (ms).
 *  6 hours balances responsiveness with minimal overhead. */
export const ARCHIVE_SCAN_INTERVAL_MS = 6 * 60 * 60 * 1000;

// ─── Group Chat Channel Context ──────────────────────────────────────────

/** Number of recent channel messages loaded from DB and injected into the
 *  system prompt (Tier 3 Channel History). Keep load + inject + prompt copy
 *  aligned — do not load a larger window than we inject. */
export const CHANNEL_CONTEXT_MESSAGES = 15;

/** Max characters per channel history message in the system prompt digest. */
export const CHANNEL_CONTEXT_MSG_CHARS = 1_500;

/** Max characters for CONTEXT.md / org context injection (progressive digest). */
export const SYSTEM_CONTEXT_MD_CHARS = 2_000;

/** Max characters for each team project description in identity. */
export const SYSTEM_TEAM_PROJECT_DESC_CHARS = 200;

// ─── Mailbox Item TTL ────────────────────────────────────────────────────────

/** Maximum age (ms) for queued mailbox items before they are dropped on restart.
 *  Items older than 3 days are stale — the context they carried is no longer
 *  timely, and processing them would confuse agents with outdated information. */
export const MAILBOX_QUEUED_TTL_MS = 3 * 24 * 60 * 60 * 1000;

/** Coalescing window (ms) after dequeuing a non-user item.
 *  The attention loop pauses this long before starting triage, giving
 *  burst messages (e.g. rapid-fire group chat) time to arrive and merge
 *  via enqueue-time dedup.  Set to 0 to disable. */
export const MAILBOX_COALESCE_WINDOW_MS = 200;

// ─── Mailbox Processing ─────────────────────────────────────────────────────

/** Maximum **inactivity** (ms) tolerated while processing a single mailbox item.
 *
 *  Measured as time since the last sign of progress — any LLM output or tool
 *  start/end, reported by the turn via `AttentionController.noteProgress()`
 *  (wired from the agent's single activity-log hub). A turn that keeps producing
 *  activity is NEVER interrupted, however long it runs; only a turn that goes
 *  completely silent for this long is treated as hung — typically system sleep,
 *  a network hang, or an unresponsive LLM provider — and the item is requeued.
 *
 *  History: this used to be a *total-duration* cap, which wrongly killed
 *  legitimately long multi-tool turns (many short calls, none of them hung).
 *  45 min of *silence* still comfortably covers long multimodal tools (e.g. a
 *  video-generation poll ~30m) whose progress is reported on completion. */
export const MAILBOX_PROCESSING_TIMEOUT_MS = 45 * 60 * 1000;

/** Poll granularity (ms) for the mailbox inactivity backstop — bounds how late
 *  the check may fire relative to the window. Shortened automatically for very
 *  small (test) windows so the timeout still lands on time. */
export const MAILBOX_INACTIVITY_POLL_MS = 30_000;

/** Grace period (ms) after a backstop timeout during which the attention loop
 *  waits for the orphaned in-flight turn to actually settle before deciding
 *  whether the item may be safely requeued.
 *
 *  Single-flight rule: an item may only be re-processed once its previous
 *  attempt has provably stopped — otherwise the re-run would duplicate the
 *  side effects of tools the orphan may still be executing. If the orphan does
 *  not settle within this grace, the item is completed as `incomplete`
 *  (visible, resumable by the user) instead of being requeued.
 *
 *  Kept short: the backstop already means something is deeply wrong, and the
 *  cancel signal is a cooperative abort that normally lands in milliseconds. */
export const BACKSTOP_CANCEL_GRACE_MS = 10 * 1000;

/** After the Chat SSE client disconnects (e.g. page refresh), keep the agent
 *  running this long before force-stopping. Matches mailbox long-tool budget
 *  so video generation is not killed by a refresh. */
export const SSE_DISCONNECT_FORCE_STOP_MS = 45 * 60 * 1000;

/** Watchdog interval (ms) for detecting system sleep/wake cycles.
 *  A timer fires every WATCHDOG_INTERVAL_MS; if the actual elapsed time
 *  between fires exceeds WATCHDOG_DRIFT_THRESHOLD_MS, the system likely slept.
 *  On detection, any in-flight processing is aborted and requeued. */
export const WATCHDOG_INTERVAL_MS = 30_000;

/** Drift threshold (ms) that signals a sleep/wake event.
 *  If a 30s timer fires 60+ seconds late, the system was asleep. */
export const WATCHDOG_DRIFT_THRESHOLD_MS = 60_000;

// ─── Mailbox Triage ─────────────────────────────────────────────────────────
// These control the LLM-driven triage phase in the attention controller.
// Triage runs when multiple queued items compete for attention and priority
// alone cannot decide the order.

/** Queue depth threshold that unconditionally triggers deliberation.
 *  When the mailbox has at least this many items, deliberation runs even
 *  if priority ordering is unambiguous.  The batch-handling capabilities
 *  of deliberation (inline completion, dropping stale items) pay for the
 *  LLM cost when the backlog is this large. */
export const TRIAGE_BACKLOG_THRESHOLD = 2;

/** Max candidate items included in the triage LLM prompt.
 *  Items beyond this count are omitted from the prompt (but still in the
 *  queue).  50 items × ~5 lines each ≈ 250 lines — substantial context
 *  without overwhelming the model's attention. */
export const TRIAGE_PROMPT_MAX_ITEMS = 50;

/** Max tokens for the triage LLM response.
 *  Must be generous enough for models that emit <think> blocks before the
 *  JSON payload.  8192 tokens covers verbose chain-of-thought plus
 *  tool-call reasoning when triage tools are enabled. */
export const TRIAGE_MAX_TOKENS = 8192;

/** Temperature for the triage LLM call.
 *  Low temperature produces deterministic, focused decisions. */
export const TRIAGE_TEMPERATURE = 0.1;

/** Max recent messages from the agent's main session included in triage context.
 *  More messages give the triage LLM better situational awareness.
 *  20 messages × ~2000 chars ≈ ~40K chars — generous but justified since
 *  good triage decisions save far more downstream cost. */
export const TRIAGE_CONTEXT_MESSAGES_MAX = 20;

/** Max characters per message in the triage context.
 *  2000 chars lets the LLM see real content instead of useless fragments. */
export const TRIAGE_CONTEXT_MSG_CHARS = 2000;

/** Max characters for payload.content per candidate item in the triage prompt.
 *  The summary alone is often insufficient; the full content provides
 *  actionable detail for prioritization decisions. */
export const TRIAGE_ITEM_CONTENT_CHARS = 3000;

/** Age threshold (ms) for auto-dropping informational items before triage.
 *  Informational items (task_status_update, heartbeat, memory_consolidation,
 *  daily_report) older than this are stale — the information they carried is
 *  outdated and processing them would waste attention.
 *  4 hours is generous enough for agents that were paused but short enough
 *  to prevent unbounded queue growth. */
export const TRIAGE_STALE_INFO_TTL_MS = 4 * 60 * 60 * 1000;

/**
 * Informational mailbox types eligible for age-based auto-drop before triage.
 *
 * **Derived from the registry — never listed here by hand.** This set used to be
 * a hand-maintained literal sitting beside the registry's per-type
 * `triageStaleDrop` flag: the same fact written twice, in two files, with no
 * mechanism keeping them equal. (The literal had in fact already lost its
 * readers — the only runtime reader is `routeMailboxItem(item).triageStaleDrop`
 * — so it was a second writer that looked authoritative and answered nothing.)
 * Two writers of one fact eventually disagree; now a type's flag is flipped in
 * one place and this list follows.
 *
 * `callback_result` is included so orphaned/unprocessed background completions
 * (and historically fan-out ghosts) do not wedge the queue forever; the ones
 * that carry a user-visible reply are still protected by `isNeverPurgeable()`.
 *
 * `memory_consolidation` (dream) is deliberately **absent** (C8-A): a dream run
 * belongs to the background-sleep path, not to attention triage, so age expiry
 * must not discard it — losing that item loses the work with no trace. It is the
 * one type whose absence changes behaviour, which is why this card owns it.
 */
/**
 * Types that may be dropped by age (triage) **in `mode`**.
 *
 * Two columns of one table, not two facts:
 *   - `policy.triageStaleDrop` says a type IS droppable;
 *   - `producedBy` says which channels can create it at all.
 * A type the active channel cannot produce is never droppable there — before this
 * split, `heartbeat` declared itself droppable while `clock` (the default) can
 * never create one, so the bit read as a live policy to every future reader while
 * no such row could ever exist. A fossil policy is worse than no policy: it tells
 * the next person somebody is guarding it.
 *
 * The runtime's actual reader is `routeMailboxItem(item).triageStaleDrop`; this
 * function exists so the *declaration* cannot disagree with producibility.
 */
export function triageStaleDropTypes(mode: ChannelMode): readonly string[] {
  return Object.entries(MAILBOX_TYPE_REGISTRY)
    .filter(([t, d]) => d.policy.triageStaleDrop && producibleIn(mode, t as MailboxItemType))
    .map(([t]) => t);
}

/**
 * The clock-mode view of {@link triageStaleDropTypes}.
 *
 * @deprecated Prefer `triageStaleDropTypes(mode)` and pass the mode you actually
 * mean. This constant is the DEFAULT channel's set, kept so existing readers keep
 * their meaning in clock mode instead of silently widening.
 */
export const TRIAGE_STALE_DROP_TYPES: readonly string[] = triageStaleDropTypes('clock');

/** Max tool-use iterations allowed during triage deliberation.
 *  6 rounds is sufficient for memory recall + task/requirement lookups
 *  while remaining bounded. */
export const TRIAGE_MAX_TOOL_ITERATIONS = 6;

/** Read-only tools allowed during triage deliberation.
 *  These let the triage LLM understand current workload, task dependencies,
 *  team state, and episodic memory before deciding priority. */
export const TRIAGE_ALLOWED_TOOLS: readonly string[] = [
  'task_list', 'task_get', 'requirement_list', 'requirement_get',
  'list_projects', 'team_list',
  'recall_activity', 'memory_search',
];

// ─── Deliberation (Full-Session Triage) Limits ──────────────────────────────
// These control the full-session deliberation mode that replaces the mini triage
// loop when deep reasoning is needed.

/** Tools allowed during deliberation. Includes read-only context tools plus
 *  lightweight communication tools for inline handling of simple items.
 *  Excludes task creation, code execution, and other heavy side-effect tools. */
export const DELIBERATION_ALLOWED_TOOLS: readonly string[] = [
  // Context gathering (read-only)
  'task_list', 'task_get', 'requirement_list', 'requirement_get',
  'list_projects', 'team_list', 'team_status',
  'recall_activity', 'memory_search',
  // Mailbox management
  'check_mailbox', 'defer_mailbox_item', 'drop_mailbox_item', 'prioritize_mailbox_item',
  // Notebook (cognitive workspace)
  'notebook_upsert', 'notebook_clear', 'notebook_read',
  // Memory (observations + curated knowledge)
  'memory_save', 'memory_update', 'memory_update_longterm',
  // Inline action (lightweight communication)
  'notify_user', 'task_comment', 'requirement_comment',
  'agent_send_group_message',
  'agent_create_group_chat', 'agent_list_group_chats',
];

// ─── Heartbeat ──────────────────────────────────────────────────────────────

/**
 * Default heartbeat interval — a long "safety-net" patrol rather than a frequent
 * poll. Agents are expected to register precise follow-ups with `schedule_wakeup`
 * (event-driven), so the periodic tick only exists to catch missed events and
 * keep long-lived agents alive. Kept coarse (6h) to save tokens.
 */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Configurable bounds for the heartbeat interval (user- or agent-adjusted).
 * The floor prevents token-burning tight polls; the ceiling keeps long-lived
 * agents from drifting so far that the safety-net never fires.
 */
export const MIN_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;   // 5 minutes
export const MAX_HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours

/** Clamp an arbitrary interval to the allowed heartbeat range. */
export function clampHeartbeatIntervalMs(ms: number): number {
  if (!Number.isFinite(ms)) return DEFAULT_HEARTBEAT_INTERVAL_MS;
  return Math.max(MIN_HEARTBEAT_INTERVAL_MS, Math.min(MAX_HEARTBEAT_INTERVAL_MS, Math.round(ms)));
}

// ─── Notebook Limits (formerly Working Memory) ──────────────────────────────
// The notebook is a RESIDENT prompt region, so it needs all four of the
// mechanisms that keep a resident region honest (see docs/architecture/memory-system.md §2):
//   1. a hard entry cap           → NOTEBOOK_MAX_ENTRIES
//   2. per-tier time-to-live      → NOTEBOOK_TTL_MS_*
//   3. per-entry + total caps     → NOTEBOOK_MAX_CHARS_PER_ENTRY / NOTEBOOK_PROMPT_MAX_CHARS
//   4. an agent-visible rewrite path → notebook_upsert / notebook_clear
// Historically only (3) existed for per-entry, and the entry cap was applied on
// ONE write path — the other three writers (triage / deliberation / CPP) bypassed
// it and load-time never trimmed, so real notebooks reached 26 entries.

/** Hard cap on TOTAL notebook entries (all tiers: agent + system + cpp).
 *  Also the display cap in Team Chat → Agent overview. */
export const NOTEBOOK_MAX_ENTRIES = 16;

/** Max notebook entries kept per agent. */
export const NOTEBOOK_MAX_AGENT_ENTRIES = 4;

/** Maximum characters per notebook entry. */
export const NOTEBOOK_MAX_CHARS_PER_ENTRY = 6000;

/** Hard cap on the WHOLE injected `## Notebook` block (all entries together).
 *  The per-entry cap alone does not bound the block: N entries × 6 000 chars can
 *  still dominate the volatile tail (measured: the block reached 41 % of the tail).
 *  SSOT here rather than private to Agent — it is quoted in the prompt sent to the
 *  model and in the docs, so it must have exactly one definition. */
export const NOTEBOOK_PROMPT_MAX_CHARS = 6000;

/** Time-to-live per notebook tier. Resident content that nothing refreshed for
 *  this long is stale by construction — the tiers expire at different rates
 *  because they are refreshed by different producers:
 *    agent  — the agent's own notes; refreshed on purpose, so the longest TTL.
 *    system — machine-written situational state (triage/deliberation/retrieval);
 *             meaningless once the situation has moved on. */
export const NOTEBOOK_TTL_MS_AGENT = 96 * 60 * 60 * 1000;  // 96h
export const NOTEBOOK_TTL_MS_SYSTEM = 24 * 60 * 60 * 1000; // 24h

/** Max characters for a notebook entry KEY. Keys are labels, not sentences —
 *  unbounded keys turned headings into paragraphs and let one topic spawn
 *  many near-duplicate entries (the 23-agent-entry bloat). */
export const NOTEBOOK_KEY_MAX_CHARS = 64;

/** Max characters for the machine-written `relevant-context` entry. It
 *  duplicates material already injected as `## Your Knowledge`, so it is held
 *  well below the per-entry cap to stop it eating the whole prompt budget. */
export const NOTEBOOK_RELEVANT_CONTEXT_MAX_CHARS = 1500;

/** Force a notebook flush after this long even under continuous writes.
 *  A pure debounce starves: each write resets the timer, so a chatty turn can
 *  defer the disk write indefinitely (and lose it if the process exits). */
export const NOTEBOOK_PERSIST_MAX_WAIT_MS = 10_000;

/** @deprecated Use NOTEBOOK_MAX_AGENT_ENTRIES */
export const WORKING_MEMORY_MAX_ENTRIES = NOTEBOOK_MAX_AGENT_ENTRIES;

/** @deprecated Use NOTEBOOK_MAX_CHARS_PER_ENTRY */
export const WORKING_MEMORY_MAX_CHARS = NOTEBOOK_MAX_CHARS_PER_ENTRY;

// ─── Subagent Limits ────────────────────────────────────────────────────────
// These control subagent execution behavior and progress preview truncation.

/** Max characters for the task preview in subagent progress events.
 *  Shown in the frontend execution log as context. */
export const SUBAGENT_TASK_PREVIEW_CHARS = 500;

/** Max characters for the thinking preview in subagent progress events.
 *  Shown while the subagent is processing (streaming teaser). */
export const SUBAGENT_THINKING_PREVIEW_CHARS = 1000;

/** Max characters for the result preview in subagent progress events.
 *  Shown in tool_end events and completion metadata. */
export const SUBAGENT_RESULT_PREVIEW_CHARS = 500;

/** Max characters for tool result content in persisted subagent log entries.
 *  Full results are kept in messages for context; this caps the log file copy. */
export const SUBAGENT_LOG_ENTRY_CHARS = 10_000;

/** Max characters for error message previews in retry logs. */
export const SUBAGENT_ERROR_PREVIEW_CHARS = 500;

/** Max parallel subagents in a single spawn_subagents call. */
export const SUBAGENT_MAX_PARALLEL = 10;

/**
 * D3 — the **finite** per-child iteration budget when neither the caller
 * (`iteration_budget`) nor a WorkUnit ledger supplies one.
 *
 * Why finite: the 6b patch made the per-child default unbounded (`Infinity`). An
 * unbounded child budget meant a wide fan-out had no per-child rope at all, so the
 * only stop was the shared pool — de facto "the circuit breaker is the schedule".
 * A finite default is what makes sibling independence real: each child owns exactly
 * this many iterations and can never spend a sibling's.
 *
 * Why 30 and not 10: the old value was *derived* from the aggregate breaker
 * (`100 / 10 parallel`) — the very "breaker is the schedule" thinking that C7-B
 * removed from the code. Measured on a live instance (2026-11-28, `work_units`
 * delegation rows, n=123): with `budget=10` **11 of 13 children hit the wall**
 * (10 of them ending `paused_budget`), while children that finished on their own
 * (n=49, budget>=20) used a median of 35 iterations. A default of 10 therefore made
 * the median-sized task die at the ceiling — the budget was scheduling, and it was
 * scheduling too small. **Raised to 2000 (2026-12-29)**: an iteration count is the
 * wrong yardstick for "is the child stuck" — the inactivity backstop (45 min of
 * silence) and the parent's Stop already judge that. A child that keeps making
 * progress may legitimately run for hours; the budget is only a spend ceiling and
 * must not act as the schedule.
 *
 * Budgeting is a *spend ceiling*, never the expected work: a child that finishes
 * early costs what it used. What a stop now costs is bounded separately — see
 * `SUBAGENT_FINAL_REPORT_MAX_TOKENS` (one no-tool wrap-up turn), so a truncated
 * child always hands back a report instead of a bare stop notice.
 */
export const SUBAGENT_DEFAULT_ITERATION_BUDGET = 2000;

/**
 * C7-B — **circuit breaker, not a schedule** — and, since D3, derived FROM the
 * per-child default rather than feeding it.
 *
 * History (kept as a lesson, not narrative): the prompt text already called this a
 * circuit breaker, but the code pre-allocated it as a shared iteration POOL for every
 * fan-out (`{ remaining: 100 }`), so a wide fan-out silently used it as its schedule
 * and siblings starved each other. C7-B removed that pre-allocation: scheduling is
 * now `work_units.budget` (one ledger, one writer). This constant survives only as an
 * **abnormal fallback ceiling** — the worst case a full-width fan-out may reach when
 * per-child budgets are misconfigured.
 *
 * Direction of the dependency matters: the budget is the product decision, the breaker
 * is the cost ceiling that follows from it, so a correctly configured full-width
 * fan-out cannot exceed the breaker.
 */
export const SUBAGENT_MAX_AGGREGATE_ITERATIONS =
  SUBAGENT_DEFAULT_ITERATION_BUDGET * SUBAGENT_MAX_PARALLEL;

/**
 * D3 — output cap for the wrap-up turn a child gets AFTER its iteration budget is
 * exhausted. The turn carries no tools (the model cannot keep working), so this only
 * bounds the report: what was finished, what is left, what the parent must verify.
 */
export const SUBAGENT_FINAL_REPORT_MAX_TOKENS = 700;

/**
 * D3 — fraction of a child's iteration budget at which it is told to stop expanding
 * scope and start closing out. Injected once, as a tail message, so a child reaches
 * the wall with a written conclusion instead of a half-applied edit.
 */
export const SUBAGENT_BUDGET_NOTICE_AT = 0.8;

/**
 * D3 — a wrap-up turn shorter than this is treated as "no report" and the platform's
 * deterministic digest is used instead. Guards against a model that answers the
 * wrap-up prompt with "OK" (which would be a report that says nothing).
 */
export const SUBAGENT_FINAL_REPORT_MIN_CHARS = 40;

/** Max LLM call retries for transient errors within a subagent. */
export const SUBAGENT_MAX_LLM_RETRIES = 2;

/** Base delay (ms) for exponential backoff on retryable LLM errors. */
export const SUBAGENT_RETRY_BASE_MS = 2000;

// ─── Shell Execution Limits ─────────────────────────────────────────────────

/** Default timeout for shell commands (ms).
 *  60s covers typical builds, tests, git operations. */
export const SHELL_TIMEOUT_DEFAULT_MS = 60_000;

/** Maximum allowed timeout for shell commands (ms).
 *  30 minutes caps even explicitly requested long-running operations (builds, full
 *  regression suites, batch jobs). Anything longer belongs in `background_exec`,
 *  which does not block the turn.
 *  ⚠ Raising this must raise `progressGraceMs` in org-manager's agent-conservator
 *  in the same change — that window is calibrated as 2× this cap, or a legitimately
 *  long command gets the agent marked as a stuck busy flag. */
export const SHELL_TIMEOUT_MAX_MS = 30 * 60_000;

/** Maximum concurrent persistent shell sessions per agent.
 *  The default session is per execution context (one per concurrent
 *  conversation/worker), so this must cover the concurrency fan-out plus named
 *  sessions; idle reaping (SHELL_SESSION_IDLE_TIMEOUT_MS) bounds the live count.
 *  At the cap, callers fall back to one-shot spawn. */
export const SHELL_MAX_SESSIONS_PER_AGENT = 16;

/** Idle timeout (ms) before a persistent shell session is reaped.
 *  10 minutes of no activity → session is killed and removed. */
export const SHELL_SESSION_IDLE_TIMEOUT_MS = 10 * 60_000;

/** Output buffer cap (bytes) per persistent shell session. Oldest output is
 *  discarded when exceeded to prevent unbounded memory growth. */
export const SHELL_SESSION_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

// ─── Upload Limits ───────────────────────────────────────────────────────────

/**
 * Max bytes for an uploaded image (avatar / inline).
 *
 * Was 2 MB inline in the upload route. That number had **no victim**: the bytes
 * land in the local avatars directory, so the only real cost is disk, and 2 MB
 * rejects ordinary phone screenshots (retina PNGs are routinely 3–6 MB) — a
 * limit that only ever hit legitimate work.
 *
 * 10 MB covers a full-resolution screenshot while still bounding a runaway
 * upload. Deliberately NOT user-configurable: no user benefits from choosing a
 * different number, and exposing it would add a knob nobody turns (the same
 * judgement that keeps the tool-response limits out of Settings).
 */
export const UPLOAD_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Max number of files in one upload request.
 *
 * Kept at 10: each entry is buffered in memory during the parse, so the victim
 * is the process, and 10 mixed with the per-file size cap already bounds a
 * request. Exposed in Settings as read-only context rather than a knob.
 */
export const UPLOAD_FILES_PER_REQUEST_MAX = 10;

// ─── Human-Approval Wait ─────────────────────────────────────────────────────
//
// There is NO timeout for a turn that is blocked waiting for a human answer.
//
// Waiting for a person is a working state, not a hang: the boss can reply hours
// or days later. The inactivity backstop reads the per-worker `awaitingHuman`
// record (AttentionController.isAwaitingHuman) at check time and skips such a
// worker entirely; the only exits are the human's answer, an explicit Stop, or
// a process restart. Do not re-introduce a second deadline constant here — it
// would be a second judge of the same fact (and the old 24h constant was dead
// code because its window was sampled before the wait began).

// ─── Heartbeat Startup ──────────────────────────────────────────────────────

/** Minimum initial delay (ms) before an agent's first heartbeat fires.
 *  Prevents the first agent from firing immediately at startup, giving the
 *  system time to settle and avoiding a burst of LLM requests at boot. */
export const HEARTBEAT_MIN_INITIAL_DELAY_MS = 5_000;

/** Random jitter (ms) added to deterministic heartbeat stagger on startup.
 *  When multiple agents start together, each gets a stagger offset plus
 *  this random jitter to avoid deterministic collisions across restarts. */
export const HEARTBEAT_STARTUP_JITTER_MS = 10_000;

// ─── LLM Router Circuit Breaker ─────────────────────────────────────────────

/** Circuit-breaker cooldown (ms) specifically for rate-limit (HTTP 429) errors.
 *  Much shorter than the generic 5-minute cooldown because rate limits
 *  typically clear within seconds. */
export const LLM_CIRCUIT_RESET_RATE_LIMIT_MS = 30 * 1000;

// ─── Session / Context Packing ───────────────────────────────────────────────
// Budget-first policy: pack against the model window AND any provider afford
// hint (e.g. OpenRouter key credit ceiling). Proactively compact before the
// window is full so long sessions stay under OR afford (~30–40k), not 80k+.

/** Fallback message-count compaction ceiling before provider usage exists.
 *  Once a reading with a context window is available, MemoryStore derives the
 *  live ceiling from `resolveCompactionPolicy`'s token threshold and observed
 *  tokens/message (`deriveMessageCountCap`) instead of this fixed count. */
export const SESSION_STORAGE_COMPACT_TRIGGER = 2_000;

/**
 * @deprecated Superseded by `resolveCompactionPolicy` in
 * `packages/core/src/compaction-policy.ts`: the DSH-ported trigger is
 * `min(W × 0.8, W − O − 65536)` with a token-selected retained tail, not a
 * flat share of the window. Kept as an export for downstream readers that
 * still import it.
 */
export const SESSION_STORAGE_COMPACT_TOKEN_RATIO = 0.8;

/** How many recent messages to keep after a storage-time safety compact. */
export const SESSION_STORAGE_COMPACT_KEEP = 1_000;

/** Shrink individual on-disk tool results above this size (chars). Does not
 *  drop turns — only trims pathological blobs. */
export const SESSION_STORAGE_TOOL_SHRINK_CHARS = 100_000;

// ─── Request-history window (prefix-cache safe) ──────────────────────────────
// The LLM request replays the last N messages of a session. A raw "last N"
// slice slides by 1–2 messages every turn, so message[0] changes on EVERY call
// and the implicit prefix cache misses on the whole replayed history (~90k
// tokens re-billed per call in long agent loops).
//
// Instead we keep at least MIN messages and move the window START only in
// BLOCK-sized jumps, so the window head (and therefore the entire replayed
// prefix) stays byte-identical for ~BLOCK/2 turns. Storage-level compaction
// (SESSION_STORAGE_COMPACT_TRIGGER/KEEP) remains the deliberate, rare anchor
// shift; per-call token packing still bounds the prompt via the budget path.

/** Minimum number of recent messages replayed in an LLM request. */
export const SESSION_REQUEST_HISTORY_MIN = 400;

/** Granularity (messages) at which the request-window start may advance.
 *  Larger = fewer prefix invalidations, more tokens replayed. */
export const SESSION_REQUEST_HISTORY_BLOCK = 100;

/** Per-request: only shrink a single message above this many chars before
 *  budget checks (pathological payloads). Normal history is left intact. */
export const CONTEXT_ABSURD_MESSAGE_CHARS = 200_000;

/**
 * Tool results kept verbatim, counted back from the newest, when the request no
 * longer fits the window. Older ones are elided to a stub (toolCallId preserved,
 * size stated, how-to-recover stated).
 *
 * WHY 8: it comfortably covers a working set of a few files plus the last few
 * command outputs. Beyond that the agent is not reading them — the measured
 * failure mode was 223 shell calls re-reading the same files, where the older
 * dumps were pure ballast.
 */
export const CONTEXT_TOOL_RESULT_KEEP_RECENT = 8;

/**
 * A tool result shorter than this is not worth replacing with a stub: the stub
 * itself costs tokens, and small results are usually the interesting ones
 * (status lines, exit codes, short diffs).
 *
 * REVERTED 500 → 2 000 (2026-12-16): "pressure-gated, so a lower threshold costs
 * nothing" ignored what a re-read costs. A 1.3k-char read is ~350 tokens;
 * cutting its middle saves ~200 tokens and buys a FULL re-read the moment the
 * agent still needs those lines. Measured: with 500, a session at ~41% fill
 * (pressure gate CLOSED — so it was the *other* writer, the durable-transcript
 * pass, that did it) spent 43 calls / 4 min re-reading the same file, because
 * the lines it needed sat in the omitted middle.
 * 2 000 keeps medium reads verbatim; only real blobs earn a stub (dsh's own
 * pruner uses 8 192).
 */
export const CONTEXT_TOOL_RESULT_ELIDE_MIN_CHARS = 2000;

/**
 * Head/tail kept when a stale tool result is elided (dsh pruner shape: keep a
 * working prefix + a trailer, drop the middle).
 *
 * Keeping a head costs the agent one fewer re-read (the elided stub alone makes
 * it re-run the tool, which costs more than the kept bytes). Both are capped as
 * a fraction of the text so a 600-char result is still elided meaningfully; the
 * caps below only bound the very large ones.
 */
export const CONTEXT_TOOL_RESULT_ELIDE_HEAD_CHARS = 4_096;
export const CONTEXT_TOOL_RESULT_ELIDE_TAIL_CHARS = 1_024;
/** Fractions of the original text used for the kept head/tail (bounded by the caps above). */
export const CONTEXT_TOOL_RESULT_ELIDE_HEAD_RATIO = 0.35;
export const CONTEXT_TOOL_RESULT_ELIDE_TAIL_RATIO = 0.1;

/** When message history exceeds this fraction of the packing budget, run
 *  compact/summarize even if still under the hard window.
 *
 *  0.75 keeps the cached prefix stable for longer: compaction is the #1 cause
 *  of prompt-cache misses (it rewrites the middle of the request). Delaying it
 *  until the context is genuinely ~75% full reduces compaction frequency, so
 *  most turns append (prefix-cache HIT) instead of rewriting the prefix.
 *  NOTE: keep this below CONTEXT_WARN_RATIO so the agent-facing "compact now"
 *  nudge always fires at/before the system auto-compacts. */
export const CONTEXT_PROACTIVE_COMPACT_RATIO = 0.75;

/* ── ContextOS: agent-visible context water-level thresholds ────────── */
/** Above this usage ratio the [CONTEXT] hint adds a WARN line ("compress now").
 *  Sits just above CONTEXT_PROACTIVE_COMPACT_RATIO so the agent is nudged to do
 *  a surgical, anchor-preserving session_compact at the same point the system
 *  would otherwise auto-compact bluntly. */
export const CONTEXT_WARN_RATIO = 0.80;
/** At/above this usage ratio the [CONTEXT] hint adds a CRIT line (system will hard-trim). */
export const CONTEXT_CRIT_RATIO = 0.95;
/**
 * Hard context gate (Owner decision, 2026-10-26): at/above this ratio the
 * platform stops trusting advisory text and restricts the turn to the levers
 * that actually shrink or end it — `session` (compact | pin) and `end_turn`.
 * Every other tool call is refused at the tool boundary with an actionable
 * message.
 *
 * Why a gate instead of more prompt text: the advisory ladder already ordered
 * "ACT NOW: call session compact" from 85% and "the next request may not fit"
 * from 95%, and two agents still blew past a 1M window on 2026-10-26 (10:12 and
 * 10:14, both on a2a-driven turns). A warning that carries no consequence is
 * decoration — it only teaches agents to ignore banners.
 *
 * Why 90 and not 95: compaction costs a model call of its own (the compactor
 * produces a summary), so the lever needs headroom to run. 95% leaves the fix
 * no room to fit.
 */
export const CONTEXT_GATE_RATIO = 0.9;
/** Max chars for a single pinned slot value (session_pin). */
export const CONTEXT_SLOT_MAX_CHARS = 1200;
/** Max chars of a compaction summary anchor injected into the prompt.
 *  A model-written handoff needs more than the old 400-char heuristic line. */
export const CONTEXT_SUMMARY_MAX_CHARS = 16_000;

/**
 * ContextOS v2 — volatile tail re-delivery policy.
 *
 * The volatile snapshot (knowledge / skills / team status / concurrency / task
 * board / deferred tools …) is emitted in FULL on the first LLM call of every
 * user turn, whenever a section's content actually changes, and at least once
 * every REARM calls so no section can stay hidden for long. On every other
 * tool-loop iteration only the context water-level hint plus a one-line digest
 * naming the omitted sections is sent.
 *
 * Why: inside one user turn a tool loop can issue 60+ LLM calls. The legacy tail
 * re-sent the whole blob verbatim each time, so a persistent fact (e.g. another
 * clone working on the same topic) was re-delivered 66× and the model — reading
 * it as the newest user input immediately before generating — re-announced it
 * every iteration instead of acting. Measured 2026-09-16: blob 7 775 chars,
 * consecutive-call similarity 0.9989, verbatim progress recaps ×4 in one turn.
 *
 * Completeness is preserved: any content change is always delivered, and a
 * forced full refresh every REARM calls bounds information staleness.
 */
export const CONTEXT_VOLATILE_REARM_CALLS = 8;

/**
 * ContextOS v2.1 — absolute history ceilings.
 *
 * The percentage watermarks (CONTEXT_PROACTIVE_COMPACT_RATIO /
 * CONTEXT_WARN_RATIO) are computed against the MODEL WINDOW, so on very large
 * windows they effectively never fire. Markus runs 1311k windows: the observed
 * session ended a single turn at 269k input tokens — roughly 12 % of the window
 * — with compactStage === 'none' the whole way, i.e. zero maintenance
 * compression ever ran. These absolute ceilings make it reachable regardless of
 * window size.
 */
export const CONTEXT_ABS_HISTORY_TOKENS = 120_000;

/**
 * What the absolute ceiling compresses down to: once history passes
 * CONTEXT_ABS_HISTORY_TOKENS it is folded to ~60 % of the ceiling, then grows
 * back. The hysteresis keeps folding deterministic per size band, which matters
 * because a fold rewrites history and therefore busts the prefix cache once.
 */
export const CONTEXT_ABS_HISTORY_TARGET_TOKENS = Math.floor(CONTEXT_ABS_HISTORY_TOKENS * 0.6);

/** Max chat messages loaded from DB into memory on session restore. */
export const SESSION_RESTORE_MAX_MESSAGES = 80;

/** Soft token budget for messages kept at restore time (chars/3.5 heuristic). */
export const SESSION_RESTORE_MAX_MESSAGE_TOKENS = 24_000;

/** Tool results longer than this (chars) are offloaded to disk with a short
 *  preview left in the conversation. */
export const TOOL_RESULT_OFFLOAD_CHARS = 8_000;

/**
 * Ceiling for a caller-requested `max_output_chars` preview.
 *
 * The parameter was added so a chatty command could ask for a *smaller* preview
 * than the default (`TOOL_RESULT_OFFLOAD_CHARS` also lowers the offload
 * threshold). Letting it raise the preview back above the threshold made the
 * offload pointless: in cs_874d4ffb064a4fc7 (2026-12-21) one
 * `max_output_chars: 30000` returned a 22,567-char log dump that then sat in
 * every one of the next 30 prompts (~677k char-reads). The request may lower
 * the cap, never raise the ceiling.
 */
export const TOOL_OUTPUT_PREVIEW_MAX_CHARS = TOOL_RESULT_OFFLOAD_CHARS;

/**
 * Under context pressure, shrink an explicitly requested preview to this cap.
 * Percentage is of the usable window as measured by the context engine.
 * Measured trigger: the same session had 37% of its 1M window used when the
 * 22.6k-char dump was pulled in. This is a feedback variable, not a hard stop:
 * the full output is still saved to disk and can be read with file_read.
 */
export const TOOL_OUTPUT_PREVIEW_CONTEXT_PCT = 25;
export const TOOL_OUTPUT_PREVIEW_CONTEXT_MAX_CHARS = 2_500;

/** Max colleagues listed in the identity section; remainder via team_list. */
export const SYSTEM_COLLEAGUES_MAX = 10;

/** Max other teams listed in the identity section. */
export const SYSTEM_OTHER_TEAMS_MAX = 5;

/** Max members shown per other-team line. */
export const SYSTEM_OTHER_TEAM_MEMBERS_MAX = 6;

/** Max humans listed in the identity section. */
export const SYSTEM_HUMANS_MAX = 8;

/** Reserve this many tokens for model output when clamping to an OR prompt
 *  afford hint (prompt limit from "Prompt tokens limit exceeded: X > Y"). */
export const PROMPT_AFFORD_OUTPUT_RESERVE = 4_096;

// ─── Agent Runtime: Context Economics (see docs/architecture/agent-runtime.md §3) ─────────

/**
 * Soft size metric for ROLE.md (observe/warn only). ROLE is never truncated —
 * oversized ROLE is an authoring issue (move long-tail refs into skills).
 */
export const ROLE_PROMPT_MAX_TOKENS = 6_000;
/** knowledge.md injection cap for execute/govern (and default). */
export const KNOWLEDGE_PROMPT_MAX_TOKENS = 1_500;
/**
 * knowledge.md progressive-disclosure cap for converse: short digest in prompt;
 * full text remains on disk via memory_search / file_read.
 */
export const KNOWLEDGE_PROMPT_MAX_TOKENS_CONVERSE = 1_200;
/** knowledge.md injection for reflex (0 = omit full dump). */
export const KNOWLEDGE_PROMPT_MAX_TOKENS_REFLEX = 0;

/**
 * The knowledge injection ceiling for ONE turn, in chars: `min(SYSTEM_KNOWLEDGE_CHARS, tokensCap × 4)`.
 *
 * ONE formula for both ends of the contract — the injector truncates to it
 * (`ContextEngine.buildSystemPrompt` → `prepareKnowledgeForPrompt`) and the memory
 * store uses the DEFAULT below to project an unmeasured payload. Keeping the formula
 * in one place is the point: the drift this replaced was a banner that divided the
 * on-disk curated region by `MEMORY_MD_CURATED_MAX_CHARS` (15 000) and reported
 * "111% injected" while the turn had actually injected 6 691 chars.
 */
export function knowledgeInjectionCapChars(tokensCap: number): number {
  return Math.min(SYSTEM_KNOWLEDGE_CHARS, tokensCap * 4);
}

/** Default (execute/govern scenario) injection cap — 6000 chars. Used only to
 *  PROJECT a payload for reports taken outside a turn packing (status endpoints,
 *  `memory_stats`); a real turn always reports its own measurement. */
export const DEFAULT_KNOWLEDGE_INJECTION_CAP_CHARS = knowledgeInjectionCapChars(KNOWLEDGE_PROMPT_MAX_TOKENS);
/**
 * NOTE (2026-09-16): `STATE_PROMPT_MAX_LINES_REFLEX` / `STATE_TTL_DAYS` were removed
 * together with the state.md store. Situational state is a **Working-layer** concern and
 * lives in NOTEBOOK.md (keyed entries with per-tier TTL), so a second short-lived store
 * with its own injection cap and its own TTL had no separate capability to offer.
 * See docs/architecture/memory-system.md §10.2 (option A).
 */

/** Cold-start acceptance: converse system+toolDefs. */
export const COLD_CONVERSE_FIXED_MAX = 28_000;
/** Cold-start acceptance: reflex system+toolDefs. */
export const COLD_REFLEX_FIXED_MAX = 8_000;

/**
 * Soft size metric for converse systemTokens (Afford.S3 observe/warn only).
 * MUST NOT drive truncation of ROLE, L0, Interaction Mode, or date/locale.
 * Real size control = progressive disclosure at assemble + provider afford.
 */
export const SYSTEM_PROMPT_BUDGET_CONVERSE = 16_000;

/** Team announcements body cap for converse (chars). Full file remains on disk. */
export const SYSTEM_ANNOUNCEMENTS_CHARS_CONVERSE = 400;
/** Team norms body cap for converse (chars). */
export const SYSTEM_NORMS_CHARS_CONVERSE = 400;
/** Team announcements body cap for execute/govern (chars). */
export const SYSTEM_ANNOUNCEMENTS_CHARS = 2_000;
/** Team norms body cap for execute/govern (chars). */
export const SYSTEM_NORMS_CHARS = 2_000;
/** Max available-workflow lines listed in converse system prompt. */
export const SYSTEM_WORKFLOWS_MAX_CONVERSE = 3;
/** Max chars per workflow description in converse. */
export const SYSTEM_WORKFLOW_DESC_CHARS_CONVERSE = 80;
/** Max chars for caller-supplied `dynamicContext` blob in converse. */
export const SYSTEM_DYNAMIC_CONTEXT_CHARS_CONVERSE = 800;
/** Safety tokens subtracted from OR reservation afford when clamping max_tokens. */
export const MAX_TOKENS_AFFORD_SAFETY = 64;
/** Margin when computing max_tokens from promptAfford − estimatedPrompt. */
export const MAX_TOKENS_REMAINING_MARGIN = 500;
/** Floor for clamped max_tokens retries. */
export const MAX_TOKENS_CLAMP_FLOOR = 512;

/** Consecutive idle heartbeats before skipping LLM (deep sleep). */
export const DEEP_SLEEP_IDLE_HEARTBEATS = 3;
/** Soft warning threshold for subtask_create count. */
export const SUBTASK_SOFT_CAP = 8;
/** Extra safety tokens on top of output reserve for afford fail-closed. */
export const PROMPT_AFFORD_SAFETY_MARGIN = 500;

/** Max concurrent in-flight LLM requests per provider before jitter kicks in.
 *  When exceeded, additional requests add a random delay to spread the load
 *  and avoid thundering-herd 429 cascades. */
export const LLM_MAX_CONCURRENT_PER_PROVIDER = 5;

/** Base delay (ms) for the random jitter applied when per-provider concurrency
 *  exceeds LLM_MAX_CONCURRENT_PER_PROVIDER.  Actual delay is in the range
 *  [JITTER_BASE, JITTER_BASE * 3]. */
export const LLM_CONCURRENCY_JITTER_BASE_MS = 500;
