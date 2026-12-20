import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  getMessageUsageBatched, resetMessageUsageBatchForTests,
} from './messageUsageBatch.ts';

const h = vi.hoisted(() => ({ messageUsages: vi.fn() }));
vi.mock('../api.ts', () => ({
  api: { sessions: { messageUsages: (...args: unknown[]) => h.messageUsages(...args) } },
}));

const metric = (sessionId: string, llmCalls: number) => ({ sessionId, llmCalls });

describe('message usage batching', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    h.messageUsages.mockReset();
    resetMessageUsageBatchForTests();
  });
  afterEach(() => {
    resetMessageUsageBatchForTests();
    vi.useRealTimers();
  });

  it('coalesces bubbles mounting in the same turn into one request per session', async () => {
    const a = metric('cs_1', 2);
    const b = metric('cs_1', 1);
    h.messageUsages.mockResolvedValue({ usages: { cm_a: a, cm_b: b } });
    const p1 = getMessageUsageBatched('cs_1', 'cm_a');
    const p2 = getMessageUsageBatched('cs_1', 'cm_b');
    await vi.runAllTimersAsync();
    await expect(p1).resolves.toEqual(a);
    await expect(p2).resolves.toEqual(b);
    expect(h.messageUsages).toHaveBeenCalledTimes(1);
    expect(h.messageUsages).toHaveBeenCalledWith('cs_1', ['cm_a', 'cm_b']);
  });

  it('keeps different sessions in separate requests and dedupes a repeated bubble', async () => {
    h.messageUsages.mockImplementation(async (sessionId: string) => ({
      usages: { [`${sessionId}-msg`]: metric(sessionId, 1) },
    }));
    const p1 = getMessageUsageBatched('cs_1', 'cs_1-msg');
    const p2 = getMessageUsageBatched('cs_1', 'cs_1-msg');
    const p3 = getMessageUsageBatched('cs_2', 'cs_2-msg');
    await vi.runAllTimersAsync();
    await expect(p1).resolves.toEqual(metric('cs_1', 1));
    await expect(p2).resolves.toEqual(metric('cs_1', 1));
    await expect(p3).resolves.toEqual(metric('cs_2', 1));
    expect(h.messageUsages).toHaveBeenCalledTimes(2);
    expect(h.messageUsages).toHaveBeenCalledWith('cs_1', ['cs_1-msg']);
    expect(h.messageUsages).toHaveBeenCalledWith('cs_2', ['cs_2-msg']);
  });

  it('resolves null on transport error and never calls the API for empty identifiers', async () => {
    h.messageUsages.mockRejectedValue(new Error('network down'));
    const p = getMessageUsageBatched('cs_1', 'cm_x');
    await vi.runAllTimersAsync();
    await expect(p).resolves.toBeNull();
    await expect(getMessageUsageBatched('', 'cm_x')).resolves.toBeNull();
    await expect(getMessageUsageBatched('cs_1', '')).resolves.toBeNull();
  });
});
