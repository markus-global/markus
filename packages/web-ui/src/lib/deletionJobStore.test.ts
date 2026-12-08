/**
 * Behavioral guards for the deletion-job store — the single owner of tracked rows.
 *
 * Each case below corresponds to a failure mode that would otherwise be invisible in
 * production: a row that keeps polling after it is done (timers forever), a 404 that
 * leaves a zombie "cleaning…" row, a retry that flips a finished job back to pending,
 * or polling that keeps running while the tab is hidden.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { DeletionJobStore, type DeletionJobsClient } from './deletionJobStore.ts';
import { nextPollDelayMs, type DeletionJob } from './deletionJobs.ts';

function makeJob(partial: Partial<DeletionJob> & { id: string }): DeletionJob {
  return {
    orgId: 'default',
    kind: 'team',
    status: 'pending',
    teamId: null,
    agentIds: [],
    humanUserIds: [],
    paths: [],
    labels: [],
    error: null,
    attempts: 0,
    leaseUntil: null,
    createdAt: '2026-12-08T10:00:00.000Z',
    updatedAt: '2026-12-08T10:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    ...partial,
    id: partial.id,
  };
}

function makeClient(overrides?: Partial<DeletionJobsClient>): DeletionJobsClient {
  return {
    list: vi.fn(async () => ({ jobs: [] as DeletionJob[] })),
    get: vi.fn(async (id: string) => ({ job: makeJob({ id, status: 'pending' }) })),
    retry: vi.fn(async (id: string) => ({ job: makeJob({ id, status: 'pending' }), status: 'pending' as const })),
    ...overrides,
  };
}

let hidden = false;

function makeStore(client: DeletionJobsClient, onTerminal?: (j: DeletionJob) => void) {
  return new DeletionJobStore({ client, onTerminal, isHidden: () => hidden });
}

beforeEach(() => {
  hidden = false;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('DeletionJobStore / 202 tracking', () => {
  it('creates a pending row only when a jobId is present', () => {
    const client = makeClient();
    const store = makeStore(client);
    const unsubscribe = store.subscribe(() => {});

    expect(store.trackResponse({ jobId: null, kind: 'team', labels: ['x'] })).toBeNull();
    expect(store.getSnapshot()).toHaveLength(0);

    const row = store.trackResponse({ jobId: 'job_1', kind: 'team', labels: ['Data Team'], teamId: 't1' });
    expect(row?.status).toBe('pending');
    expect(store.getSnapshot()).toHaveLength(1);
    expect(store.getSnapshot()[0].labels).toEqual(['Data Team']);
    unsubscribe();
  });

  it('polls the job it just tracked (immediate first tick)', async () => {
    const client = makeClient({
      get: vi.fn(async (id: string) => ({ job: makeJob({ id, status: 'running', leaseUntil: '2999-01-01T00:00:00.000Z' }) })),
    });
    const store = makeStore(client);
    const unsubscribe = store.subscribe(() => {});

    store.trackResponse({ jobId: 'job_1', kind: 'team', labels: ['t'] });
    await vi.advanceTimersByTimeAsync(0);

    expect(client.get).toHaveBeenCalledWith('job_1');
    expect(store.getSnapshot()[0].status).toBe('running');
    unsubscribe();
  });
});

describe('DeletionJobStore / polling progress', () => {
  it('advances pending → running → done, then drops the row and notifies once', async () => {
    const responses = [
      makeJob({ id: 'job_1', status: 'running', leaseUntil: '2999-01-01T00:00:00.000Z' }),
      makeJob({ id: 'job_1', status: 'done', finishedAt: '2026-12-08T10:00:05.000Z' }),
    ];
    const get = vi.fn(async () => ({ job: responses.shift()! }));
    const client = makeClient({ get });
    const onTerminal = vi.fn();
    const store = makeStore(client, onTerminal);
    const unsubscribe = store.subscribe(() => {});

    store.trackResponse({ jobId: 'job_1', kind: 'team', labels: ['t'] });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot()[0].status).toBe('running');

    await vi.advanceTimersByTimeAsync(nextPollDelayMs(1));
    expect(store.getSnapshot()).toHaveLength(0);
    expect(onTerminal).toHaveBeenCalledTimes(1);
    expect(onTerminal.mock.calls[0][0].status).toBe('done');

    // Terminal → no further polls are scheduled.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(get).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('drops the row when the job has been pruned server-side (404)', async () => {
    const get = vi.fn(async (id: string) => { throw new ApiError('not found', 'NOT_FOUND', 404); });
    const client = makeClient({ get });
    const store = makeStore(client);
    const unsubscribe = store.subscribe(() => {});

    store.trackResponse({ jobId: 'job_1', kind: 'team', labels: ['t'] });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot()).toHaveLength(0);
    unsubscribe();
  });

  it('keeps the row on a transport error so the next tick can retry', async () => {
    let calls = 0;
    const get = vi.fn(async (id: string) => {
      calls += 1;
      if (calls === 1) throw new Error('network down');
      return { job: makeJob({ id, status: 'done' }) };
    });
    const client = makeClient({ get });
    const store = makeStore(client);
    const unsubscribe = store.subscribe(() => {});

    store.trackResponse({ jobId: 'job_1', kind: 'team', labels: ['t'] });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(nextPollDelayMs(1));
    expect(store.getSnapshot()).toHaveLength(0);
    unsubscribe();
  });

  it('pauses polling while the page is hidden and resumes on visibilitychange', async () => {
    hidden = true;
    const get = vi.fn(async (id: string) => ({ job: makeJob({ id, status: 'running', leaseUntil: '2999-01-01T00:00:00.000Z' }) }));
    const client = makeClient({ get });
    const store = makeStore(client);
    const unsubscribe = store.subscribe(() => {});

    store.trackResponse({ jobId: 'job_1', kind: 'team', labels: ['t'] });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(get).not.toHaveBeenCalled();

    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(get).toHaveBeenCalledWith('job_1');
    unsubscribe();
  });
});

describe('DeletionJobStore / failed jobs and retry', () => {
  it('keeps a failed row (with its error) instead of silently dropping it', async () => {
    const get = vi.fn(async (id: string) => ({ job: makeJob({ id, status: 'failed', error: 'EBUSY: resource busy', attempts: 3 }) }));
    const client = makeClient({ get });
    const onTerminal = vi.fn();
    const store = makeStore(client, onTerminal);
    const unsubscribe = store.subscribe(() => {});

    store.trackResponse({ jobId: 'job_1', kind: 'team', labels: ['t'] });
    await vi.advanceTimersByTimeAsync(0);

    const rows = store.getSnapshot();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('failed');
    expect(rows[0].error).toBe('EBUSY: resource busy');
    expect(onTerminal).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('retry re-uses the same job id and flips the row back to pending', async () => {
    const get = vi.fn(async (id: string) => ({ job: makeJob({ id, status: 'failed', error: 'boom', attempts: 3 }) }));
    const retry = vi.fn(async (id: string) => ({ job: makeJob({ id, status: 'pending', attempts: 0 }), status: 'pending' as const }));
    const client = makeClient({ get, retry });
    const store = makeStore(client);
    const unsubscribe = store.subscribe(() => {});

    store.trackResponse({ jobId: 'job_1', kind: 'team', labels: ['t'] });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot()[0].status).toBe('failed');

    await store.retry('job_1');
    expect(retry).toHaveBeenCalledWith('job_1');
    expect(store.getSnapshot()[0].status).toBe('pending');
    expect(store.getSnapshot()[0].attempts).toBe(0);
    unsubscribe();
  });

  it('retry 409 (job is not failed — e.g. already done) renders the server truth, not a blind pending', async () => {
    const get = vi.fn(async (id: string) => ({ job: makeJob({ id, status: 'failed', error: 'boom' }) }));
    const retry = vi.fn(async () => { throw new ApiError('DELETION_JOB_NOT_FAILED', 'DELETION_JOB_NOT_FAILED', 409); });
    const client = makeClient({ get, retry });
    const store = makeStore(client);
    const unsubscribe = store.subscribe(() => {});

    store.trackResponse({ jobId: 'job_1', kind: 'team', labels: ['t'] });
    await vi.advanceTimersByTimeAsync(0);

    // The 409 fallback re-reads the job, which by now reports done → row must disappear.
    get.mockImplementation(async (id: string) => ({ job: makeJob({ id, status: 'done' }) }));
    await store.retry('job_1');
    expect(store.getSnapshot()).toHaveLength(0);
    unsubscribe();
  });
});

describe('DeletionJobStore / recovery', () => {
  it('picks up unfinished jobs from the list endpoint (restart resume)', async () => {
    const list = vi.fn(async () => ({
      jobs: [
        makeJob({ id: 'job_a', kind: 'team', status: 'running', leaseUntil: '2999-01-01T00:00:00.000Z', labels: ['Team A'] }),
        makeJob({ id: 'job_b', kind: 'skill', status: 'failed', error: 'EACCES', attempts: 3, labels: ['skill-x'] }),
      ],
    }));
    const client = makeClient({ list });
    const store = makeStore(client);

    await store.recover();
    expect(list).toHaveBeenCalledWith({ statuses: ['pending', 'running', 'failed'], limit: 50 });
    expect(store.getSnapshot().map(j => j.id)).toEqual(['job_a', 'job_b']);
  });

  it('does not poll when there are no live rows', async () => {
    const client = makeClient();
    const store = makeStore(client);
    const unsubscribe = store.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.get).not.toHaveBeenCalled();
    unsubscribe();
  });
});
