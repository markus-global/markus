/**
 * Pure helpers for async deletion jobs. These encode the contract rules that used to
 * live (implicitly) in components — see lib/deletionJobs.ts for the backend shapes.
 */
import { describe, expect, it } from 'vitest';
import {
  DELETION_POLL_BASE_MS,
  DELETION_POLL_MAX_MS,
  extraLabelCount,
  isLeaseExpired,
  isTerminal,
  jobTitle,
  mayRemoveOptimistically,
  nextPollDelayMs,
  optimisticJobRow,
  rowPhase,
} from './deletionJobs.ts';

describe('deletionJobs / polling backoff', () => {
  it('starts at 1.2s and grows by 1.5x, capped at 10s', () => {
    expect(nextPollDelayMs(0)).toBe(DELETION_POLL_BASE_MS);
    expect(nextPollDelayMs(1)).toBe(1800);
    expect(nextPollDelayMs(2)).toBe(2700);
    expect(nextPollDelayMs(3)).toBe(4050);
    // Growth stops at the cap and never exceeds it.
    for (const streak of [6, 10, 50, 1000]) {
      expect(nextPollDelayMs(streak)).toBe(DELETION_POLL_MAX_MS);
    }
  });

  it('treats negative streaks as zero (never returns NaN/negative delays)', () => {
    expect(nextPollDelayMs(-5)).toBe(DELETION_POLL_BASE_MS);
  });
});

describe('deletionJobs / terminal states', () => {
  it('only done and failed are terminal — pending/running must keep polling', () => {
    expect(isTerminal('done')).toBe(true);
    expect(isTerminal('failed')).toBe(true);
    expect(isTerminal('pending')).toBe(false);
    expect(isTerminal('running')).toBe(false);
  });
});

describe('deletionJobs / row phase', () => {
  const now = Date.parse('2026-12-08T10:00:00.000Z');

  it('pending renders as queued', () => {
    expect(rowPhase({ status: 'pending', leaseUntil: null }, now)).toBe('queued');
  });

  it('running with a live lease renders as running', () => {
    expect(rowPhase({ status: 'running', leaseUntil: '2026-12-08T10:01:30.000Z' }, now)).toBe('running');
  });

  it('running with an expired lease renders as recovering — no retry offered', () => {
    expect(rowPhase({ status: 'running', leaseUntil: '2026-12-08T09:59:00.000Z' }, now)).toBe('recovering');
    expect(isLeaseExpired({ status: 'running', leaseUntil: '2026-12-08T09:59:00.000Z' }, now)).toBe(true);
  });

  it('failed renders as failed', () => {
    expect(rowPhase({ status: 'failed', leaseUntil: null }, now)).toBe('failed');
  });

  it('a missing/invalid lease never reads as expired', () => {
    expect(isLeaseExpired({ status: 'running', leaseUntil: null }, now)).toBe(false);
    expect(isLeaseExpired({ status: 'running', leaseUntil: 'not-a-date' }, now)).toBe(false);
    // pending/done jobs have no lease semantics even if the column is set
    expect(isLeaseExpired({ status: 'pending', leaseUntil: '2020-01-01T00:00:00.000Z' }, now)).toBe(false);
  });
});

describe('deletionJobs / labels', () => {
  it('prefers the write-once label snapshot', () => {
    expect(jobTitle({ labels: ['Data Team'], teamId: 'team_1', agentIds: ['a1'], id: 'job_1' })).toBe('Data Team');
  });

  it('falls back to teamId, then agentId, then the job id when labels are empty', () => {
    expect(jobTitle({ labels: [], teamId: 'team_1', agentIds: ['a1'], id: 'job_1' })).toBe('team_1');
    expect(jobTitle({ labels: [], teamId: null, agentIds: ['a1'], id: 'job_1' })).toBe('a1');
    expect(jobTitle({ labels: [], teamId: null, agentIds: [], id: 'job_1' })).toBe('job_1');
  });

  it('ignores blank labels and reports the extra count', () => {
    expect(jobTitle({ labels: ['  ', 'Named'], teamId: null, agentIds: [], id: 'j' })).toBe('Named');
    expect(extraLabelCount({ labels: ['a', 'b', 'c'] })).toBe(2);
    expect(extraLabelCount({ labels: ['a'] })).toBe(0);
    expect(extraLabelCount({ labels: [] })).toBe(0);
  });
});

describe('deletionJobs / optimistic removal', () => {
  it('team and agent rows may leave the list on 202; skills may not (disk scan would resurrect them)', () => {
    expect(mayRemoveOptimistically('team')).toBe(true);
    expect(mayRemoveOptimistically('agent')).toBe(true);
    expect(mayRemoveOptimistically('skill')).toBe(false);
  });
});

describe('deletionJobs / optimistic row', () => {
  it('builds a pending row carrying the labels snapshot', () => {
    const row = optimisticJobRow({
      jobId: 'job_1',
      kind: 'team',
      labels: ['Data Team'],
      teamId: 'team_1',
      now: '2026-12-08T10:00:00.000Z',
    });
    expect(row).toMatchObject({
      id: 'job_1',
      kind: 'team',
      status: 'pending',
      labels: ['Data Team'],
      teamId: 'team_1',
      attempts: 0,
      createdAt: '2026-12-08T10:00:00.000Z',
    });
  });
});
