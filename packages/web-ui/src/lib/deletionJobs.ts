/**
 * Async deletion jobs — shared wire types and pure helpers.
 *
 * Backend contract — verified against the producer source (routes/skills.ts and
 * api-server.ts on the wrap-up branch `task/tsk_4c138b4cc68d0cae31674c22`), not
 * against the client declaration:
 *   DELETE /api/teams/:id                       → 202 { deleted, purgedFiles?, jobId: string|null, status?: 'pending' }
 *   DELETE /api/agents/:id?purgeFiles=true      → 202 { deleted, purgedFiles: true, jobId: string|null, status?: 'pending' }
 *   DELETE /api/agents/:id                      → 200 { deleted, purgedFiles: false }  (memory/DB only, no file work)
 *   POST /builder/artifacts/:type/:name/uninstall → 202 { uninstalled, type, name, jobId: string|null, removedAgents[], removedTeamId? }
 *   DELETE /api/skills/installed/:name          → 202 { deleted, name, jobId: string|null, removedFromAgents[] }
 *   GET    /api/deletion-jobs/:id               → 200 { job } | 404
 *   GET    /api/deletion-jobs?status=a,b&limit  → 200 { jobs }  (DESC by created_at, org-scoped server-side)
 *   POST   /api/deletion-jobs/:id/retry         → 202 { job, status: 'pending' } | 409 DELETION_JOB_NOT_FAILED
 *
 * Contract rules this module encodes (do not duplicate them in components):
 *  - 202 is the only signal that starts a tracked row. `jobId === null` means the
 *    work finished synchronously inside the request — nothing to poll, no row.
 *    `status` accompanies a non-null jobId only; a null job never says "pending".
 *  - team / agent rows may be removed from the list as soon as 202 arrives (the DB
 *    row is gone in the same transaction; other operations 404). A `skill` row may
 *    NOT: `GET /api/skills` re-scans well-known dirs on disk, so until the job is
 *    done the directory still exists and would resurrect the entry.
 *  - There is no lease, no heartbeat, no attempt counter and therefore no
 *    "recovering" state: the backend keeps exactly one drainer, so a `running` row
 *    is only ever a job that is actually being worked on. A dead process's rows are
 *    reclaimed to `pending` on boot and simply show up as `queued` again.
 */

export type DeletionJobKind = 'team' | 'agent' | 'skill';

export type DeletionJobStatus = 'pending' | 'running' | 'done' | 'failed';

export interface DeletionJob {
  id: string;
  orgId: string;
  kind: DeletionJobKind;
  status: DeletionJobStatus;
  teamId?: string | null;
  agentIds: string[];
  humanUserIds: string[];
  paths: string[];
  /** Write-once snapshot of human-readable names taken at enqueue time. May be empty. */
  labels: string[];
  error?: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
}

/** Shape every delete endpoint returns once the request is accepted (2xx). */
export interface DeletionAccepted {
  deleted?: boolean;
  uninstalled?: boolean;
  purgedFiles?: boolean;
  jobId: string | null;
  status?: 'pending';
}

export interface DeletionJobsListResponse {
  jobs: DeletionJob[];
}

export interface DeletionJobResponse {
  job: DeletionJob;
}

/** Base polling delay (ms) — see contract: start at 1.2s, back off to 10s. */
export const DELETION_POLL_BASE_MS = 1200;
/** Upper bound for the backoff (ms). */
export const DELETION_POLL_MAX_MS = 10_000;

/**
 * Exponential backoff for the job poller: 1.2s, 1.8s, 2.7s … capped at 10s.
 * `streak` is the number of consecutive poll ticks that found the job still live.
 */
export function nextPollDelayMs(streak: number): number {
  const safe = Math.max(0, Math.floor(streak));
  return Math.min(DELETION_POLL_MAX_MS, Math.round(DELETION_POLL_BASE_MS * Math.pow(1.5, safe)));
}

export function isTerminal(status: DeletionJobStatus): boolean {
  return status === 'done' || status === 'failed';
}

/**
 * The three states the UI can render. There is no `recovering`: without a lease the
 * backend cannot have a "crashed but not yet reclaimed" state — a running row is
 * genuinely running, and a dead process's rows are reset to `pending` on boot.
 */
export type DeletionRowPhase = 'queued' | 'running' | 'failed';

export function rowPhase(job: Pick<DeletionJob, 'status'>): DeletionRowPhase {
  if (job.status === 'failed') return 'failed';
  if (job.status === 'pending') return 'queued';
  if (job.status === 'running') return 'running';
  // `done` rows are dropped before render; treating them as queued keeps the
  // union total without inventing a fifth visual state.
  return 'queued';
}

/** Human label for a row: write-once snapshot first, then ids, then the job id. */
export function jobTitle(job: Pick<DeletionJob, 'labels' | 'teamId' | 'agentIds' | 'id'>): string {
  const label = job.labels.find(l => l && l.trim());
  if (label) return label;
  if (job.teamId) return job.teamId;
  const agent = job.agentIds.find(a => a);
  if (agent) return agent;
  return job.id;
}

/** Number of additional labels beyond the one shown in the title. */
export function extraLabelCount(job: Pick<DeletionJob, 'labels'>): number {
  return Math.max(0, job.labels.filter(l => l && l.trim()).length - 1);
}

/**
 * Whether the referenced row may leave the list immediately on 202.
 * Skills must wait for `done`: the skills list is derived from a live fs scan.
 */
export function mayRemoveOptimistically(kind: DeletionJobKind): boolean {
  return kind !== 'skill';
}

/**
 * Find the server-side job that refers to a given artifact / skill name AND kind.
 *
 * Only needed on the degradation path (a backend that reports `jobId: null`): the
 * normal 202 now carries the jobId, so callers bind directly. When they do fall back
 * to the list, matching must be kind-scoped: a skill and a team can share a name, and
 * a bare label match would bind the wrong row (e.g. a skill row onto a team uninstall).
 */
export function matchJobForLabel(
  jobs: DeletionJob[],
  name: string,
  expectedKind: DeletionJobKind,
): DeletionJob | undefined {
  if (!name) return undefined;
  const suffix = `/${name}`;
  return jobs.find(job =>
    job.kind === expectedKind &&
    (job.labels.some(l => l === name) ||
      job.paths.some(p => p === name || p.endsWith(suffix))),
  );
}

/** Poll statuses that represent unfinished work (used by the recovery list call). */
export const UNFINISHED_STATUSES: ReadonlyArray<DeletionJobStatus> = ['pending', 'running', 'failed'];

/** Build the optimistic row inserted right after a 202 arrives. */
export function optimisticJobRow(params: {
  jobId: string;
  kind: DeletionJobKind;
  labels: string[];
  teamId?: string | null;
  agentIds?: string[];
  paths?: string[];
  now?: string;
}): DeletionJob {
  const now = params.now ?? new Date().toISOString();
  return {
    id: params.jobId,
    orgId: 'default',
    kind: params.kind,
    status: 'pending',
    teamId: params.teamId ?? null,
    agentIds: params.agentIds ?? [],
    humanUserIds: [],
    paths: params.paths ?? [],
    labels: params.labels,
    error: null,
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    finishedAt: null,
  };
}
