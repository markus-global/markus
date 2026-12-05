import { describe, it, expect } from 'vitest';
import {
  summarizeWait,
  toWaitRecordView,
  toWaitRecordViews,
  type WaitRecordLike,
} from '../src/agent-waits.js';

/**
 * R9-3 — the eye-layer summary is the ONLY derivation from a live wait record to
 * what status surfaces show. These tests pin the two properties that make the
 * "same source" contract real:
 *
 *  1. the deadline is the record's own absolute epoch, converted (never
 *     recomputed), and
 *  2. the summary cannot carry a subscription id (structural id-leak guard).
 */

const T0 = Date.parse('2026-12-04T12:00:00.000Z');

function rec(over: Partial<WaitRecordLike> = {}): WaitRecordLike {
  return {
    id: 'sub_test_1',
    createdAt: T0,
    expiresAt: T0 + 8 * 3600_000,
    wakeOn: { sourceType: 'human_chat' },
    note: '等审批结果',
    ...over,
  };
}

describe('summarizeWait — wait record → eye layer', () => {
  it('bounded: expiresAt is the record\'s own epoch as ISO (no recomputation)', () => {
    const r = rec();
    const s = summarizeWait([r])!;
    expect(s).not.toBeNull();
    expect(s.unbounded).toBe(false);
    expect(s.expiresAt).toBe(new Date(r.expiresAt as number).toISOString());
    expect(s.expiresAt).toBe('2026-12-04T20:00:00.000Z');
    expect(s.note).toBe('等审批结果');
    expect(s.condition).toEqual({ sourceType: 'human_chat' });
    expect(s.since).toBe('2026-12-04T12:00:00.000Z');
    expect(s.supersededCount).toBe(0);
  });

  it('unbounded: expiresAt null is representable and flagged, never rendered as a plausible time', () => {
    const s = summarizeWait([rec({ expiresAt: null })])!;
    expect(s.expiresAt).toBeNull();
    expect(s.unbounded).toBe(true);
  });

  it('corrupt deadline (NaN) is flagged unbounded rather than inventing a time', () => {
    const s = summarizeWait([rec({ expiresAt: Number.NaN })])!;
    expect(s.expiresAt).toBeNull();
    expect(s.unbounded).toBe(true);
  });

  it('not waiting → null (an idle agent is not a waiting agent)', () => {
    expect(summarizeWait([])).toBeNull();
    expect(summarizeWait(undefined)).toBeNull();
    expect(summarizeWait(null)).toBeNull();
  });

  it('the summary carries no subscription id — default surfaces cannot leak it', () => {
    const s = summarizeWait([rec()])!;
    expect(Object.prototype.hasOwnProperty.call(s, 'id')).toBe(false);
    expect(JSON.stringify(s)).not.toContain('sub_test_1');
  });

  it('several live records (pre-R9-1 build): newest wins, the rest are reported', () => {
    const older = rec({ id: 'sub_old', createdAt: T0 - 60_000, expiresAt: T0 + 3600_000 });
    const newer = rec({ id: 'sub_new', createdAt: T0, expiresAt: T0 + 7200_000, note: '新的等待' });
    const s = summarizeWait([older, newer])!;
    expect(s.note).toBe('新的等待');
    expect(s.expiresAt).toBe(new Date(T0 + 7200_000).toISOString());
    expect(s.supersededCount).toBe(1);
  });

  it('condition is derived from the structured wakeOn, never parsed from the note', () => {
    expect(summarizeWait([rec({ wakeOn: { sourceType: 'task' } })])!.condition)
      .toEqual({ sourceType: 'task' });
    // No wakeOn = deadline-only: no condition object at all (the deadline is the wake cause).
    // There is no catch-all value left to confuse it with — `mailbox-any` was deleted.
    expect(summarizeWait([rec({ wakeOn: undefined })])!.condition).toBeNull();
    // A shape this build cannot read (e.g. a row from an older build) is NOT invented into
    // a condition: it degrades to deadline-only, which is what the runtime does with it.
    expect(summarizeWait([rec({ wakeOn: { kind: 'time-machine' } as never })])!.condition)
      .toBeNull();
    // The note never influences the condition.
    expect(summarizeWait([rec({ note: '{"kind":"mailbox-any","sourceType":"task"}' })])!.condition)
      .toEqual({ sourceType: 'human_chat' });
  });
});

describe('raw layer — full records for the explicit disclosure', () => {
  it('keeps the id (debugging) and reports the same deadline as the summary', () => {
    const r = rec();
    const raw = toWaitRecordView(r);
    expect(raw.id).toBe('sub_test_1');
    expect(raw.expiresAt).toBe(summarizeWait([r])!.expiresAt);
    expect(raw.unbounded).toBe(false);
    expect(raw.once).toBe(true);
  });

  it('flags an unbounded record as unbounded', () => {
    const raw = toWaitRecordView(rec({ expiresAt: null }));
    expect(raw.expiresAt).toBeNull();
    expect(raw.unbounded).toBe(true);
  });

  it('newest first, and the default (non-raw) summary agrees with the head of the raw list', () => {
    const older = rec({ id: 'sub_old', createdAt: T0 - 60_000 });
    const newer = rec({ id: 'sub_new', createdAt: T0, note: '新' });
    const raw = toWaitRecordViews([older, newer]);
    expect(raw.map(r => r.id)).toEqual(['sub_new', 'sub_old']);
    expect(raw[0]!.expiresAt).toBe(summarizeWait([older, newer])!.expiresAt);
  });
});
