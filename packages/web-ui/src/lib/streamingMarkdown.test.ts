import { describe, it, expect } from 'vitest';
import {
  splitStreamingMarkdownBlocks,
  streamingMarkdownChunks,
} from './streamingMarkdown.ts';

describe('streaming Markdown block cache', () => {
  it('splits top-level blocks on blank lines', () => {
    expect(splitStreamingMarkdownBlocks('one\n\ntwo\n\nthree')).toEqual(['one', 'two', 'three']);
  });

  it('never splits inside a fenced code block', () => {
    const blocks = splitStreamingMarkdownBlocks(
      'before\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nafter',
    );
    expect(blocks).toEqual([
      'before',
      '```ts\nconst a = 1;\n\nconst b = 2;\n```',
      'after',
    ]);
  });

  it('freezes all but the newest two blocks and keeps the untouched tail joined', () => {
    const chunks = streamingMarkdownChunks('one\n\ntwo\n\nthree\n\nfour');
    expect(chunks.frozen).toEqual(['one', 'two']);
    expect(chunks.tail).toBe('three\n\nfour');
  });

  it('leaves short streams as one tail (no chunking before there is something to freeze)', () => {
    expect(streamingMarkdownChunks('one')).toEqual({ frozen: [], tail: 'one' });
    expect(streamingMarkdownChunks('one\n\ntwo')).toEqual({ frozen: [], tail: 'one\n\ntwo' });
  });

  it('keeps frozen blocks byte-identical as streaming appends text', () => {
    let text = 'alpha\n\nbeta\n\ngamma';
    const before = streamingMarkdownChunks(text);
    expect(before.frozen).toEqual(['alpha']);

    text += '\n\ndelta';
    const after = streamingMarkdownChunks(text);
    // Earlier frozen blocks never rewrite when a new block arrives.
    expect(after.frozen.slice(0, before.frozen.length)).toEqual(before.frozen);
    expect(after.tail).toBe('gamma\n\ndelta');
  });
});
