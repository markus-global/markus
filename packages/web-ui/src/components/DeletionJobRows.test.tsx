/**
 * Rendering guards for the deletion-job rows.
 *
 * The assertions go through `data-deletion-*` attributes on purpose: they pin the
 * *user-visible state machine* (queued / running / recovering / failed + retry entry),
 * not internal implementation details. The retry button must never show for a job the
 * backend is going to re-run by itself (recovering) — clicking it would 409.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { DeletionJobRows } from './DeletionJobRows.tsx';
import type { DeletionJob } from '../lib/deletionJobs.ts';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { count?: number }) =>
      opts?.count !== undefined ? `${key}#${opts.count}` : key,
  }),
}));

function job(partial: Partial<DeletionJob> & { id: string }): DeletionJob {
  return {
    orgId: 'default',
    kind: 'team',
    status: 'pending',
    teamId: null,
    agentIds: [],
    humanUserIds: [],
    paths: [],
    labels: ['Data Team'],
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

const NOW = Date.parse('2026-12-08T10:00:00.000Z');

describe('DeletionJobRows', () => {
  it('renders nothing when there are no jobs', () => {
    const { container } = render(<DeletionJobRows jobs={[]} onRetry={() => {}} onDismiss={() => {}} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders a pending job as "cleaning" and shows its label snapshot', () => {
    render(<DeletionJobRows jobs={[job({ id: 'job_1' })]} onRetry={() => {}} onDismiss={() => {}} nowMs={NOW} />);
    const row = screen.getByTestId('deletion-jobs').querySelector('[data-deletion-job="job_1"]');
    expect(row).toBeTruthy();
    expect(row!.getAttribute('data-deletion-phase')).toBe('queued');
    expect(row!.textContent).toContain('Data Team');
    // No retry entry while the job is still progressing.
    expect(row!.querySelector('[data-deletion-retry]')).toBeNull();
  });

  it('marks a running job with a live lease as running (still no retry)', () => {
    render(
      <DeletionJobRows
        jobs={[job({ id: 'job_1', status: 'running', leaseUntil: '2999-01-01T00:00:00.000Z' })]}
        onRetry={() => {}}
        onDismiss={() => {}}
        nowMs={NOW}
      />,
    );
    const row = document.querySelector('[data-deletion-job="job_1"]')!;
    expect(row.getAttribute('data-deletion-phase')).toBe('running');
    expect(row.querySelector('[data-deletion-retry]')).toBeNull();
  });

  it('renders a crashed job (expired lease) as recovering and deliberately offers no retry', () => {
    render(
      <DeletionJobRows
        jobs={[job({ id: 'job_1', status: 'running', leaseUntil: '2026-12-08T09:00:00.000Z' })]}
        onRetry={() => {}}
        onDismiss={() => {}}
        nowMs={NOW}
      />,
    );
    const row = document.querySelector('[data-deletion-job="job_1"]')!;
    expect(row.getAttribute('data-deletion-phase')).toBe('recovering');
    expect(row.textContent).toContain('deletionJobs.recovering');
    expect(row.querySelector('[data-deletion-retry]')).toBeNull();
  });

  it('renders a failed job with its reason and working retry / dismiss entries', () => {
    const onRetry = vi.fn();
    const onDismiss = vi.fn();
    render(
      <DeletionJobRows
        jobs={[job({ id: 'job_1', status: 'failed', error: 'EBUSY: resource busy', attempts: 3 })]}
        onRetry={onRetry}
        onDismiss={onDismiss}
        nowMs={NOW}
      />,
    );
    const row = document.querySelector('[data-deletion-job="job_1"]')!;
    expect(row.getAttribute('data-deletion-phase')).toBe('failed');
    expect(row.querySelector('[data-deletion-error]')!.textContent).toContain('EBUSY');

    fireEvent.click(row.querySelector('[data-deletion-retry]')!);
    expect(onRetry).toHaveBeenCalledWith('job_1');

    fireEvent.click(row.querySelector('[data-deletion-dismiss]')!);
    expect(onDismiss).toHaveBeenCalledWith('job_1');
  });

  it('shows extra labels as +N instead of dropping names', () => {
    render(
      <DeletionJobRows
        jobs={[job({ id: 'job_1', labels: ['Data Team', 'agent-a', 'agent-b'] })]}
        onRetry={() => {}}
        onDismiss={() => {}}
        nowMs={NOW}
      />,
    );
    const row = document.querySelector('[data-deletion-job="job_1"]')!;
    expect(row.querySelector('[data-deletion-extra]')!.textContent).toContain('2');
  });

  it('marks the kind so team / agent / skill rows are distinguishable', () => {
    render(
      <DeletionJobRows
        jobs={[
          job({ id: 'job_t', kind: 'team' }),
          job({ id: 'job_s', kind: 'skill', labels: ['skill-x'] }),
        ]}
        onRetry={() => {}}
        onDismiss={() => {}}
        nowMs={NOW}
      />,
    );
    expect(document.querySelector('[data-deletion-job="job_t"]')!.getAttribute('data-deletion-kind')).toBe('team');
    expect(document.querySelector('[data-deletion-job="job_s"]')!.getAttribute('data-deletion-kind')).toBe('skill');
  });
});
