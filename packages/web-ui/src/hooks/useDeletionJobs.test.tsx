/**
 * Hook wiring guard: components read the store through `useDeletionJobs`, and the
 * kind filter must actually hide rows of other kinds (the team sidebar must not show
 * a skill deletion, the builder page shows everything).
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { useDeletionJobs } from './useDeletionJobs.ts';
import { DeletionJobStore, type DeletionJobsClient } from '../lib/deletionJobStore.ts';
import type { DeletionJob } from '../lib/deletionJobs.ts';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  // api.ts imports the real i18n instance, which calls `.use(initReactI18next)` at module load.
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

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
    createdAt: '2026-12-08T10:00:00.000Z',
    updatedAt: '2026-12-08T10:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    ...partial,
    id: partial.id,
  };
}

function makeClient(): DeletionJobsClient {
  return {
    list: vi.fn(async () => ({ jobs: [] as DeletionJob[] })),
    get: vi.fn(async (id: string) => ({
      job: makeJob({
        id,
        // The server payload is authoritative for every field — echo the right kind
        // so the filter assertion below is about the hook, not the fake.
        kind: id === 'job_s' ? 'skill' : 'team',
        status: 'running',
      }),
    })),
    retry: vi.fn(async (id: string) => ({ job: makeJob({ id, status: 'pending' }), status: 'pending' as const })),
  };
}

function Probe({ store, kinds }: { store: DeletionJobStore; kinds?: Array<'team' | 'agent' | 'skill'> }) {
  const { jobs } = useDeletionJobs(kinds ? { kinds } : undefined, store);
  return (
    <ul data-testid="probe">
      {jobs.map(j => (
        <li key={j.id} data-probe-id={j.id} data-probe-status={j.status} data-probe-kind={j.kind} />
      ))}
    </ul>
  );
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('useDeletionJobs', () => {
  it('exposes rows tracked after a 202 and advances their status on poll', async () => {
    const store = new DeletionJobStore({ client: makeClient(), isHidden: () => false });
    render(<Probe store={store} />);

    await act(async () => {
      store.trackResponse({ jobId: 'job_1', kind: 'team', labels: ['Data Team'] });
      await vi.advanceTimersByTimeAsync(0);
    });

    const row = screen.getByTestId('probe').querySelector('[data-probe-id="job_1"]')!;
    expect(row.getAttribute('data-probe-status')).toBe('running');
  });

  it('filters by kind so a page only renders the jobs it owns', async () => {
    const store = new DeletionJobStore({ client: makeClient(), isHidden: () => false });
    render(<Probe store={store} kinds={['team']} />);

    await act(async () => {
      store.trackResponse({ jobId: 'job_t', kind: 'team', labels: ['T'] });
      store.trackResponse({ jobId: 'job_s', kind: 'skill', labels: ['S'] });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(document.querySelector('[data-probe-id="job_t"]')).toBeTruthy();
    expect(document.querySelector('[data-probe-id="job_s"]')).toBeNull();
  });
});
