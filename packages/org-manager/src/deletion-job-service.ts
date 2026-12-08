import { rm } from 'node:fs/promises';
import { createLogger, generateId } from '@markus/shared';
import type { DeletionJobRow } from '@markus/storage';

const log = createLogger('deletion-job-service');

/** The repo shape this service needs. Structural, so tests can pass a stub. */
export interface DeletionJobRepoLike {
  create(row: DeletionJobRow): void;
  findById(id: string): DeletionJobRow | undefined;
  markRunning(id: string): boolean;
  markDone(id: string): void;
  markFailed(id: string, error: string): void;
  listUnfinished(): DeletionJobRow[];
  list(statuses?: string[], limit?: number): DeletionJobRow[];
}

/**
 * What a caller asks for. It is a **manifest**, not a decision: the caller has
 * already removed the references inside its own transaction; this plan only says
 * which runtimes to tear down and which absolute directories to unlink.
 */
export interface DeletionPlan {
  kind: 'team' | 'agent' | 'skill';
  teamId?: string;
  agentIds?: string[];
  humanUserIds?: string[];
  /** Absolute paths. Empty is legal (runtime-only teardown). */
  paths: string[];
}

export interface DeletionJobDeps {
  repo: DeletionJobRepoLike | undefined;
  /** Stop the agent and release its scopes. Must be idempotent (missing agent = no-op). */
  removeAgentRuntime: (agentId: string) => Promise<void>;
  /**
   * Remove one directory non-blockingly. Defaults to `fs.promises.rm({ recursive,
   * force })`; injectable so a test can prove the loop keeps yielding without
   * building a real 50k-file tree.
   */
  removePath?: (path: string) => Promise<void>;
  /** Yield to the event loop between targets. Injectable for deterministic tests. */
  yieldToLoop?: () => Promise<void>;
}

const defaultYield = (): Promise<void> => new Promise<void>(resolve => setImmediate(resolve));

const defaultRemovePath = async (path: string): Promise<void> => {
  // `force` = idempotent: a resumed job re-running over an already deleted (or
  // half-deleted) tree is a no-op. `maxRetries` covers transient EBUSY (a worktree
  // still being unmounted, an editor holding a handle).
  await rm(path, { recursive: true, force: true, maxRetries: 3 });
};

/**
 * The **only writer** of `deletion_jobs`.
 *
 * Why a job table at all: a team delete can touch a member home directory with
 * ~2M entries (worktrees). Removing that synchronously on the request path blocks
 * the single Node event loop and freezes every page, poll and chat in the app.
 * The request therefore does the cheap part (clear references + write one row) and
 * returns 202; this service drains the row in the background with async fs ops.
 *
 * Invariants kept here (single place, not scattered across callers):
 *   1. One drain loop per process → two deletes never interleave on the loop.
 *   2. `markRunning` is a conditional update → at most one runner owns a job row.
 *   3. Progress is never stored separately: `pending|running` means "still owed",
 *      and re-running a job from the top is safe because every target is force-rm'd.
 */
export class DeletionJobService {
  private readonly repo?: DeletionJobRepoLike;
  private readonly removeAgentRuntime: (agentId: string) => Promise<void>;
  private readonly removePath: (path: string) => Promise<void>;
  private readonly yieldToLoop: () => Promise<void>;
  private draining = false;
  /** Jobs enqueued in this process but not yet picked up by the drain loop. */
  private readonly queue: string[] = [];

  constructor(deps: DeletionJobDeps) {
    this.repo = deps.repo;
    this.removeAgentRuntime = deps.removeAgentRuntime;
    this.removePath = deps.removePath ?? defaultRemovePath;
    this.yieldToLoop = deps.yieldToLoop ?? defaultYield;
  }

  get available(): boolean {
    return this.repo !== undefined;
  }

  /**
   * Write a `pending` row. Synchronous **on purpose**: the caller wraps this in the
   * same `runInTransaction` as the reference cleanup, so "team is gone" and "the
   * files are still owed" become one atomic fact. A partial commit either way
   * leaves either a ghost team or an orphan directory.
   *
   * Idempotent for teams: if an unfinished job already exists for the same team,
   * its id is returned and nothing new is written — repeated DELETEs do not stack.
   */
  enqueue(plan: DeletionPlan): string | undefined {
    const repo = this.repo;
    if (!repo) return undefined;

    if (plan.teamId) {
      const existing = repo.listUnfinished().find(j => j.teamId === plan.teamId);
      if (existing) {
        this.kick();
        return existing.id;
      }
    }

    const id = generateId('del');
    repo.create({
      id,
      kind: plan.kind,
      status: 'pending',
      teamId: plan.teamId,
      agentIds: plan.agentIds ?? [],
      humanUserIds: plan.humanUserIds ?? [],
      paths: plan.paths,
      attempts: 0,
      createdAt: new Date().toISOString(),
    });
    this.queue.push(id);
    this.kick();
    return id;
  }

  get(id: string): DeletionJobRow | undefined {
    return this.repo?.findById(id);
  }

  list(statuses?: string[], limit = 50): DeletionJobRow[] {
    return this.repo?.list(statuses, limit) ?? [];
  }

  /**
   * Startup recovery: every `pending`/`running` row is work this process still
   * owes. A `running` row whose process died mid-tree is simply re-run from the
   * top — force-rm makes that safe — so no separate "resume offset" exists to
   * drift from reality, and no orphan directory is left behind after a crash.
   */
  recover(): void {
    const repo = this.repo;
    if (!repo) return;
    const unfinished = repo.listUnfinished();
    if (unfinished.length === 0) return;
    log.info(`Resuming ${unfinished.length} unfinished deletion job(s)`);
    for (const job of unfinished) this.queue.push(job.id);
    this.kick();
  }

  /** Wait until the drain loop is idle. Test/hook only — production never awaits this. */
  async whenIdle(): Promise<void> {
    while (this.draining) await defaultYield();
  }

  private kick(): void {
    if (this.draining) return;
    this.draining = true;
    void this.drainLoop()
      .catch(err => log.error('Deletion drain loop crashed', { error: String(err) }))
      .finally(() => {
        this.draining = false;
        // A job enqueued while we were finishing the last one must not sit idle.
        if (this.queue.length > 0) this.kick();
      });
  }

  private async drainLoop(): Promise<void> {
    const seen = new Set<string>();
    for (;;) {
      const next = this.queue.shift();
      let jobId = next;
      if (!jobId) {
        // Queue drained — pick up anything unfinished the repo still knows about
        // (e.g. rows created by a previous process that recover() has not seen).
        const unfinished = this.repo?.listUnfinished() ?? [];
        jobId = unfinished.find(j => !seen.has(j.id))?.id;
        if (!jobId) return;
      }
      if (seen.has(jobId)) {
        if (this.queue.length === 0) return;
        continue;
      }
      seen.add(jobId);
      await this.runJob(jobId);
    }
  }

  private async runJob(id: string): Promise<void> {
    const repo = this.repo;
    if (!repo) return;
    const job = repo.findById(id);
    if (!job) return;
    if (!repo.markRunning(id)) {
      // Someone else owns it (or it already reached a terminal state).
      return;
    }

    const errors: string[] = [];

    // Runtime teardown first: stopping the agent releases MCP sessions, browser
    // and terminal scopes — cheap in-memory work, but must not wait for 2M files.
    for (const agentId of job.agentIds) {
      try {
        await this.removeAgentRuntime(agentId);
      } catch (err) {
        errors.push(`runtime ${agentId}: ${String(err)}`);
        log.warn('Deletion: agent runtime teardown failed', { jobId: id, agentId, error: String(err) });
      }
      await this.yieldToLoop();
    }

    for (const path of job.paths) {
      try {
        await this.removePath(path);
      } catch (err) {
        errors.push(`${path}: ${String(err)}`);
        log.warn('Deletion: path removal failed', { jobId: id, path, error: String(err) });
      }
      await this.yieldToLoop();
    }

    if (errors.length > 0) {
      repo.markFailed(id, errors.join('; '));
      log.warn('Deletion job finished with errors', { jobId: id, attempts: job.attempts + 1, errors: errors.length });
    } else {
      repo.markDone(id);
      log.info('Deletion job done', { jobId: id, kind: job.kind, paths: job.paths.length, agents: job.agentIds.length });
    }
  }
}
