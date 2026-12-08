/**
 * Async deletion jobs — shared wire types and pure helpers.
 *
 * Backend contract (packages/org-manager/src/api-server.ts, PR #534):
 *   DELETE /api/teams/:id                       → 202 { deleted, purgedFiles, jobId: string|null, status: 'pending' }
 *   DELETE /api/agents/:id?purgeFiles=true      → 202 { deleted, purgedFiles: true, jobId, status: 'pending' }
 *   DELETE /api/agents/:id                      → 200 { deleted, purgedFiles: false }  (memory/DB only, no file work)
 *   DELETE /builder/artifacts/:type/:name/uninstall → 202 { uninstalled, type, name, jobId|null, status: 'pending', removedAgents?, removedTeamId? }
 *   DELETE /api/skills/installed/:name          → 202 { deleted, kind: 'skill', name, jobId|null, status: 'pending', removedFromAgents[] }
 *   GET    /api/deletion-jobs/:id               → 200 { job } | 404
 *   GET    /api/deletion-jobs?status=a,b&limit  → 200 { jobs }  (DESC by created_at, org-scoped server-side)
 *   POST   /api/deletion-jobs/:id/retry         → 202 { job, status: 'pending' } | 409 DELETION_JOB_NOT_FAILED
 *
 * Contract rules this module encodes (do not duplicate them in components):
 *  - 202 is the only signal that starts a tracked row. `jobId === null` means the
 *    work finished synchronously inside the request — nothing to poll, no row.
 *  - team / agent rows may be removed from the list as soon as 202 arrives (the DB
 *    row is gone in the same transaction; other operations 404). A `skill` row may
 *    NOT: `GET /api/skills` re-scans well-known dirs on disk, so until the job is
 *    done the directory still exists and would resurrect the entry.
 *  - `running` with an expired lease = the process died; the backend reclaims and
 *    re-runs it. That is surfaced as "recovering" and must NOT offer a retry —
 *    `failed` (attempts >= 3) is the only state with a retry exit.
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
  attempts: number;
  leaseUntil?: string | null;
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

/** True when the backend runner is going to reclaim this job (dead process, live lease expired). */
export function isLeaseExpired(job: Pick<DeletionJob, 'status' | 'leaseUntil'>, nowMs: number): boolean {
  if (job.status !== 'running' || !job.leaseUntil) return false;
  const until = Date.parse(job.leaseUntil);
  return Number.isFinite(until) && until < nowMs;
}

/**
 * The four states the UI can render. `recovering` exists so the UI never offers a
 * retry for a job the backend is about to re-run by itself.
 */
export type DeletionRowPhase = 'queued' | 'running' | 'recovering' | 'failed';

export function rowPhase(job: Pick<DeletionJob, 'status' | 'leaseUntil'>, nowMs: number): DeletionRowPhase {
  if (job.status === 'failed') return 'failed';
  if (job.status === 'pending') return 'queued';
  if (job.status === 'running') return isLeaseExpired(job, nowMs) ? 'recovering' : 'running';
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
 * Find the server-side job that refers to a given artifact / skill name.
 *
 * Needed because `POST /api/builder/artifacts/:type/:name/uninstall` does NOT return
 * a jobId (routes/skills.ts answers `200 {uninstalled,type,name,removedAgents,removedTeamId}`
 * and drops the `requestPathDeletion()` return value) even though it does enqueue a
 * background directory delete for skills. So the only way to bind a tracked row is to
 * ask the job list and match on the write-once `labels` snapshot (falling back to the
 * paths, which carry the artifact directory name).
 */
export function matchJobForLabel(jobs: DeletionJob[], name: string): DeletionJob | undefined {
  if (!name) return undefined;
  const suffix = `/${name}`;
  return jobs.find(job =>
    job.labels.some(l => l === name) ||
    job.paths.some(p => p === name || p.endsWith(suffix)),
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
    attempts: 0,
    leaseUntil: null,
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    finishedAt: null,
  };
}
