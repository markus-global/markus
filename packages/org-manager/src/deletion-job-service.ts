import { rm } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { createLogger, generateId, markusHome } from '@markus/shared';
import type { DeletionJobRow } from '@markus/storage';

const log = createLogger('deletion-job-service');

/**
 * How long a `done` row is kept for the UI before the 60s tick prunes it.
 *
 * A finished delete is history, not state: the team/agent row is already gone.
 * Seven days is long enough for a human to still see "it finished" and short
 * enough that the table stays small (the prune walks an index either way).
 * `failed` is never pruned — that is a fact someone must still act on.
 */
const DONE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Bounded prune batch. `node:sqlite` is synchronous — never delete unbounded. */
const PRUNE_BATCH = 500;

/**
 * The repo shape this service needs. Structural, so a test can pass a stub.
 *
 * Deliberately narrow: no `updateStatus(id, status)`. A general setter is the hole
 * through which a second writer appears — the state machine belongs to this service.
 */
export interface DeletionJobRepoLike {
  create(row: DeletionJobRow): void;
  findById(id: string): DeletionJobRow | undefined;
  /** `pending -> running`; undefined when nothing is pending. */
  claimNext(): DeletionJobRow | undefined;
  /** Guarded by `AND status='running'`; false = the row is no longer ours. */
  markDone(id: string): boolean;
  /** Guarded by `AND status='running'`; false = the row is no longer ours. */
  markFailed(id: string, error: string): boolean;
  /** Boot only: every `running` row is a leftover from a dead process. */
  reclaimOrphaned(): number;
  /** Bounded `done` prune; `failed` never pruned. */
  pruneDone(olderThanIso: string, limit?: number): number;
  requeue(id: string): boolean;
  findUnfinishedByTeam(orgId: string, teamId: string): DeletionJobRow | undefined;
  list(orgId: string, statuses?: string[], limit?: number): DeletionJobRow[];
}

/**
 * What a caller asks for. It is a **manifest**, not a decision: the caller has
 * already cleared the references inside its own transaction; this says only which
 * runtimes to tear down and which absolute directories to unlink.
 */
export interface DeletionPlan {
  /** Owning org — every delete is org-scoped, including a skill that has no team. */
  orgId: string;
  kind: 'team' | 'agent' | 'skill';
  teamId?: string;
  agentIds?: string[];
  humanUserIds?: string[];
  /** Absolute paths, validated by `assertSafeDeletionPaths` before the row is written. */
  paths?: string[];
  /**
   * Human-readable snapshot taken by the caller **before** it deletes the object.
   * Stored write-once: the object's name lives in teams/agents, this column is only
   * the last photo the UI can still show. The service sanitizes and never refreshes.
   */
  labels?: string[];
}

/** Thrown when a deletion path fails validation. Mapped to HTTP 400 by the API layer. */
export class UnsafeDeletionPathError extends Error {
  readonly code = 'UNSAFE_DELETE_PATH';
  constructor(
    readonly rejectedPath: string,
    readonly reason: string,
  ) {
    super(`Unsafe deletion path rejected (${reason}): ${rejectedPath}`);
    this.name = 'UnsafeDeletionPathError';
  }
}

/**
 * The allowed roots, defined in exactly ONE place.
 *
 * Every entry is a directory Markus itself owns. Callers never pass a root: a
 * configurable root set would be a second place where "what may be deleted" is
 * decided, and the whole point of the validation is that there is exactly one.
 */
export function defaultDeletionRoots(agentDataDir: string): string[] {
  const home = markusHome();
  return [
    agentDataDir, // ~/.markus/agents/<agentId> — agent home dirs (worktrees live here)
    join(home, 'teams'), // ~/.markus/teams/<teamId>
    join(home, 'skills'), // ~/.markus/skills/<name>
    join(home, 'builder-artifacts'), // installed agent/team/skill packages
  ];
}

/**
 * Normalize an allowed root the **same way** a target path is resolved.
 *
 * Must go through `resolveThroughMissing`: if the root does not exist yet (e.g.
 * `~/.markus/skills` on a fresh install) a bare `resolve()` keeps a symlinked
 * prefix un-expanded (macOS `/var` → `/private/var`), while the target resolves
 * its nearest existing ancestor via `realpath`. The two then differ by one path
 * segment and a perfectly valid path is rejected — a fail-closed rule that fires
 * on valid input is a bug, not a safety feature.
 */
function normalizedRoot(root: string): string {
  const resolved = resolveThroughMissing(root);
  return resolved.endsWith(sep) ? resolved.slice(0, -1) : resolved;
}

/**
 * Resolve a path even when it is already (partly) deleted.
 *
 * `realpathSync` throws ENOENT on a missing target, and a resumed job routinely
 * starts from a half-removed tree. So resolve the deepest existing ancestor and
 * re-append the missing tail — that keeps symlink resolution honest for the part
 * that still exists without failing on the part that does not.
 *
 * Do not "simplify" this to a bare `realpathSync`: it would break exactly the
 * resume path this feature exists for.
 */
function resolveThroughMissing(path: string): string {
  let existing = path;
  const tail: string[] = [];
  for (;;) {
    if (existsSync(existing)) break;
    const parent = dirname(existing);
    if (parent === existing) return resolve(path); // reached the filesystem root
    tail.unshift(basename(existing));
    existing = parent;
  }
  const real = realpathSync(existing);
  return tail.length > 0 ? join(real, ...tail) : real;
}

/** Strictly inside: `/<root>/` itself is not deletable, only its descendants. */
function isStrictlyInside(child: string, root: string): boolean {
  return child !== root && child.startsWith(root + sep);
}

/**
 * Read-only judgement of one path. Used by the runner as defence in depth and by
 * `assertSafeDeletionPaths` as the single implementation of the rule.
 */
export function isSafeDeletionPath(path: string, allowedRoots: string[]): boolean {
  if (typeof path !== 'string' || path.trim() === '') return false;
  if (!isAbsolute(path)) return false;
  // Reject traversal segments before touching the filesystem. Both separators,
  // because a row could have been written on another platform.
  if (path.split(/[\\/]/).includes('..')) return false;
  const resolved = resolveThroughMissing(path);
  return allowedRoots.some(root => isStrictlyInside(resolved, normalizedRoot(root)));
}

/**
 * Validate and normalize a plan's paths. **Fail-closed**: throws on the first bad
 * path, so the caller's transaction rolls back and nothing is written or removed.
 *
 * Why fail-closed and not "skip the bad path": `paths` is a delayed arbitrary
 * directory-deletion capability. Half-applying it would leave the caller's DB rows
 * and disk in disagreement, which is the exact failure shape this feature exists to
 * remove. Better to fail the whole delete than to delete the wrong directory.
 *
 * Returns the resolved paths — the row stores only validated values, so there is no
 * `validated_paths` column (a second copy of the same fact).
 */
export function assertSafeDeletionPaths(paths: string[], allowedRoots: string[]): string[] {
  const out: string[] = [];
  for (const path of paths) {
    if (typeof path !== 'string' || path.trim() === '') {
      throw new UnsafeDeletionPathError(String(path), 'empty path');
    }
    if (!isAbsolute(path)) {
      throw new UnsafeDeletionPathError(path, 'not an absolute path');
    }
    if (path.split(/[\\/]/).includes('..')) {
      throw new UnsafeDeletionPathError(path, 'contains a ".." segment');
    }
    const resolved = resolveThroughMissing(path);
    const inside = allowedRoots.find(root => isStrictlyInside(resolved, normalizedRoot(root)));
    if (!inside) {
      throw new UnsafeDeletionPathError(
        path,
        'resolves outside the allowed roots (or is one of them / their ancestor)',
      );
    }
    out.push(resolved);
  }
  return out;
}

export interface DeletionJobDeps {
  repo: DeletionJobRepoLike | undefined;
  /** From `defaultDeletionRoots(...)` — injected so tests can use a temp tree. */
  allowedRoots: string[];
  /** Stop the agent and release its scopes. Must be idempotent (missing agent = no-op). */
  removeAgentRuntime: (agentId: string) => Promise<void>;
  /**
   * Remove one directory non-blockingly. Defaults to `fs.promises.rm`; injectable so
   * a test can prove the loop keeps yielding without building a real huge tree.
   */
  removePath?: (path: string) => Promise<void>;
  /** Yield to the event loop between targets. Injectable for deterministic tests. */
  yieldToLoop?: () => Promise<void>;
}

const defaultYield = (): Promise<void> => new Promise<void>(resolve => setImmediate(resolve));

const defaultRemovePath = async (path: string): Promise<void> => {
  // `force` = idempotent: a resumed job re-running over an already deleted (or
  // half-deleted) tree is a no-op, never an error. `maxRetries` covers transient
  // EBUSY (an editor holding a handle, a worktree still settling).
  await rm(path, { recursive: true, force: true, maxRetries: 3 });
};

/**
 * The **only writer** of `deletion_jobs`.
 *
 * Why a job table at all: a team delete can touch a member home directory with
 * ~2M entries (worktrees). Removing that synchronously on the request path blocks
 * the single Node event loop and freezes every page, poll and chat in the app. The
 * request therefore does the cheap part (clear references + write one row) and
 * returns 202; this service drains the row in the background with async fs ops.
 *
 * Invariants owned here — in one place, not spread across callers:
 *   1. **Serial consumption is a correctness precondition, not a tuning choice.**
 *      The paths of "delete team A" and "delete its agent X" overlap; only
 *      "one job at a time + idempotent force-rm" makes that benign. Do not swap
 *      this for a concurrency pool: overlapping trees would be removed twice
 *      concurrently. (A parallel pool would need a path-overlap lock first.)
 *   2. `claimNext` is a conditional update → at most one runner owns a row.
 *   3. Progress is never stored separately: `pending` (and an orphaned `running`
 *      row left by a dead process) means "still owed", and re-running from the top
 *      is safe because every target is force-removed.
 *   4. `failed` is terminal **by design**, with exactly one exit: `retry()`. No
 *      boot-time loop re-runs a delete that keeps failing, and no operator has to
 *      `UPDATE` the table by hand.
 */
export class DeletionJobService {
  private readonly repo?: DeletionJobRepoLike;
  private readonly allowedRoots: string[];
  private readonly removeAgentRuntime: (agentId: string) => Promise<void>;
  private readonly removePath: (path: string) => Promise<void>;
  private readonly yieldToLoop: () => Promise<void>;

  private draining = false;
  private scheduled = false;
  private pendingWake = false;
  private stopped = false;

  constructor(deps: DeletionJobDeps) {
    this.repo = deps.repo;
    this.allowedRoots = deps.allowedRoots;
    this.removeAgentRuntime = deps.removeAgentRuntime;
    this.removePath = deps.removePath ?? defaultRemovePath;
    this.yieldToLoop = deps.yieldToLoop ?? defaultYield;
  }

  get available(): boolean {
    return this.repo !== undefined;
  }

  // ── Plan assembly (the sole writer calls these inside its own transaction) ──

  /** Validate + normalize paths. Throws `UnsafeDeletionPathError` → caller rolls back. */
  assertPaths(paths: string[]): string[] {
    return assertSafeDeletionPaths(paths, this.allowedRoots);
  }

  /** Team-scoped de-duplication: a repeated DELETE must not stack a second job. */
  findUnfinishedTeamJob(orgId: string, teamId: string): DeletionJobRow | undefined {
    return this.repo?.findUnfinishedByTeam(orgId, teamId);
  }

  /**
   * Write a `pending` row. **Synchronous on purpose**: the caller runs this inside
   * the same transaction as its reference cleanup, so "the team is gone" and "the
   * files are still owed" commit as one fact — a partial commit would leave either
   * a ghost team or an orphan directory.
   *
   * `kick()` is deliberately NOT called here. It is scheduled on the next macrotask
   * (see `scheduleKick`), which is strictly after the synchronous transaction has
   * committed or rolled back. That removes the implicit "no await between enqueue
   * and commit" rule: a rolled-back row is simply not there when the runner looks.
   *
   * Returns undefined when storage is not wired (memory-only mode); the caller then
   * falls back to inline async removal so the delete still completes.
   */
  enqueue(plan: DeletionPlan): string | undefined {
    const repo = this.repo;
    if (!repo) return undefined;

    const paths = this.assertPaths(plan.paths ?? []);
    const id = generateId('del');
    const ts = new Date().toISOString();
    repo.create({
      id,
      orgId: plan.orgId,
      kind: plan.kind,
      status: 'pending',
      teamId: plan.teamId,
      agentIds: plan.agentIds ?? [],
      humanUserIds: plan.humanUserIds ?? [],
      paths,
      labels: this.labelsFor(plan),
      createdAt: ts,
      updatedAt: ts,
    });
    this.scheduleKick();
    return id;
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────────

  /**
   * Startup recovery — the **only** zombie rule.
   *
   * Under one drainer per DB (unique assembly point = APIServer's setStorage, one
   * in-process loop), a `running` row can only be left behind by a process that
   * died. So at boot *every* `running` row is orphaned by definition: reclaim them
   * and start draining. No lease, no heartbeat, no attempt ceiling — a zombie is
   * detected by "this process just started and does not own that row", which needs
   * no clock at all.
   */
  recover(): void {
    const repo = this.repo;
    if (!repo) return;
    try {
      const reclaimed = repo.reclaimOrphaned();
      if (reclaimed > 0) {
        log.warn('Reclaimed orphaned deletion jobs after restart', { count: reclaimed });
      }
    } catch (err) {
      log.error('Failed to reclaim orphaned deletion jobs', { error: String(err) });
    }
    this.scheduleKick();
  }

  /**
   * Periodic housekeeping, hooked to the existing 60s reconcile tick — no second
   * timer. Only prunes old `done` rows: it must never touch `running` (that row
   * belongs to this process's live drain) and never prune `failed`.
   *
   * Failures are logged and swallowed by design: a prune failure must not kill the
   * tick that also reconciles work units.
   */
  pruneDone(nowMs = Date.now()): number {
    const repo = this.repo;
    if (!repo) return 0;
    try {
      const cutoff = new Date(nowMs - DONE_RETENTION_MS).toISOString();
      const pruned = repo.pruneDone(cutoff, PRUNE_BATCH);
      if (pruned > 0) log.info('Pruned done deletion jobs', { pruned });
      return pruned;
    } catch (err) {
      log.warn('Failed to prune done deletion jobs', { error: String(err) });
      return 0;
    }
  }

  /** Explicit retry of a `failed` job. Returns false when the row is not failed. */
  retry(jobId: string): boolean {
    const repo = this.repo;
    if (!repo) return false;
    if (!repo.requeue(jobId)) return false;
    log.info('Deletion job requeued for retry', { jobId });
    this.scheduleKick();
    return true;
  }

  get(id: string): DeletionJobRow | undefined {
    return this.repo?.findById(id);
  }

  list(orgId: string, statuses?: string[], limit = 50): DeletionJobRow[] {
    return this.repo?.list(orgId, statuses, limit) ?? [];
  }

  /** Wait until the drain loop is idle. Test/hook only — production never awaits this. */
  async whenIdle(): Promise<void> {
    for (;;) {
      if (!this.scheduled && !this.draining && !this.pendingWake) return;
      await new Promise<void>(r => setImmediate(r));
    }
  }

  stop(): void {
    this.stopped = true;
  }

  // ── Internals ───────────────────────────────────────────────────────────────

  private labelsFor(plan: DeletionPlan): string[] {
    try {
      // Sanitized here so the *policy* (fail-open, non-empty strings only) lives in
      // exactly one place; the caller only supplies the snapshot it took before it
      // deleted the object. `labels` is never refreshed — see the column comment.
      const labels = plan.labels ?? [];
      return labels.filter((l): l is string => typeof l === 'string' && l !== '');
    } catch (err) {
      // Fail-OPEN, and deliberately the opposite policy to `paths`: a decorative
      // field must never be the reason a delete fails. The UI degrades to showing
      // the job id. `paths` failure = reject the whole job; `labels` failure = [].
      log.warn('Failed to resolve deletion labels; continuing without them', {
        kind: plan.kind,
        error: String(err),
      });
      return [];
    }
  }

  /**
   * Defer the first claim to the next macrotask.
   *
   * `runInTransaction` is synchronous (`node:sqlite`), so by the time this immediate
   * fires the caller's transaction has committed or rolled back — which is what
   * makes "enqueue then commit" ordering structural instead of a caller habit.
   */
  private scheduleKick(): void {
    if (this.stopped) return;
    if (this.draining) {
      this.pendingWake = true;
      return;
    }
    if (this.scheduled) return;
    this.scheduled = true;
    const immediate = setImmediate(() => {
      this.scheduled = false;
      void this.drainLoop();
    });
    immediate.unref?.();
  }

  private async drainLoop(): Promise<void> {
    if (this.draining || this.stopped) return;
    const repo = this.repo;
    if (!repo) return;
    this.draining = true;
    try {
      for (;;) {
        if (this.stopped) return;
        const job = repo.claimNext();
        if (!job) return;
        await this.runJob(job);
        // Yield between jobs so a long queue of small deletes cannot starve HTTP.
        await this.yieldToLoop();
      }
    } catch (err) {
      log.error('Deletion drain loop crashed', { error: String(err) });
    } finally {
      this.draining = false;
      if (this.pendingWake && !this.stopped) {
        this.pendingWake = false;
        this.scheduleKick();
      }
    }
  }

  private async runJob(job: DeletionJobRow): Promise<void> {
    const repo = this.repo;
    if (!repo) return;

    const errors: string[] = [];
    // Defence in depth: re-validate every path before touching the filesystem.
    // The writer already validated them; a hand-edited/tampered row must fail the
    // whole job rather than delete something outside the allowed roots.
    const unsafe = job.paths.filter(p => !isSafeDeletionPath(p, this.allowedRoots));
    if (unsafe.length > 0) {
      repo.markFailed(job.id, `unsafe path rejected: ${unsafe.join(', ')}`);
      log.error('Deletion job rejected: unsafe path in row', { jobId: job.id, unsafe });
      return;
    }

    // Runtime teardown first: stopping an agent releases MCP sessions, browser and
    // terminal scopes. Cheap in-memory work that must not wait behind 2M files.
    for (const agentId of job.agentIds) {
      try {
        await this.removeAgentRuntime(agentId);
      } catch (err) {
        errors.push(`runtime ${agentId}: ${String(err)}`);
        log.warn('Deletion: agent runtime teardown failed', { jobId: job.id, agentId, error: String(err) });
      }
      await this.yieldToLoop();
    }

    for (const path of job.paths) {
      try {
        await this.removePath(path);
      } catch (err) {
        errors.push(`${path}: ${String(err)}`);
        log.warn('Deletion: path removal failed', { jobId: job.id, path, error: String(err) });
      }
      await this.yieldToLoop();
    }

    // Guarded terminal write: if the row is no longer `running` (reclaimed by the
    // boot scan / retried), the write lands 0 changes and we say so instead of
    // silently overwriting someone else's claim.
    if (errors.length > 0) {
      // `failed` is loud and terminal; the exit is `retry()`, not a silent re-run.
      const landed = repo.markFailed(job.id, errors.join('; '));
      log.warn('Deletion job finished with errors', {
        jobId: job.id,
        kind: job.kind,
        errorCount: errors.length,
        landed,
      });
    } else {
      const landed = repo.markDone(job.id);
      log.info('Deletion job done', {
        jobId: job.id,
        kind: job.kind,
        paths: job.paths.length,
        agents: job.agentIds.length,
        landed,
      });
    }
  }
}
