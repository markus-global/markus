/**
 * P0-3: cache readings must land in `~/.markus/llm-logs/<date>.jsonl`.
 *
 * Covers both halves of the path:
 *   1. LLMLogger.log persists cacheReadTokens / cacheWriteTokens on the JSONL line.
 *   2. LLMRouter.emitLog (the ONLY producer of log entries) forwards the
 *      provider's usage cache counters into that entry, and writes 0 when the
 *      provider reports nothing (so every line carries a usable number).
 *
 * Uses real fs against a temp dir (no node:fs mock) so we assert on the bytes
 * that actually hit disk.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LLMLogger, type LLMLogEntry } from '../src/llm/llm-logger.js';
import { LLMRouter } from '../src/llm/router.js';
import type { LLMProviderInterface } from '../src/llm/provider.js';
import type { LLMRequest, LLMResponse, LLMProviderConfig } from '@markus/shared';

function readOnlyLine(dir: string): string {
  const files = readdirSync(dir).filter(f => f.endsWith('.jsonl'));
  expect(files).toHaveLength(1);
  return readFileSync(join(dir, files[0]), 'utf-8').trim();
}

function mockProvider(
  name: string,
  model: string,
  response: LLMResponse,
): LLMProviderInterface {
  return {
    name,
    get model() { return model; },
    configure: vi.fn((_cfg: LLMProviderConfig) => undefined),
    chat: vi.fn(async (_request: LLMRequest) => response),
  };
}

describe('LLMLogger — cache fields on the log line (P0-3)', () => {
  let dir: string;
  const savedEnv = process.env.MARKUS_LLM_LOG;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'markus-llm-log-cache-'));
    delete process.env.MARKUS_LLM_LOG;
  });

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.MARKUS_LLM_LOG;
    else process.env.MARKUS_LLM_LOG = savedEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes cacheReadTokens and cacheWriteTokens into the JSONL line', () => {
    const logger = new LLMLogger(dir);
    const entry: LLMLogEntry = {
      timestamp: '2026-12-15T12:00:00.000Z',
      provider: 'anthropic',
      model: 'claude-sonnet-4-20250514',
      messages: [{ role: 'user', content: 'hi' }],
      responseContent: 'hello',
      inputTokens: 200,
      outputTokens: 50,
      cacheReadTokens: 800,
      cacheWriteTokens: 120,
      durationMs: 321,
      finishReason: 'end_turn',
    };

    logger.log(entry);

    const line = readOnlyLine(dir);
    expect(line).toContain('"cacheReadTokens":800');
    expect(line).toContain('"cacheWriteTokens":120');
    const parsed = JSON.parse(line);
    expect(parsed.cacheReadTokens).toBe(800);
    expect(parsed.cacheWriteTokens).toBe(120);
    // pre-existing fields untouched
    expect(parsed.inputTokens).toBe(200);
    expect(parsed.outputTokens).toBe(50);
  });

  it('records explicit zeros without dropping the fields', () => {
    const logger = new LLMLogger(dir);
    logger.log({
      timestamp: '2026-12-15T12:00:00.000Z',
      provider: 'openai',
      model: 'gpt-4o',
      messages: [],
      responseContent: '',
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      durationMs: 1,
      finishReason: 'end_turn',
    });

    const parsed = JSON.parse(readOnlyLine(dir));
    expect(parsed.cacheReadTokens).toBe(0);
    expect(parsed.cacheWriteTokens).toBe(0);
  });
});

describe('LLMRouter → LLMLogger — provider cache readings reach the log line (P0-3)', () => {
  let dir: string;
  const savedEnv = process.env.MARKUS_LLM_LOG;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'markus-llm-log-cache-router-'));
    delete process.env.MARKUS_LLM_LOG;
  });

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.MARKUS_LLM_LOG;
    else process.env.MARKUS_LLM_LOG = savedEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  it('forwards provider usage cache counters through the log callback', async () => {
    const router = new LLMRouter('anthropic');
    router.registerProvider(
      'anthropic',
      mockProvider('anthropic', 'claude-sonnet-4-20250514', {
        content: 'ok',
        usage: { inputTokens: 200, outputTokens: 40, cacheReadTokens: 700, cacheWriteTokens: 60 },
        finishReason: 'end_turn',
      }),
    );
    const captured: unknown[] = [];
    router.setLogCallback((entry) => { captured.push(entry); });

    await router.chat({ messages: [{ role: 'user', content: 'hi' }] });

    expect(captured).toHaveLength(1);
    const entry = captured[0] as { cacheReadTokens?: number; cacheWriteTokens?: number; inputTokens: number };
    expect(entry.cacheReadTokens).toBe(700);
    expect(entry.cacheWriteTokens).toBe(60);
    expect(entry.inputTokens).toBe(200);
  });

  it('logs 0 (not undefined) when the provider reports no cache counters', async () => {
    const router = new LLMRouter('deepseek');
    router.registerProvider(
      'deepseek',
      mockProvider('deepseek', 'deepseek-v4-flash', {
        content: 'ok',
        usage: { inputTokens: 30, outputTokens: 10 },
        finishReason: 'end_turn',
      }),
    );
    const captured: unknown[] = [];
    router.setLogCallback((entry) => { captured.push(entry); });

    await router.chat({ messages: [{ role: 'user', content: 'hi' }] });

    const entry = captured[0] as Record<string, unknown>;
    expect(entry.cacheReadTokens).toBe(0);
    expect(entry.cacheWriteTokens).toBe(0);
  });

  it('end to end: router callback → logger writes both fields to disk', async () => {
    const logger = new LLMLogger(dir);
    const router = new LLMRouter('anthropic');
    router.registerProvider(
      'anthropic',
      mockProvider('anthropic', 'claude-sonnet-4-20250514', {
        content: 'ok',
        usage: { inputTokens: 500, outputTokens: 25, cacheReadTokens: 400, cacheWriteTokens: 80 },
        finishReason: 'end_turn',
      }),
    );
    router.setLogCallback((entry: LLMLogEntry) => logger.log(entry));

    await router.chat({ messages: [{ role: 'user', content: 'hi' }] });

    const line = readOnlyLine(dir);
    expect(line).toContain('"cacheReadTokens":400');
    expect(line).toContain('"cacheWriteTokens":80');
    const parsed = JSON.parse(line);
    expect(parsed.provider).toBe('anthropic');
    expect(parsed.cacheReadTokens).toBe(400);
    expect(parsed.cacheWriteTokens).toBe(80);
  });
});
