import { describe, it, expect } from 'vitest';
import { buildAgentRuntimeInfo } from '../src/agent-runtime.js';

/**
 * R9-3 — the wait is threaded through the existing OB-1 derivation
 * (`buildAgentRuntimeInfo`), the single function every status surface reads.
 *
 * Two properties matter:
 *  - `wait` comes from the live records passed in (no second derivation), and
 *  - adding it does NOT rewrite `phase`: a resting agent is still `idle`; the
 *    wait is an additive fact, not a second opinion about status.
 */

const T0 = Date.parse('2026-12-04T12:00:00.000Z');

describe('buildAgentRuntimeInfo — wait (R9-3)', () => {
  it('threads the live wait record through unchanged as `wait`', () => {
    const info = buildAgentRuntimeInfo({
      agentId: 'a1',
      status: 'idle',
      waits: [
        {
          id: 'sub_1',
          createdAt: T0,
          expiresAt: T0 + 8 * 3600_000,
          wakeOn: { sourceType: 'human_chat' },
          note: '等审批',
        },
      ],
    });
    expect(info.wait).not.toBeNull();
    expect(info.wait!.expiresAt).toBe(new Date(T0 + 8 * 3600_000).toISOString());
    expect(info.wait!.unbounded).toBe(false);
    expect(info.wait!.note).toBe('等审批');
    // id never reaches the derived view
    expect(JSON.stringify(info.wait)).not.toContain('sub_1');
  });

  it('no records → wait is null, not an empty object', () => {
    expect(buildAgentRuntimeInfo({ agentId: 'a1', status: 'idle' }).wait).toBeNull();
    expect(buildAgentRuntimeInfo({ agentId: 'a1', status: 'idle', waits: [] }).wait).toBeNull();
  });

  it('a waiting agent keeps phase=idle — the wait is additive, not a status rewrite', () => {
    const info = buildAgentRuntimeInfo({
      agentId: 'a1',
      status: 'idle',
      waits: [{ id: 'sub_1', createdAt: T0, expiresAt: null, wakeOn: { sourceType: 'human_chat' } }],
    });
    expect(info.phase).toBe('idle');
    expect(info.wait!.unbounded).toBe(true);
  });
});
