/**
 * C2 — DSH's token-pressure policy ported without the Cordis/session runtime:
 *   trigger = min(W × 0.8, W − O − 65536), retain = 16% of (W − O).
 */

import { describe, expect, it } from 'vitest';
import type { LLMMessage } from '@markus/shared';
import {
  COMPACTION_DEFAULT_HEADROOM_TOKENS,
  deriveMessageCountCap,
  resolveCompactionPolicy,
  selectBalancedCutoff,
  selectRetainedTailStart,
} from '../src/compaction-policy.js';
import type { TokenCounter } from '../src/token-counter.js';

describe('resolveCompactionPolicy', () => {
  it('matches the DSH formula for a typical 1M model', () => {
    const p = resolveCompactionPolicy(1_000_000, 32_768);
    expect(p.thresholdTokens).toBe(800_000);
    expect(p.retainTokens).toBe(Math.floor((1_000_000 - 32_768) * 0.16));
    expect(p.headroomTokens).toBe(COMPACTION_DEFAULT_HEADROOM_TOKENS);
  });

  it('lets the 64k headroom cap the threshold on a 200k model', () => {
    const p = resolveCompactionPolicy(200_000, 32_000);
    expect(p.thresholdTokens).toBe(200_000 - 32_000 - 65_536);
    expect(p.thresholdTokens).toBeLessThan(Math.floor(200_000 * 0.8));
  });

  it('stays usable on a small 32k window instead of throwing', () => {
    const p = resolveCompactionPolicy(32_768, 13_000);
    expect(p.thresholdTokens).toBeGreaterThan(0);
    expect(p.thresholdTokens).toBeLessThan(32_768);
    // Reachable before the provider's hard limit, not just below W.
    expect(p.thresholdTokens).toBeLessThan(32_768 - 13_000);
    expect(p.retainTokens).toBeLessThan(p.thresholdTokens);
  });

  it('honours explicit retain/ratio/headroom overrides', () => {
    const p = resolveCompactionPolicy(1_000_000, 32_768, {
      thresholdRatio: 0.7,
      headroomTokens: 10_000,
      retainTokens: 50_000,
    });
    expect(p.thresholdTokens).toBe(700_000);
    expect(p.retainTokens).toBe(50_000);
  });
});

describe('selectRetainedTailStart', () => {
  const count = (s: string) => s.length;
  const counter = {
    countTokens: count,
    countMessageTokens: (s: string) => count(s),
  } as TokenCounter;
  const msg = (n: number): LLMMessage => ({ role: 'user', content: 'x'.repeat(n) });

  it('walks from the tail and stops once the retained token budget is reached', () => {
    const messages = [msg(100), msg(200), msg(300), msg(400)];
    // 400 < 500, 400+300 >= 500 → start at index 2 (keeps 300+400).
    expect(selectRetainedTailStart(messages, 500, counter)).toBe(2);
  });

  it('keeps everything when the whole history fits within the retain budget', () => {
    expect(selectRetainedTailStart([msg(10), msg(20)], 1_000, counter)).toBe(0);
  });

  it('returns 0 for empty input (nothing to compact)', () => {
    expect(selectRetainedTailStart([], 500, counter)).toBe(0);
  });
});

describe('deriveMessageCountCap', () => {
  it('converts the window token threshold using observed tokens per message', () => {
    const reading = { tokens: 171_720, messageCount: 1_000 };
    // 1M window: threshold = min(800k, 1M-32768-65536) = 800k.
    expect(deriveMessageCountCap(800_000, reading, 1_000)).toBe(4_658);
    // Same reading on a 262k window → threshold 163,840 → a proportionally
    // smaller cap, instead of the old flat 1000 for every model.
    expect(deriveMessageCountCap(163_840, reading, 1_000)).toBe(954);
  });

  it('falls back only when there is no usable reading or threshold', () => {
    expect(deriveMessageCountCap(800_000, undefined, 1_000)).toBe(1_000);
    expect(deriveMessageCountCap(800_000, { tokens: 0, messageCount: 10 }, 1_000)).toBe(1_000);
    expect(deriveMessageCountCap(800_000, { tokens: 100, messageCount: 0 }, 1_000)).toBe(1_000);
    expect(deriveMessageCountCap(0, { tokens: 100, messageCount: 10 }, 1_000)).toBe(1_000);
  });
});

describe('selectBalancedCutoff', () => {
  const m = (role: LLMMessage['role'], extra: Partial<LLMMessage> = {}): LLMMessage => ({
    role, content: role, ...extra,
  });
  const toolGroup = [
    m('user'),
    m('assistant', { toolCalls: [{ id: 'c1', name: 'x', arguments: {} }, { id: 'c2', name: 'y', arguments: {} }] }),
    m('tool', { toolCallId: 'c1' }),
    m('tool', { toolCallId: 'c2' }),
  ];

  it('snaps a cut inside a trailing tool group BACKWARD so the group is retained', () => {
    expect(selectBalancedCutoff(toolGroup, 3)).toBe(1);
    expect(selectBalancedCutoff(toolGroup, 2)).toBe(1);
    // A cut just before the assistant(toolCalls) is already balanced.
    expect(selectBalancedCutoff(toolGroup, 1)).toBe(1);
  });

  it('keeps a normal balanced cut unchanged', () => {
    const plain = [m('user'), m('assistant'), m('user'), m('assistant')];
    expect(selectBalancedCutoff(plain, 3)).toBe(3);
  });

  it('returns 0 when the head itself has no balanced non-empty cut', () => {
    const dangling = [m('assistant', { toolCalls: [{ id: 'c1', name: 'x', arguments: {} }] }), m('tool', { toolCallId: 'c1' })];
    expect(selectBalancedCutoff(dangling, 1)).toBe(0);
  });

  it('still finds a valid suffix when a malformed old prefix has a dangling toolCall', () => {
    // Reproduces cs_304bd45381ec4631 after the 15:06 compaction:
    // messages[0] is an assistant close_page call with no tool result. A
    // prefix-based balance scan marks every boundary after it invalid, so
    // compaction no-ops forever (context stayed ~78%, then crossed 1000 msgs).
    const messages = [
      m('assistant', { toolCalls: [{ id: 'orphan', name: 'chrome-devtools__close_page', arguments: { pageId: 1 } }] }),
      m('user'),
      m('assistant', { toolCalls: [{ id: 'c2', name: 'file_read', arguments: {} }] }),
      m('tool', { toolCallId: 'c2' }),
      m('assistant'),
    ];
    expect(selectBalancedCutoff(messages, 4)).toBe(4);
    expect(selectBalancedCutoff(messages, 3)).toBe(2);
    expect(selectBalancedCutoff(messages, 2)).toBe(2);
    expect(selectBalancedCutoff(messages, 1)).toBe(1);
  });
});
