/**
 * Agent Memory Types
 *
 * Organized by Tulving's cognitive classification:
 * - Semantic: observations + curated knowledge (knowledge.md SSOT; MEMORY.md legacy)
 * - Episodic: conversation sessions (sessions/*.json)
 * - Procedural: identity & skills (managed by RoleLoader, not here)
 */
import type { LLMMessage, LLMTool } from '@markus/shared';
import type { KnowledgeFactsBinding, KnowledgeMigrationReadings } from './knowledge-facts.js';

export interface MemoryEntry {
  id: string;
  timestamp: string;
  type: 'conversation' | 'fact' | 'task_result' | 'note' | 'insight' | 'conversation_fragment';
  content: string;
  metadata?: Record<string, unknown>;
}

/**
 * Memory budget health — reported per MEASURED OBJECT, never per convenient constant.
 *
 * THREE numbers, three different questions (DR5):
 *
 *   1. **Injected payload** — `injectedChars / injectionCapChars`
 *      (`injectionUsedPercent`). This is what one turn actually puts into
 *      `## Your Knowledge`, measured by the injector itself
 *      (`prepareKnowledgeForPrompt().inlinedChars`) and written back through
 *      `IMemoryStore.recordInjectedKnowledge`. **This is the number the in-prompt
 *      banner and the `memory_stats` hint report.**
 *   2. **Curated region on disk** — `curatedChars / curatedCap` (`curatedPercent`,
 *      cap = `MEMORY_MD_CURATED_MAX_CHARS`). Region SIZE, report-only: it says how
 *      much knowledge has accumulated, not how much a turn carries. Before DR5 this
 *      was the banner's number, which is how a 16 673-char region got announced as
 *      "111% injected" while the turn injected 6 691 chars.
 *   3. **Observation buffer** — `observationChars / observationCap`
 *      (`observationPercent`). NOT injected at all (searched on demand); it has its
 *      own budget (`MEMORY_OBSERVATIONS_MAX_CHARS`) and its own signal.
 *
 * An earlier version collapsed all of knowledge.md into one `totalChars`/`cap` pair
 * measured over the WHOLE FILE, so a large (and perfectly healthy) observation buffer
 * made `percent` read >100% while the injected footprint was tiny — a permanent false
 * alarm that trained agents to ignore the banner.
 */
/**
 * DR3 — ONE dream run, TYPED: *which* run (`at`) and *which window* it covered
 * (`windowKey`).
 *
 * Why two fields instead of the old bare `lastConsolidatedAt`: two different events
 * (the dream cycle and a manual `memory_organize`) wrote the same untyped instant, and
 * the dream guard then read it as the boolean "did the dream run today". A manual
 * organize at 09:00 therefore cancelled the day's dream. The typed record can only be
 * written by the dream.
 *
 * `windowKey` is the string the WRITER computed (`dreamWindowKey`), stored as a fact.
 * It is never re-derived from `at` at read time: re-deriving would need `entryCount` at
 * READ time, which is a second source for one window (and it is how the bloated-buffer
 * key and the calendar-day key could disagree).
 */
export interface DreamRecord {
  /** When the dream finished successfully (ISO). */
  at: string;
  /** The window this run covered — the exact string the writer computed (`2026-11-15`, `2026-11-15_58`). */
  windowKey: string;
}

/**
 * DR3 — ONE manual `memory_organize` run. Deliberately carries NO `windowKey`: a manual
 * organize must never satisfy the dream's window guard (see `shouldRunDreamCycle`).
 */
export interface OrganizedRecord {
  at: string;
}

export interface MemoryHealth {
  // ── 1. The injected payload (the measured object; see DR5) ──────────────
  /** Characters of knowledge bodies the injector actually placed in the prompt this turn. */
  injectedChars: number;
  /** The injection ceiling ITSELF (min(SYSTEM_KNOWLEDGE_CHARS, knowledgeTokCap × 4)), not 15 000. */
  injectionCapChars: number;
  /** `injectedChars / injectionCapChars` as a percent — THE memory-health number. */
  injectionUsedPercent: number;
  /** Sections that did not fit in the payload and were named in the index line instead. */
  omittedSectionCount: number;
  /**
   * true = a real turn packing recorded the numbers above.
   * false = no turn has packed knowledge yet, so they are a PROJECTION of the same
   * quantity at `DEFAULT_KNOWLEDGE_INJECTION_CAP_CHARS` (worst case: region ≥ cap).
   * The projection never mixes in the region-only cap.
   */
  injectionMeasured: boolean;
  /** Alias of `injectionUsedPercent`, kept for existing call sites. Read the explicit name in new code. */
  percent: number;

  // ── 2. The curated region on disk (report-only; NOT the injection budget) ──
  /** Curated region size in chars — everything BEFORE the legacy `## _observations` marker (pre-H24 files only). */
  curatedChars: number;
  /** Region soft budget (`MEMORY_MD_CURATED_MAX_CHARS`) — a disk-size reference, not an injection cap. */
  curatedCap: number;
  /** `curatedChars / curatedCap` — region size pressure, report-only. */
  curatedPercent: number;

  // ── 3. The observation buffer (not injected) ────────────────────────────
  /** Observation log size in chars (observations.json; NOT injected). */
  observationChars: number;
  observationCap: number;
  observationPercent: number;
  observations: number;
  curatedSections: number;
  archiveChars: number;
  /**
   * DR3 — REPORT-ONLY freshness instant = `max(dream.at, organized.at)`.
   *
   * "When did someone last tidy memory" and "did the dream already run in this window"
   * are two questions; this field answers the first (staleness banner, status API) and is
   * never a dedup input. The dedup input is `getDreamRecord().windowKey`.
   */
  lastConsolidatedAt: string | null;
}

/**
 * One provider-reported prompt measurement, plus the identity of the pack it
 * measured. `envelopeHash` covers model/tools/system; `messageCount` covers
 * the append-only history prefix. A reading is reusable only while both match.
 */
export interface ReportedInputReading {
  tokens: number;
  messageCount: number;
  contextWindow?: number;
  outputReserve?: number;
  envelopeHash?: string;
}

export interface ConversationSession {
  id: string;
  agentId: string;
  title?: string;
  messages: LLMMessage[];
  startedAt: string;
  lastActivityAt: string;
  /** ContextOS: agent-pinned slot anchors (fixed段 C), never compacted. */
  slots?: Record<string, string>;
  /** ContextOS: durable compaction summary anchor — injected into the [SYSTEM]
   *  fixed segment ([CONTEXT SUMMARY]) every turn, so the agent always knows how
   *  much history was paged out. Stored OUT of messages: it is NOT a fake
   *  `role:'user'` turn, is never re-compacted, and never pollutes turn
   *  attribution. Populated by compactSession; cleared on unpin/all-purge. */
  summary?: string;
  /** Count of messages represented by `summary` (informational). */
  summaryPagedOut?: number;
  /**
   * Last provider-reported prompt measurement for this session.
   *
   * It lives on the session record itself — the same JSON this store already
   * owns and already persists — because that is the only thing the number
   * describes. A separate store for it would be a second place for one fact,
   * free to drift from the history it measures.
   */
  lastReportedInput?: ReportedInputReading;

  /**
   * ContextOS v2 volatile snapshot, persisted on the session record.
   *
   * Same home rationale as `lastReportedInput`: this describes THIS session's
   * own section hashes and last rewrite epoch. While it lived only in the
   * engine's in-memory map, a process restart made `changed = !prevSnapshot ||
   * ...` treat every volatile section as changed on the first call, append a
   * fresh `[SYSTEM] [State checkpoint]` and move the collapsed checkpoint — one
   * prefix break per session per restart (measured 2026-12-15: 7 of 28
   * adjacent-call pairs right after a restart).
   */
  contextSnapshot?: SessionContextSnapshot;
  /**
   * Capability-scope → ordered, frozen tool definitions last offered to this session.
   *
   * Tool schemas precede every message, so after a process restart the session
   * must reopen with the exact same ordered bytes; otherwise the first call
   * invalidates the whole prefix (measured: 76→44 tools, hit 45% after a
   * restart; separately a dynamic description drift changed ~267 estimated
   * tokens and still broke the prefix). Definitions are frozen per session so
   * late catalog loads cannot rewrite the tool header under a cached history;
   * new tools activated later are appended. Kept per scope because a
   * loop/background turn can briefly select tools while the chat session is
   * still the current session id.
   */
  toolSchemas?: Record<string, LLMTool[]>;
  /**
   * Version of the frozen `toolSchemas` snapshot. Bump when a release changes
   * the baseline tool definitions (e.g. chat deferral / deprecated alias
   * removal): old sessions then rebuild once on their next turn instead of
   * staying on a stale 76-tool header forever.
   */
  toolSchemaVersion?: number;
}

/** Persisted shape of the ContextOS volatile snapshot (see `contextSnapshot`). */
export interface SessionContextSnapshot {
  /** section key → body hash of the last delivered snapshot. */
  hashes: Record<string, string>;
  /** section key → body hash already carried by a durable state checkpoint. */
  checkpointedHashes: Record<string, string>;
  /** consecutive calls served from the "unchanged" fast path. */
  callsSinceFull: number;
  /**
   * History-rewrite gate state. `lastRewriteEpoch` alone is an ordinal relative
   * to one block size; `lastRewriteBlock` distinguishes a real new boundary
   * from a block-size upgrade, and `lastRewriteMessageCount` distinguishes
   * compaction (shrink → open a fresh window) from append-only growth.
   */
  lastRewriteEpoch?: number;
  lastRewriteBlock?: number;
  lastRewriteMessageCount?: number;
}

/**
 * Result of a session compaction.
 *
 * `found` distinguishes a *genuine failure* (no such session in memory nor on
 * disk) from a *valid no-op* (session already within `keep_last`) — the caller
 * must be able to tell them apart, otherwise a silent no-op masquerades as
 * success. This was the root of the 2026-09-30 刘利 P0 report ("compaction API
 * reports ok but does nothing").
 */
export interface CompactResult {
  summary: string;
  /** Number of messages paged out into the anchor summary / fragment archive. */
  flushedCount: number;
  /** Messages retained in the session after compaction (<= keep_last). */
  remaining: number;
  /** false when the session does not exist (in memory or on disk). */
  found: boolean;
  /** How the summary was produced. LLM is DSH-style handoff; heuristic is fallback. */
  summarySource?: 'llm' | 'heuristic';
}

export interface CompactionPreview {
  found: boolean;
  older: LLMMessage[];
  flushedCount: number;
  remaining: number;
}

export interface CompactOptions {
  /** LLM handoff summary. Used only when expectedFlushedCount still matches. */
  summaryOverride?: string;
  expectedFlushedCount?: number;
}

import type { MemoryReadEntry, MemoryReadQuery, MemoryReadSource } from './read-source.js';

/**
 * Unified memory interface for Agent and ContextEngine.
 * MemoryStore is the primary implementation.
 */
export interface IMemoryStore {
  // -- Semantic Memory: observation log (observations.json; legacy ## _observations is migrated on load) --
  /**
   * Append one observation. §24 — returns a VERDICT instead of silently dropping data:
   * `{ ok:false, reason }` means the log is at its hard ceiling and the caller must tell the
   * agent to make room. The platform never evicts/archives on the agent's behalf.
   */
  addEntry(entry: MemoryEntry): { ok: boolean; reason?: string };
  /**
   * 记忆检索的**唯一**入口（T10b）。返回的每条都带 `provenance`。
   *
   * 曾经的三个同池读口（`getEntries` / `getObservations` / `search`）已删除：
   * 三者读同一个 `this.entries`，过滤/排序各不相同，`search` 还把策展段、两个归档
   * 混进同一结果集 —— 同一批记忆三种读法 = R2。现在只有一个口，读源由
   * `setReadSource` 决定（claims 结论表 / 遗留池），来源在数据里标明。
   */
  readMemory(query?: MemoryReadQuery): MemoryReadEntry[];
  /** 挂接唯一读源（生产形态 = `ClaimsMemoryReadSource`）；未挂接 = 读遗留池。 */
  setReadSource(source: MemoryReadSource | undefined): void;
  /** 当前读源种类 —— 供 `memory_stats` 如实报告，不猜。 */
  getReadSourceKind(): 'claims' | 'legacy-observations';
  /**
   * 观察池原文（`observations.json` 载入的条目）。**写路径专用**：
   * dream 循环 / `memory_organize` / `memory_delete` 的「移动源」，以及
   * `memory_stats` 的缓冲度量。它不是检索口 —— 提示词组装与 `memory_search`
   * 一律走 `readMemory`（写路径切 claims 是后续卡，本卡不动写入语义）。
   */
  observationPool(): MemoryEntry[];
  removeEntries(ids: string[]): number;
  replaceEntries(removedIds: string[], newEntry: MemoryEntry): void;
  removeEntriesByTag(tag: string): number;

  // -- Semantic Memory: curated knowledge (knowledge.md SSOT) --
  /** Basename of the on-disk semantic store (normally "knowledge.md"). */
  getStoreFileName(): string;
  /**
   * Basename of the observation log file (normally "observations.json"). Optional so simple
   * mocks stay valid; `memory_save` must report the REAL landing file, not `knowledge.md`.
   */
  getObservationStoreFileName?(): string;
  /** Memory budget health (audit P-12) — powers the in-prompt health signal.
   *  Reports the injected payload, the curated region and the observation buffer
   *  as three separate objects; see `MemoryHealth`. */
  getMemoryHealth(): MemoryHealth;
  /**
   * DR5 — the injector reports what it ACTUALLY put into the prompt this turn, so
   * `getMemoryHealth()` measures an injection payload instead of the on-disk region.
   * Called by `ContextEngine.buildSystemPrompt` right before it reads the health.
   * Optional so mocks stay simple.
   */
  recordInjectedKnowledge?(inlinedChars: number, omittedSectionCount: number, capChars?: number): void;
  /**
   * DR3 — the last DREAM, typed (`dream` half of `memory-meta.json`). `null` = never.
   * This is the ONLY thing the dream window guard may consult.
   */
  getDreamRecord?(): DreamRecord | null;
  /**
   * DR3 — the last manual `memory_organize`, typed (`organized` half). Reported for
   * freshness/staleness only; it never satisfies the dream's window guard.
   */
  getOrganizedRecord?(): OrganizedRecord | null;
  /**
   * DR3 — record ONE dream run, with the window key the CALLER computed.
   * Returns `false` when the record could not be persisted durably: the caller must then
   * report `ran:false` (a dream that "ran but was not remembered" is the restart-duplicate
   * bug from 2026-10-15 coming back silently).
   */
  recordDream?(windowKey: string, at?: Date): boolean;
  /** DR3 — record ONE manual organize run. Returns `false` when it could not be persisted. */
  recordOrganize?(at?: Date): boolean;
  /**
   * 审计 P-11：上次整理时间（dream 或 memory_organize 中较晚的那次）—— 供 memory_stats /
   * 状态 API / 「上次整理 N 天前」横幅取数。DR3 起它是对外**报告**字段，不再参与任何判定：
   * 判定读 `getDreamRecord()`。
   */
  getLastConsolidatedAt?(): string | null;
  addLongTermMemory(key: string, content: string): { ok: boolean; reason?: string };
  /**
   * D1 主体（返工 a/b）—— knowledge.md 的 **facts 写口**。
   *
   * 接线后：curated 写入（）memory_update / memory_organize / _preamble）先落 facts 行，
   * knowledge.md 只由 facts 重渲染得到；未接线（离线 / 单测）保留旧的磁盘语义。
   * 可选：避免所有 mock 都要补，但生产装配点必接（agent-manager `applyFactsCapability`）。
   */
  setKnowledgeFacts?(binding: KnowledgeFactsBinding): void;
  hasKnowledgeFacts?(): boolean;
  isKnowledgeMigrated?(): boolean;
  /** 一次性幂等导入存量 knowledge.md → facts（marker 落盘才算完成）。 */
  migrateKnowledgeToFacts?(): KnowledgeMigrationReadings;
  getLongTermMemory(): string;
  getLongTermMemoryExcluding(sections: string[]): string;
  getLongTermSection(sectionName: string): string;
  /**
   * Remove a curated section outright — the "forget" primitive.
   * A write-only (or overwrite-only) store inflates until it hits its cap and stays there.
   */
  removeLongTermSection(sectionName: string): { ok: boolean; reason?: string; removedChars: number };
  /**
   * §27 — the curated region's PREAMBLE: text before the first `## ` heading. Legacy files carry
   * one, and the section-based tools could not touch it — a write-only region with no removal path
   * accumulates stale content in the one place injected into EVERY prompt. Optional so mocks stay simple.
   */
  getLongTermPreamble?(): string;
  setLongTermPreamble?(text: string): { ok: boolean; reason?: string };
  removeLongTermPreamble?(): { ok: boolean; removedChars: number };
  /**
   * NOTE: `getStateMemory` / `pruneStateMemory` (the state.md half of the old
   * "knowledge.md / state.md dual store") were removed on 2026-09-16. Situational
   * short-lived state is Working-layer data and lives in NOTEBOOK.md. See
   * docs/architecture/memory-system.md §10.2 (option A).
   */

  // -- Episodic Memory: conversation sessions --
  getSession(sessionId: string): ConversationSession | undefined;
  listSessions(agentId?: string): ConversationSession[];
  /** Count session files on disk (honest total vs the in-memory warm cap). */
  countSessionsOnDisk?(): number;
  getLatestSession(agentId: string): ConversationSession | undefined;
  getLatestMainSession(agentId: string): ConversationSession | undefined;
  /**
   * Create or adopt a session. Passing `id` (an authoritative `cs_…` DB chat
   * session id) makes it the memory primary key — one conversation, one id, one
   * store entry. Idempotent: an existing session with that id is adopted, never
   * forked. Omitting `id` keeps generating `sess_…` for internal turns.
   */
  createSession(agentId: string, id?: string): ConversationSession;
  /** Force a session to disk now (bypasses the write debounce). */
  flushSession?(sessionId: string): void;
  getOrCreateSession(agentId: string, sessionId: string): ConversationSession;
  /** Rename a session (used by the agent session_rename tool). */
  renameSession?(sessionId: string, title: string): void;
  appendMessage(sessionId: string, message: LLMMessage): void;
  /** Persist the provider's last prompt measurement onto the session record. */
  recordReportedInputTokens?(sessionId: string, reading: ReportedInputReading): void;
  /** Read that measurement back (lazily loading the session from disk). */
  getReportedInputTokens?(sessionId: string): ReportedInputReading | undefined;
  /** Drop it — compaction shrank the history, so the old reading describes nothing. */
  clearReportedInputTokens?(sessionId: string): void;
  /** ContextOS v2 snapshot persisted on the session record (survives a restart). */
  getContextSnapshot?(sessionId: string): SessionContextSnapshot | undefined;
  /** Write it back (saved with the session record, same debounce as messages). */
  setContextSnapshot?(sessionId: string, snapshot: SessionContextSnapshot): void;
  /** Ordered, frozen tool schemas previously offered for this session + scope. */
  getToolSchemas?(sessionId: string, scope: string): LLMTool[] | undefined;
  /** Persist that ordered schema (survives a process restart). */
  setToolSchemas?(sessionId: string, scope: string, tools: LLMTool[]): void;
  getToolSchemaVersion?(sessionId: string): number | undefined;
  setToolSchemaVersion?(sessionId: string, version: number): void;
  getRecentMessages(sessionId: string, limit: number): LLMMessage[];
  compactSession(sessionId: string, keepLast?: number, options?: CompactOptions): CompactResult;
  /** Read-only preview of the span compaction would remove (for the summary call). */
  previewCompaction?(sessionId: string, keepLast?: number): CompactionPreview;
  summarizeAndTruncate(sessionId: string, keepLast: number): LLMMessage[];

  // -- ContextOS: session slots (agent-managed fixed段) + fragment archive --
  getSlots?(sessionId: string): Array<{ key: string; text: string; updatedAt?: number }>;
  setSlot?(sessionId: string, key: string, text: string): void;
  removeSlot?(sessionId: string, key: string): void;
  serializeSlots?(sessionId: string): string;
  /** ContextOS: serialize this session's compaction summary into the fixed
   *  [CONTEXT SUMMARY] segment (empty string when there is none). Injected
   *  alongside slots but semantically a SEPARATE block. */
  serializeSummary?(sessionId: string): string;
  retrieveFragments?(
    query: string,
    maxResults?: number,
  ): Array<{ id: string; content: string; metadata?: Record<string, unknown> }>;
  includeFragment?(sessionId: string, fragmentId: string): { ok: boolean; message: string };
  purgeSessionFragments?(sessionId: string): number;
  sessionStats?(sessionId: string): { messageCount: number; slotKeys: string[]; fragmentCount: number };

  // -- Audit trail (write-only, not injected into prompts) --
  writeDailyLog(agentId: string, summary: string): void;
  getDailyLog(date?: string): string;
  getRecentDailyLogs(days?: number): string;
}
