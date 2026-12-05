/**
 * agent-waits.ts — the ONE derivation from a live wait record to what status
 * surfaces show (R9-3).
 *
 * Why this module exists
 * ---------------------------------------------------------------------------
 * "The agent says it is waiting" used to be invisible: a resting agent is
 * `status: 'idle'`, so every dot in the UI showed a healthy green "空闲" and
 * nothing carried the two facts a user actually needs — **what it is waiting
 * for** and **when it will come back**. The wait record already exists in the
 * agent's `TriggerRegistry` (`packages/core/src/trigger.ts`) and
 * `Agent.getSubscriptions()` was documented as the read-only view "for status
 * surfaces", but no status surface consumed it.
 *
 * Two rules keep this honest:
 *
 *  1. **The record is the source, not a copy.** `expiresAt` is the record's own
 *     absolute epoch, converted to ISO only. Nothing here recomputes a deadline
 *     from a TTL, so the UI cannot drift from the record it describes.
 *  2. **`id` never leaves the raw layer.** `AgentWaitSummary` has no `id` field,
 *     so "do not show subscription ids by default" is structural: the default
 *     surfaces cannot leak a field they are never given. Only
 *     `toWaitRecordView` (the explicit raw layer) keeps it.
 *
 * `expiresAt: null` is representable on purpose. R9-1 made the runtime unable to
 * *construct* an unbounded wait, but the UI still has to be able to flag one
 * (old records, or a future explicit unbounded wait) instead of rendering it as
 * ordinary rest — that is exactly the "无限期等待标红" contract.
 */

/**
 * Structural shape of a live subscription — deliberately not an import of the
 * core `Subscription` type: this module only needs these fields, and matching
 * them structurally keeps org-manager's read path independent of core internals.
 */
export interface WaitRecordLike {
  id: string;
  note?: string;
  wakeOn?: { sourceType?: string };
  createdAt: number;
  /** Absolute epoch ms; `null` = no deadline. */
  expiresAt: number | null;
  once?: boolean;
  firedAt?: number;
}

/**
 * What the wait is matched against: exactly one mailbox item type, or `null` for a
 * deadline-only wait (the deadline is the wake). Mirrors core's single-variant
 * `WakeCondition` — the deleted "any new message" catch-all has no representation here,
 * so a surface cannot render a condition the runtime no longer has.
 */
export type WaitConditionView = { sourceType: string } | null;

/** Eye-layer summary. **No `id` by construction.** */
export interface AgentWaitSummary {
  /** The agent's own words — never parsed, never rewritten. */
  note?: string;
  condition: WaitConditionView;
  /** Absolute deadline straight from the record, as ISO. `null` = no deadline. */
  expiresAt: string | null;
  /** True when the record carries no deadline → surfaces must flag it, not call it rest. */
  unbounded: boolean;
  /** When the wait was declared (ISO). */
  since: string;
  /** How many other live records this summary stands in front of (>0 only on pre-R9-1 builds). */
  supersededCount: number;
}

/** Raw layer — keeps the id for explicit debugging disclosure; the UI never renders it. */
export interface AgentWaitRecord {
  id: string;
  note?: string;
  condition: WaitConditionView;
  since: string;
  expiresAt: string | null;
  unbounded: boolean;
  once: boolean;
  firedAt?: string;
}

function conditionView(wakeOn: WaitRecordLike['wakeOn']): WaitConditionView {
  // One condition shape, so one question: does it name a mailbox item type? If not (absent,
  // or a shape this build cannot read — e.g. a row written before the catch-all variant was
  // deleted) the wait is deadline-only. Semantics are never invented for an unreadable shape.
  return wakeOn?.sourceType ? { sourceType: wakeOn.sourceType } : null;
}

/**
 * Deadline → ISO. `null` and non-finite values both mean "no deadline we can
 * honour": a corrupt record must surface as a red unbounded wait, never as a
 * plausible-looking time.
 */
function deadlineIso(expiresAt: number | null | undefined): string | null {
  if (expiresAt === null || expiresAt === undefined) return null;
  if (!Number.isFinite(expiresAt)) return null;
  const d = new Date(expiresAt);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function sinceIso(createdAt: number): string {
  const d = new Date(createdAt);
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
}

/**
 * Derive the eye-layer summary from an agent's live wait records.
 *
 * `null` when the agent is not waiting — an idle agent is not a waiting agent,
 * and the UI must not invent a wait chip for it.
 *
 * R9-1 guarantees at most one live record per agent ("a new wait supersedes the
 * old one"). This function still picks the newest defensively: a build that
 * predates R9-1 could carry several, and showing the *newest* one is the only
 * honest choice (the old ones are already superseded in intent).
 */
export function summarizeWait(records: readonly WaitRecordLike[] | null | undefined): AgentWaitSummary | null {
  const list = Array.isArray(records) ? records.filter(r => r && Number.isFinite(r.createdAt)) : [];
  if (list.length === 0) return null;
  const newest = list.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
  const expiresAt = deadlineIso(newest.expiresAt);
  return {
    note: newest.note && newest.note.trim() ? newest.note.trim() : undefined,
    condition: conditionView(newest.wakeOn),
    expiresAt,
    unbounded: expiresAt === null,
    since: sinceIso(newest.createdAt),
    supersededCount: list.length - 1,
  };
}

/** Raw layer: the record itself, for the explicit "records" disclosure. */
export function toWaitRecordView(record: WaitRecordLike): AgentWaitRecord {
  const expiresAt = deadlineIso(record.expiresAt);
  return {
    id: record.id,
    note: record.note && record.note.trim() ? record.note.trim() : undefined,
    condition: conditionView(record.wakeOn),
    since: sinceIso(record.createdAt),
    expiresAt,
    unbounded: expiresAt === null,
    once: record.once ?? true,
    firedAt: record.firedAt !== undefined ? sinceIso(record.firedAt) : undefined,
  };
}

/** Raw layer for a whole agent (newest first). */
export function toWaitRecordViews(records: readonly WaitRecordLike[] | null | undefined): AgentWaitRecord[] {
  const list = Array.isArray(records) ? records.filter(r => r && Number.isFinite(r.createdAt)) : [];
  return list
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(toWaitRecordView);
}
