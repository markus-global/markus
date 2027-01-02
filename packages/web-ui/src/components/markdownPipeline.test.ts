import { describe, it, expect, beforeEach } from 'vitest';
import {
  getMarkdownTree,
  __clearMarkdownCache,
  __markdownCacheStats,
} from './markdownPipeline.ts';

beforeEach(() => { __clearMarkdownCache(); });

describe('markdownPipeline · parse cache', () => {
  it('returns the SAME tree for the same text (the parse is not repeated)', () => {
    const first = getMarkdownTree('**hi** and `x`');
    const second = getMarkdownTree('**hi** and `x`');
    expect(second).toBe(first);
  });

  it('keys the cache on the pipeline too (light ≠ full)', () => {
    const md = '$$\na^2+b^2\n$$';
    const full = getMarkdownTree(md, 'full');
    const light = getMarkdownTree(md, 'light');
    expect(light).not.toBe(full);
  });

  it('full pipeline highlights, light pipeline does not (W8 window)', () => {
    const md = '```js\nconst a = 1;\n```';
    expect(JSON.stringify(getMarkdownTree(md, 'full'))).toContain('hljs');
    expect(JSON.stringify(getMarkdownTree(md, 'light'))).not.toContain('hljs');
  });

  it('stays bounded (LRU eviction)', () => {
    for (let i = 0; i < 260; i += 1) getMarkdownTree(`msg ${i}`);
    expect(__markdownCacheStats().size).toBeLessThanOrEqual(200);
  });

  it('post-transform runs once: raw HTML becomes text, entity links survive', () => {
    const html = JSON.stringify(getMarkdownTree('<div>hi</div>'));
    expect(html).not.toContain('"raw"');
    const link = JSON.stringify(getMarkdownTree('[t](task:tsk_abc)'));
    expect(link).toContain('task:tsk_abc');
  });
});
