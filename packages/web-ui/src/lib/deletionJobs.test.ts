/**
 * Pure helpers for async deletion jobs. These encode the contract rules that used to
 * live (implicitly) in components — see lib/deletionJobs.ts for the backend shapes.
 *
 * Two kinds of guard live here:
 *  1. behavior of the pure helpers (backoff, phases, labels, kind-scoped binding);
 *  2. source invariants that component tests cannot see — that the fields and states
 *     the backend stopped sending (`deletedFs`, lease, `attempts`, `recovering`) are
 *     gone from this module and from the wire types, so they cannot creep back.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DELETION_POLL_BASE_MS,
  DELETION_POLL_MAX_MS,
  extraLabelCount,
  isTerminal,
  jobTitle,
  matchJobForLabel,
  mayRemoveOptimistically,
  nextPollDelayMs,
  optimisticJobRow,
  rowPhase,
  type DeletionJob,
} from './deletionJobs.ts';

const srcOf = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');

function job(partial: Partial<DeletionJob> & { id: string }): DeletionJob {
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
  it('pending renders as queued', () => {
    expect(rowPhase({ status: 'pending' })).toBe('queued');
  });

  it('running renders as running (there is no lease anymore, so no recovering state)', () => {
    expect(rowPhase({ status: 'running' })).toBe('running');
  });

  it('failed renders as failed', () => {
    expect(rowPhase({ status: 'failed' })).toBe('failed');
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
  it('builds a pending row carrying the labels snapshot (no attempts / lease fields)', () => {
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
      createdAt: '2026-12-08T10:00:00.000Z',
    });
    // The backend dropped these columns; the optimistic row must not invent them.
    expect(row).not.toHaveProperty('attempts');
    expect(row).not.toHaveProperty('leaseUntil');
  });
});

describe('deletionJobs / matchJobForLabel is kind-scoped', () => {
  it('binds a job of the expected kind by its label snapshot', () => {
    const jobs = [job({ id: 'j1', kind: 'skill', labels: ['shared-name'], paths: ['/x/skills/shared-name'] })];
    expect(matchJobForLabel(jobs, 'shared-name', 'skill')?.id).toBe('j1');
  });

  it('does not bind a same-named job of a different kind', () => {
    // A skill and a team share the name: matching only on the label would bind the
    // wrong row (a team uninstall would render a skill's deletion). Must stay undefined.
    const jobs = [job({ id: 'skill_job', kind: 'skill', labels: ['acme'], paths: ['/x/skills/acme'] })];
    expect(matchJobForLabel(jobs, 'acme', 'team')).toBeUndefined();
  });

  it('binds the correct job when both kinds share the name', () => {
    const jobs = [
      job({ id: 'skill_job', kind: 'skill', labels: ['acme'] }),
      job({ id: 'team_job', kind: 'team', labels: ['acme'] }),
    ];
    expect(matchJobForLabel(jobs, 'acme', 'team')?.id).toBe('team_job');
    expect(matchJobForLabel(jobs, 'acme', 'skill')?.id).toBe('skill_job');
  });
});

describe('deletionJobs / source invariants (must not come back)', () => {
  it('api.ts declares no `deletedFs` field — the backend stopped sending it', () => {
    // Old code typed `skills.uninstall` with a `deletedFs` field the producer never
    // returned; keeping that declaration is a lie the caller would trust. Match the
    // type-field shape (not the word inside this file's own explanatory comments).
    expect(srcOf('../api.ts')).not.toMatch(/deletedFs\s*[?:]/);
  });

  it('the lease/recovering state machine is gone — the backend has no lease', () => {
    const jobsSrc = srcOf('./deletionJobs.ts');
    // Match CODE shapes, not prose: this file deliberately documents why these are
    // gone, so a bare word match would fail on its own explanatory comments.
    expect(jobsSrc).not.toMatch(/export function isLeaseExpired/);
    expect(jobsSrc).not.toMatch(/'recovering'/);
    expect(jobsSrc).not.toMatch(/leaseUntil\s*[?:]/);
    // `attempts` was a retry counter with no consumer; the column and field are gone.
    expect(jobsSrc).not.toMatch(/\battempts\s*[?:]/);
  });
});
