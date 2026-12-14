/**
 * Single owner of "deletion jobs this UI is watching".
 *
 * Why a module-level store instead of per-component state: the same job must stay
 * visible across a navigation (delete from the team profile → land on the team list).
 * Two components each polling their own copy would be a second source of truth and a
 * second poller. Here there is exactly one row set, one poller and one backoff clock;
 * components subscribe through `useDeletionJobs`.
 *
 * Contract summary (see lib/deletionJobs.ts for the wire shapes):
 *  - Only a 202 with a non-null jobId creates a row.
 *  - Poll with per-job GET (jobs are few); 1.2s → 10s backoff; stop on terminal.
 *  - Page hidden ⇒ polls are paused (nothing is painted anyway); visible ⇒ immediate poll.
 *  - 404 on GET ⇒ the job was pruned server-side → drop the row.
 *  - done ⇒ drop the row and notify (skill lists must re-read from disk).
 *  - failed is permanent until an explicit retry; retry 409 (not failed) re-reads the
 *    job and renders the truth instead of blindly flipping the row back to pending.
 */
import { api, ApiError } from '../api.ts';
import {
  type DeletionJob,
  type DeletionJobKind,
  UNFINISHED_STATUSES,
  isTerminal,
  nextPollDelayMs,
  optimisticJobRow,
} from './deletionJobs.ts';

export interface DeletionJobsClient {
  list: (opts?: { statuses?: string[]; limit?: number }) => Promise<{ jobs: DeletionJob[] }>;
  get: (id: string) => Promise<{ job: DeletionJob }>;
  retry: (id: string) => Promise<{ job: DeletionJob; status: 'pending' }>;
}

export interface TrackDeletionJobParams {
  jobId: string | null;
  kind: DeletionJobKind;
  labels: string[];
  teamId?: string | null;
  agentIds?: string[];
  paths?: string[];
}

export interface DeletionJobStoreOptions {
  client?: DeletionJobsClient;
  /** Fired once per transition into a terminal state (done or failed). */
  onTerminal?: (job: DeletionJob) => void;
  /** Injectable for tests. Defaults to `document.hidden`. */
  isHidden?: () => boolean;
  now?: () => number;
}

type Listener = () => void;

export class DeletionJobStore {
  private rows = new Map<string, DeletionJob>();
  private listeners = new Set<Listener>();
  private terminalListeners = new Set<(job: DeletionJob) => void>();
  private snapshot: DeletionJob[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private streak = 0;
  private inFlight = false;
  private recovered = false;
  private visibilityAttached = false;

  private readonly client: DeletionJobsClient;
  private readonly onTerminal?: (job: DeletionJob) => void;
  private readonly isHidden: () => boolean;

  constructor(opts?: DeletionJobStoreOptions) {
    this.client = opts?.client ?? api.deletionJobs;
    this.onTerminal = opts?.onTerminal;
    this.isHidden = opts?.isHidden ?? (() => typeof document !== 'undefined' && document.hidden);
  }

  // ── Read side ─────────────────────────────────────────────────────────────

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    this.attachVisibility();
    if (!this.recovered) {
      this.recovered = true;
      void this.recover();
    }
    if (this.hasLiveRows()) this.schedule(0);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.stopTimer();
        this.detachVisibility();
      }
    };
  };

  getSnapshot = (): DeletionJob[] => this.snapshot;

  getRow = (id: string): DeletionJob | undefined => this.rows.get(id);

  /**
   * Subscribe to terminal transitions only (used by pages that need to re-read a
   * list whose truth lives elsewhere, e.g. the skills list comes from a disk scan).
   */
  subscribeTerminal(listener: (job: DeletionJob) => void): () => void {
    this.terminalListeners.add(listener);
    return () => { this.terminalListeners.delete(listener); };
  }

  // ── Write side ────────────────────────────────────────────────────────────

  /** Register a 202 response. `jobId === null` means the work is already done → no row. */
  trackResponse(params: TrackDeletionJobParams): DeletionJob | null {
    if (!params.jobId) return null;
    const row = optimisticJobRow({
      jobId: params.jobId,
      kind: params.kind,
      labels: params.labels,
      teamId: params.teamId,
      agentIds: params.agentIds,
      paths: params.paths,
      now: this.nowIso(),
    });
    this.rows.set(row.id, row);
    this.emit();
    this.streak = 0;
    this.schedule(0);
    return row;
  }

  /** Explicit retry of a failed job (the only server-side exit from `failed`). */
  async retry(id: string): Promise<DeletionJob | null> {
    const existing = this.rows.get(id);
    try {
      const { job } = await this.client.retry(id);
      this.merge(job);
      this.streak = 0;
      if (this.hasLiveRows()) this.schedule(0);
      return job;
    } catch (err) {
      const status = err instanceof ApiError ? err.status : undefined;
      if (status === 409 || status === 404) {
        // 409 can also mean "it is already done" — never blindly flip back to pending.
        try {
          const { job } = await this.client.get(id);
          this.merge(job);
          return job;
        } catch (inner) {
          if (inner instanceof ApiError && inner.status === 404) {
            this.drop(id);
            return null;
          }
          throw inner;
        }
      }
      if (existing) this.rows.set(id, existing);
      throw err;
    }
  }

  /** Hide a failed row locally. Server state is untouched (it stays `failed` for operators). */
  dismiss(id: string): void {
    this.drop(id);
  }

  /**
   * Re-read the unfinished jobs from the server and merge them into the row set.
   *
   * Re-entrant on purpose: the first subscription already runs it once, but a mutation
   * that cannot report its own jobId (builder artifact uninstall) needs a *second*
   * chance to pick the row up. Still the store that writes — callers only read back.
   */
  async refreshFromServer(): Promise<DeletionJob[]> {
    const merged: DeletionJob[] = [];
    try {
      const { jobs } = await this.client.list({ statuses: [...UNFINISHED_STATUSES], limit: 50 });
      for (const job of jobs) {
        this.merge(job, { notify: false });
        merged.push(job);
      }
      if (this.hasLiveRows()) { this.streak = 0; this.schedule(0); }
    } catch {
      // Best-effort: a failed list call must not break the page.
    }
    return merged;
  }

  /** One-shot reconciliation with the server (also the "restart resume" view). */
  async recover(): Promise<void> {
    await this.refreshFromServer();
  }

  /** Stop polling and forget every row (tests / logout). */
  reset(): void {
    this.stopTimer();
    this.rows.clear();
    this.streak = 0;
    this.emit();
  }

  // ── Internals ────────────────────────────────────────────────────────────

  private nowIso(): string {
    return new Date().toISOString();
  }

  private hasLiveRows(): boolean {
    for (const row of this.rows.values()) if (!isTerminal(row.status)) return true;
    return false;
  }

  private merge(job: DeletionJob, opts?: { notify?: boolean }): void {
    const prev = this.rows.get(job.id);
    // Labels are a write-once snapshot taken at enqueue; keep the local copy when the
    // server response omits them (e.g. a partial payload) so the row never loses its name.
    const labels = job.labels?.length ? job.labels : prev?.labels ?? [];
    const merged: DeletionJob = { ...job, labels };

    if (merged.status === 'done') {
      this.rows.delete(merged.id);
      this.emit();
      if (opts?.notify !== false) this.notifyTerminal(merged);
      return;
    }
    this.rows.set(merged.id, merged);
    this.emit();
    if (merged.status === 'failed' && opts?.notify !== false) this.notifyTerminal(merged);
  }

  private drop(id: string): void {
    if (!this.rows.delete(id)) return;
    this.emit();
  }

  private notifyTerminal(job: DeletionJob): void {
    this.onTerminal?.(job);
    for (const listener of this.terminalListeners) listener(job);
  }

  private emit(): void {
    const next = [...this.rows.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  private attachVisibility(): void {
    if (this.visibilityAttached) return;
    if (typeof document === 'undefined') return;
    this.visibilityAttached = true;
    document.addEventListener('visibilitychange', this.onVisibilityChange);
  }

  private detachVisibility(): void {
    if (!this.visibilityAttached) return;
    if (typeof document === 'undefined') return;
    this.visibilityAttached = false;
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
  }

  private onVisibilityChange = (): void => {
    if (this.isHidden()) {
      this.stopTimer();
      return;
    }
    if (this.hasLiveRows()) { this.streak = 0; this.schedule(0); }
  };

  private stopTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(delay: number): void {
    if (this.listeners.size === 0) return;
    if (this.isHidden()) return;
    this.stopTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, delay);
  }

  private async tick(): Promise<void> {
    if (this.inFlight) return;
    const ids = [...this.rows.values()].filter(r => !isTerminal(r.status)).map(r => r.id);
    if (ids.length === 0) { this.streak = 0; return; }
    if (this.isHidden()) return;
    this.inFlight = true;
    try {
      await Promise.all(ids.map(async id => {
        try {
          const { job } = await this.client.get(id);
          this.merge(job);
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) this.drop(id);
          // Transport / 5xx: keep the row, the next tick retries.
        }
      }));
    } finally {
      this.inFlight = false;
    }
    if (this.hasLiveRows()) {
      this.streak += 1;
      this.schedule(nextPollDelayMs(this.streak));
    } else {
      this.streak = 0;
    }
  }
}

/** Shared instance used by the app. Tests construct their own store instead. */
export const deletionJobStore = new DeletionJobStore();
