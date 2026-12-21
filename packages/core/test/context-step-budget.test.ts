import { describe, expect, it } from 'vitest';
import { ContextEngine } from '../src/context-engine.js';
import type { LLMMessage } from '@markus/shared';

const memory = { serializeSlots: () => '', serializeSummary: () => '' } as never;

function historyWithAssistantCalls(calls: number): LLMMessage[] {
  return [
    { role: 'user', content: 'fix the bug' },
    ...Array.from({ length: calls }, (_, i) => ({ role: 'assistant' as const, content: `step ${i}` })),
  ];
}

async function prep(engine: ContextEngine, messages: LLMMessage[]) {
  return engine.prepareMessages({
    systemPrompt: 'SYS',
    sessionMessages: messages,
    memory,
    sessionId: 'sess_step_budget',
    agentId: 'agt_step_budget',
    modelContextWindow: 1_000_000,
    modelMaxOutput: 8_000,
  });
}

describe('turn step budget (data-driven soft hint)', () => {
  it('shows the turn call count and emits the 60-call reminder once, not every call', async () => {
    const engine = new ContextEngine();
    const first = await prep(engine, historyWithAssistantCalls(59));
    expect(first.contextHint).toContain('turn calls 59');
    expect(first.contextHint).not.toContain('[STEP BUDGET');

    const crossing = await prep(engine, historyWithAssistantCalls(60));
    expect(crossing.contextHint).toContain('turn calls 60');
    expect(crossing.contextHint).toContain('[STEP BUDGET 60');

    const repeated = await prep(engine, historyWithAssistantCalls(61));
    expect(repeated.contextHint).toContain('turn calls 61');
    expect(repeated.contextHint).not.toContain('[STEP BUDGET');
  });

  it('re-arms for a new turn and has a second milestone at 100 calls', async () => {
    const engine = new ContextEngine();
    await prep(engine, historyWithAssistantCalls(60));
    // A new real user message starts a new turn; the old warned state must not
    // leak into it.
    const newTurn: LLMMessage[] = [
      { role: 'user', content: 'new request' },
      { role: 'assistant', content: 'step 0' },
    ];
    const fresh = await prep(engine, newTurn);
    expect(fresh.contextHint).toContain('turn calls 1');
    expect(fresh.contextHint).not.toContain('[STEP BUDGET');

    const strong = await prep(engine, historyWithAssistantCalls(100));
    expect(strong.contextHint).toContain('[STEP BUDGET 100');
  });
});
