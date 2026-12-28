/**
 * Regression for the 2026-12-19 spin session:
 * 786 LLM calls, 194.6M prompt tokens, 1.42M chars of replayed reasoning.
 *
 * The fix keeps `reasoningContent` only for the current history-rewrite block
 * and blanks older values to `''` (the field must stay present for DeepSeek's
 * thinking+tools contract). At the 262k calibration window the block is 100
 * messages; larger windows use a larger context-derived block. The boundary is
 * quantised on the same block grid as the other history-rewrite views, so it
 * adds at most one prefix break per block and never one per call.
 */

import { describe, expect, it } from 'vitest';
import { ContextEngine } from '../src/context-engine.js';
import {
  elideStaleReasoning,
  reasoningElisionBoundary,
} from '../src/reasoning-elision.js';
import { findCurrentTurnStart } from '../src/turn-boundary.js';
import type { LLMMessage } from '@markus/shared';

const memory = {
  serializeSlots: () => '',
  serializeSummary: () => '',
} as never;

function historyWithReasoning(count: number): LLMMessage[] {
  const messages: LLMMessage[] = [];
  for (let i = 0; i < count; i++) {
    messages.push({ role: 'user', content: `u-${i}` });
    messages.push({ role: 'assistant', content: `a-${i}`, reasoningContent: `think-${i}` });
  }
  return messages;
}

async function prep(
  messages: LLMMessage[],
  sessionId = 'sess_reasoning',
  reportedInputTokens = 200_000,
) {
  return new ContextEngine().prepareMessages({
    systemPrompt: 'SYS',
    sessionMessages: messages,
    memory,
    sessionId,
    agentId: 'agt_reasoning',
    modelContextWindow: 262_144,
    modelMaxOutput: 32_768,
    // A provider reading above the compaction threshold (163_840) is what
    // unlocks cache-destructive reasoning elision. Keep the historical tests
    // hot, and add an explicit cool-water regression below.
    reportedInputTokens,
  });
}

describe('reasoning-elision boundary', () => {
  it('is quantised on the shared 100-message block grid', () => {
    expect(reasoningElisionBoundary(0)).toBe(0);
    expect(reasoningElisionBoundary(99)).toBe(0);
    expect(reasoningElisionBoundary(100)).toBe(100);
    expect(reasoningElisionBoundary(199)).toBe(100);
    expect(reasoningElisionBoundary(200)).toBe(200);
    expect(reasoningElisionBoundary(250)).toBe(200);
  });

  it('blanks only stale reasoning and never mutates the stored messages', () => {
    const messages = historyWithReasoning(125); // 250 messages → boundary 200
    const before = JSON.stringify(messages);
    const result = elideStaleReasoning(messages, 200);

    expect(result.elided).toBe(100); // assistant indices 0..99
    expect(result.freedChars).toBeGreaterThan(0);
    expect(result.messages[1]!.reasoningContent).toBe('');
    expect(result.messages[201]!.reasoningContent).toBe('think-100');
    // Field is still PRESENT (DeepSeek rejects a missing reasoning_content).
    expect('reasoningContent' in result.messages[1]!).toBe(true);
    expect(JSON.stringify(messages)).toBe(before);
  });
});

describe('ContextEngine reasoning replay window', () => {
  it('does not elide reasoning while the measured prompt is below pressure', async () => {
    const messages = historyWithReasoning(125); // 250 messages, boundary 200
    const prepared = await prep(messages, 'sess_reasoning_cool', 60_000);
    const kept = prepared.messages.filter(
      (m) => m.role === 'assistant' && m.reasoningContent && m.reasoningContent.length > 0,
    );
    expect(kept).toHaveLength(125);
    expect(prepared.usage.reasoningElided ?? 0).toBe(0);
  });

  it('keeps only the current block of reasoning in the outgoing request', async () => {
    const messages = historyWithReasoning(125);
    const prepared = await prep(messages);
    const assistants = prepared.messages.filter(
      (m) => m.role === 'assistant' && String(m.content).startsWith('a-'),
    );
    const kept = assistants.filter((m) => m.reasoningContent && m.reasoningContent.length > 0);
    expect(kept).toHaveLength(25); // i = 100..124
    expect(String(assistants[0]!.reasoningContent)).toBe('');
    expect(String(assistants[99]!.reasoningContent)).toBe('');
    expect(String(assistants[100]!.reasoningContent)).toBe('think-100');
    // The stats now count the hidden chars so `[CONTEXT … chars]` is truthful.
    expect(prepared.usage.reasoningChars).toBeGreaterThan(0);
    expect(prepared.usage.reasoningElided).toBe(100);
    // Stored history untouched.
    expect(String(messages[1]!.reasoningContent)).toBe('think-0');
  });

  it('adds at most one prefix break per block crossing across 25 consecutive calls', async () => {
    const engine = new ContextEngine();
    const messages: LLMMessage[] = [];
    for (let i = 0; i < 99; i++) {
      messages.push(
        i % 2 === 0
          ? { role: 'user', content: `u-${i}` }
          : { role: 'assistant', content: `a-${i}`, reasoningContent: `think-${i}` },
      );
    }

    // The provider-visible payload: cacheBreakpoint is an advisory field for
    // explicit-caching providers, and [Live context] is the ephemeral tail.
    const view = (ms: LLMMessage[]) =>
      ms
        .filter((m) => !String(m.content).startsWith('[SYSTEM] [Live context]'))
        .map((m) => {
          const { cacheBreakpoint: _b, ...rest } = m;
          return JSON.stringify(rest);
        });

    let breaks = 0;
    let prev: string[] | undefined;
    for (let call = 0; call < 25; call++) {
      const prepared = await engine.prepareMessages({
        systemPrompt: 'SYS',
        sessionMessages: messages,
        memory,
        sessionId: 'sess_cache',
        agentId: 'agt_reasoning',
        modelContextWindow: 262_144,
        modelMaxOutput: 32_768,
        reportedInputTokens: 200_000,
      });
      const cur = view(prepared.messages);
      if (prev !== undefined) {
        // A prefix break is a changed message inside the common prefix. The
        // appended tail is allowed.
        for (let i = 0; i < Math.min(prev.length, cur.length); i++) {
          if (prev[i] !== cur[i]) {
            breaks++;
            break;
          }
        }
      }
      prev = cur;
      const nextIndex = messages.length;
      messages.push(
        nextIndex % 2 === 0
          ? { role: 'user', content: `u-${nextIndex}` }
          : { role: 'assistant', content: `a-${nextIndex}`, reasoningContent: `think-${nextIndex}` },
      );
    }
    // 99 → 124 crosses exactly the 100 boundary once.
    expect(breaks).toBeLessThanOrEqual(1);
  });

  it('skips a boundary move when the newly exposed reasoning is negligible against the prompt', async () => {
    // Mirrors cs_874d4ffb064a4fc7's last step: moving 200→300 would have only
    // saved ~2.9k reasoning tokens on a ~253k prompt (1.2%) while the rewrite
    // cost 112,923 uncached prompt tokens. A prompt-dominated history with tiny
    // reasoning must therefore keep the previous boundary (or none at all).
    const messages: LLMMessage[] = [];
    for (let i = 0; i < 150; i++) {
      messages.push({ role: 'user', content: `u-${i} ${'z'.repeat(4_000)}` });
      messages.push({ role: 'assistant', content: `a-${i}`, reasoningContent: `r-${i}` });
    }
    const prepared = await prep(messages);
    const keptReasoning = prepared.messages.filter(
      (m) => m.role === 'assistant' && m.reasoningContent && m.reasoningContent.length > 0,
    );
    expect(keptReasoning).toHaveLength(150);
    expect(prepared.usage.reasoningElided ?? 0).toBe(0);
  });
});

describe('empty LIVE UPDATE noise', () => {
  it('keeps only the first identical no-op in the request view and never treats it as user intent', async () => {
    const messages: LLMMessage[] = [{ role: 'user', content: 'the real request' }];
    for (let i = 0; i < 5; i++) {
      messages.push({
        role: 'assistant',
        content: '',
        toolCalls: [{ id: `c-${i}`, name: 'shell_execute', arguments: { command: 'git status --short | wc -l' } }],
      });
      messages.push({ role: 'tool', content: String(16), toolCallId: `c-${i}` });
      messages.push({ role: 'user', content: '[LIVE UPDATE @seq=2]\ncount: 0\nnone' });
    }

    expect(findCurrentTurnStart(messages)).toBe(0);
    const prepared = await prep(messages);
    const live = prepared.messages.filter(
      (m) => typeof m.content === 'string' && m.content.startsWith('[LIVE UPDATE @seq='),
    );
    expect(live).toHaveLength(1);
    expect(findCurrentTurnStart(prepared.messages)).toBe(1); // index 0 is the system prompt
  });
});
