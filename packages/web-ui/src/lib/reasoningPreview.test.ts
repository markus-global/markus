import { describe, expect, it } from 'vitest';
import {
  latestCompletedParagraphFirstLine,
  latestThinkingPreview,
} from './reasoningPreview.ts';

describe('collapsed reasoning preview', () => {
  it('waits for the first line of the current paragraph to be complete', () => {
    expect(latestCompletedParagraphFirstLine('half a line')).toBe('');
    expect(latestCompletedParagraphFirstLine('first line\nmore body')).toBe('first line');
  });

  it('shows the latest paragraph first line, not the first paragraph', () => {
    expect(latestCompletedParagraphFirstLine(
      'old paragraph line\nold body\n\nnew paragraph line\nstill streaming',
    )).toBe('new paragraph line');
  });

  it('finds the last thinking entry and strips bold markers', () => {
    const entries = [
      { type: 'text', content: '**early thought**\nmore', metadata: { isThinking: true } },
      { type: 'tool_start', content: 'shell_execute' },
      { type: 'text', content: '**latest thought**\nreasoning body', metadata: { isThinking: true } },
      { type: 'text', content: 'answer paragraph\nwith more text' },
    ];
    expect(latestThinkingPreview(entries)).toBe('latest thought');
  });

  it('returns empty when there is no completed thinking paragraph yet', () => {
    expect(latestThinkingPreview([
      { type: 'text', content: 'just started', metadata: { isThinking: true } },
    ])).toBe('');
  });
});
