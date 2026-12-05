import { describe, it, expect } from 'vitest';
import type { AgentWaitSummary } from '../api.ts';
import { formatWaitDeadline, waitPresentation } from './agentWait.ts';

/**
 * R9-3 — presentation derivation. The two acceptance-critical properties:
 *  - an unbounded wait is the loud case (danger tone + `unbounded` kind), and
 *  - a bounded wait's deadline is the backend's value, only formatted — proven by
 *    falsification: two different backend ISO values must produce two different
 *    rendered strings (a hardcoded deadline would produce the same one).
 */

function summary(over: Partial<AgentWaitSummary> = {}): AgentWaitSummary {
  return {
    condition: { sourceType: 'human_chat' },
    expiresAt: '2026-12-04T20:00:00.000Z',
    unbounded: false,
    since: '2026-12-04T12:00:00.000Z',
    supersededCount: 0,
    ...over,
  };
}

describe('waitPresentation', () => {
  it('not waiting → null (no chip invented for an idle agent)', () => {
    expect(waitPresentation(null)).toBeNull();
    expect(waitPresentation(undefined)).toBeNull();
  });

  it('bounded wait keeps the backend deadline verbatim and is the calm tone', () => {
    const p = waitPresentation(summary({ note: '等审批' }))!;
    expect(p.kind).toBe('bounded');
    expect(p.tone).toBe('waiting');
    expect(p.expiresAt).toBe('2026-12-04T20:00:00.000Z');
    expect(p.note).toBe('等审批');
    expect(p.deadlineLabel).toBe(formatWaitDeadline('2026-12-04T20:00:00.000Z'));
  });

  it('falsification: the rendered deadline follows the backend value, it is not hardcoded', () => {
    const a = waitPresentation(summary({ expiresAt: '2026-12-04T20:00:00.000Z' }))!;
    const b = waitPresentation(summary({ expiresAt: '2026-12-06T03:30:00.000Z' }))!;
    expect(a.deadlineLabel).not.toBe(b.deadlineLabel);
    expect(a.expiresAt).not.toBe(b.expiresAt);
  });

  it('unbounded wait is the danger case and carries no plausible deadline', () => {
    const p = waitPresentation(summary({ expiresAt: null, unbounded: true }))!;
    expect(p.kind).toBe('unbounded');
    expect(p.tone).toBe('danger');
    expect(p.expiresAt).toBeNull();
    expect(p.deadlineLabel).toBeUndefined();
    expect(p.labelKey).toBe('common:agentWait.unbounded');
  });

  it('unbounded flag wins over a stray deadline on the same record (never dress it as bounded)', () => {
    const p = waitPresentation(summary({ unbounded: true, expiresAt: '2026-12-04T20:00:00.000Z' }))!;
    expect(p.kind).toBe('unbounded');
    expect(p.expiresAt).toBeNull();
  });

  it('condition comes from the structured field; a named condition passes its sourceType', () => {
    const p = waitPresentation(summary({ condition: { sourceType: 'task' } }))!;
    expect(p.conditionKey).toBe('common:agentWait.conditionMailboxType');
    expect(p.conditionParams).toEqual({ sourceType: 'task' });
    // No condition = deadline-only copy. Indexing by a discriminator is gone with the
    // deleted `mailbox-any` variant; the presence of a `sourceType` is the whole rule.
    expect(waitPresentation(summary({ condition: null }))!.conditionKey)
      .toBe('common:agentWait.conditionDeadlineOnly');
    expect(waitPresentation(summary({ condition: null }))!.conditionParams).toBeUndefined();
  });

  it('the summary type has no subscription id to render', () => {
    const p = waitPresentation(summary())!;
    expect(Object.prototype.hasOwnProperty.call(p, 'id')).toBe(false);
    expect(JSON.stringify(p)).not.toContain('sub_');
  });
});
