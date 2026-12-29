import { describe, it, expect } from 'vitest';
import {
  REQUIREMENT_STATUSES_ALLOWING_TASK_CREATION,
  isRequirementActiveForTaskCreation,
} from '../src/requirement-gate.js';

describe('requirement gate predicate — the single decision point', () => {
  it('allows exactly one status: in_progress (the post-approval active status)', () => {
    expect([...REQUIREMENT_STATUSES_ALLOWING_TASK_CREATION]).toEqual(['in_progress']);
    expect(isRequirementActiveForTaskCreation('in_progress')).toBe(true);
  });

  it.each([
    'pending',
    'review',
    'completed',
    'rejected',
    'cancelled',
    'archived',
    'blocked',
    'failed',
    'approved', // legacy/nonexistent spelling — must NOT be treated as active
    '',
    undefined,
    null,
  ])('refuses %s', (status) => {
    expect(isRequirementActiveForTaskCreation(status as string)).toBe(false);
  });
});
