/**
 * DSH-style transient LLM retry policy.
 *
 * Pins the classifier (transient codes only; quota/auth/overflow/abort never),
 * bounded exponential backoff with jitter, empty-response detection, and the
 * runner's safe-retry boundary (pre-emission errors only; blocked errors never
 * replay a streamed reply).
 */
import { describe, it, expect } from 'vitest';
import {
  classifyLlmFailure,
  retryDelayMs,
  isEmptyLlmResponse,
  runWithLlmRetry,
  DEFAULT_LLM_RETRY_POLICY,
  type LlmFailureCode,
  type LlmRetryInfo,
} from '../src/llm/llm-retry.js';

describe('classifyLlmFailure', () => {
  it('classifies DSH retryable transient codes', () => {
    const cases: Array<[unknown, LlmFailureCode]> = [
      [new Error('OpenAI API error 429: rate limit exceeded'), 'RATE_LIMIT'],
      [new Error('Anthropic API error 529: overloaded_error'), 'SERVER'],
      [new Error('OpenAI API error 503: Service Unavailable'), 'SERVER'],
      [new Error('Anthropic chat timeout after 60000ms: timed out'), 'TIMEOUT'],
      [new Error('fetch failed: ECONNRESET'), 'TRANSPORT'],
      [new Error('Anthropic stream interrupted: socket hang up'), 'TRANSPORT'],
      [new Error('EMPTY_RESPONSE: model returned nothing'), 'EMPTY_RESPONSE'],
      [new Error('invalid tool arguments for read_file'), 'INVALID_TOOL_ARGUMENTS'],
    ];
    for (const [error, code] of cases) expect(classifyLlmFailure(error), String(error)).toBe(code);
  });

  it('never retries quota/auth/context-overflow/abort/config errors', () => {
    const cases = [
      new Error('OpenAI API error 401: invalid api key'),
      new Error('OpenAI API error 403: permission denied'),
      new Error('insufficient quota: insufficient credits'),
      new Error('Anthropic API error 400: prompt is too long (context_length_exceeded)'),
      new Error('cancelled by user'),
      Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }),
      new Error('OpenAI API error 400: invalid model'),
      new Error('MARKUS CU_MONTHLY_EXCEEDED: plan limit'),
    ];
    for (const error of cases) expect(classifyLlmFailure(error), String(error)).toBeNull();
  });

  it('an abort that explicitly names a timeout still classifies as TIMEOUT', () => {
    const e = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'AbortError' });
    expect(classifyLlmFailure(e)).toBe('TIMEOUT');
  });
});

describe('retryDelayMs', () => {
  const policy = { ...DEFAULT_LLM_RETRY_POLICY };

  it('uses 500ms → 1s → 2s → 4s → 8s exponential delays and a 10s cap', () => {
    expect(retryDelayMs(1, policy, () => 0.5)).toBe(500);
    expect(retryDelayMs(2, policy, () => 0.5)).toBe(1000);
    expect(retryDelayMs(3, policy, () => 0.5)).toBe(2000);
    expect(retryDelayMs(4, policy, () => 0.5)).toBe(4000);
    expect(retryDelayMs(5, policy, () => 0.5)).toBe(8000);
    expect(retryDelayMs(6, policy, () => 0.5)).toBe(10_000);
  });

  it('applies ±10% symmetric jitter', () => {
    expect(retryDelayMs(1, policy, () => 0)).toBe(450);
    expect(retryDelayMs(1, policy, () => 1)).toBe(550);
    expect(retryDelayMs(5, policy, () => 1)).toBe(8800);
  });
});

describe('isEmptyLlmResponse', () => {
  it('treats no content/tool call/compaction as empty; ignores whitespace', () => {
    expect(isEmptyLlmResponse({ content: '', toolCalls: [] })).toBe(true);
    expect(isEmptyLlmResponse({ content: '   \n', toolCalls: [] })).toBe(true);
    expect(isEmptyLlmResponse({ content: 'answer' })).toBe(false);
    expect(isEmptyLlmResponse({ content: '', toolCalls: [{ name: 'read_file' }] })).toBe(false);
    expect(isEmptyLlmResponse({ content: '', compactionContent: 'summary' })).toBe(false);
  });
});

describe('runWithLlmRetry', () => {
  const policy = { ...DEFAULT_LLM_RETRY_POLICY, maxRetries: 3, initialDelayMs: 100, maxDelayMs: 1000, jitterRatio: 0 };

  it('retries transient failures with backoff and returns the first success', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const retries: LlmRetryInfo[] = [];
    const result = await runWithLlmRetry(async () => {
      calls += 1;
      if (calls === 1) throw new Error('OpenAI API error 500: server error');
      if (calls === 2) throw new Error('fetch failed: ECONNRESET');
      return { content: 'ok' };
    }, {
      policy,
      random: () => 0.5,
      sleep: async (ms) => { sleeps.push(ms); return true; },
      onRetry: (info) => retries.push(info),
    });
    expect(result).toEqual({ content: 'ok' });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([100, 200]);
    expect(retries.map(r => [r.code, r.retry, r.delayMs])).toEqual([
      ['SERVER', 1, 100],
      ['TRANSPORT', 2, 200],
    ]);
  });

  it('never retries a non-retryable failure', async () => {
    let calls = 0;
    await expect(runWithLlmRetry(async () => {
      calls += 1;
      throw new Error('OpenAI API error 401: invalid api key');
    }, { policy, sleep: async () => true })).rejects.toThrow('401');
    expect(calls).toBe(1);
  });

  it('stops after maxRetries and surfaces the last error', async () => {
    let calls = 0;
    await expect(runWithLlmRetry(async () => {
      calls += 1;
      throw new Error('OpenAI API error 429: rate limit');
    }, { policy, sleep: async () => true })).rejects.toThrow('429');
    expect(calls).toBe(policy.maxRetries + 1);
  });

  it('retries empty responses (before stream emission) and reports EMPTY_RESPONSE', async () => {
    let calls = 0;
    const retries: LlmRetryInfo[] = [];
    const result = await runWithLlmRetry(async () => {
      calls += 1;
      return calls < 2 ? { content: '', toolCalls: [] } : { content: 'real answer' };
    }, {
      policy,
      sleep: async () => true,
      isEmptyResult: (v) => isEmptyLlmResponse(v),
      onRetry: (info) => retries.push(info),
    });
    expect(result).toEqual({ content: 'real answer' });
    expect(calls).toBe(2);
    expect(retries[0]?.code).toBe('EMPTY_RESPONSE');
  });

  it('returns the last empty response after exhausting retries (keeps existing empty-reply UI)', async () => {
    let calls = 0;
    const result = await runWithLlmRetry(async () => { calls += 1; return { content: '' }; }, {
      policy, sleep: async () => true, isEmptyResult: (v) => isEmptyLlmResponse(v),
    });
    expect(result).toEqual({ content: '' });
    expect(calls).toBe(policy.maxRetries + 1);
  });

  it('never retries an error marked as post-emission, or after an aborted signal', async () => {
    const blocked = new Error('Anthropic stream interrupted: ECONNRESET');
    let calls = 0;
    await expect(runWithLlmRetry(async () => { calls += 1; throw blocked; }, {
      policy, sleep: async () => true, isRetryBlockedError: (e) => e === blocked,
    })).rejects.toBe(blocked);
    expect(calls).toBe(1);

    const ac = new AbortController();
    ac.abort();
    let abortedCalls = 0;
    await expect(runWithLlmRetry(async () => { abortedCalls += 1; throw new Error('fetch failed'); }, {
      policy, signal: ac.signal, sleep: async () => true,
    })).rejects.toThrow('fetch failed');
    expect(abortedCalls).toBe(1);
  });
});
