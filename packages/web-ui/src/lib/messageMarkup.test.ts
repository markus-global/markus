import { describe, it, expect } from 'vitest';
import { stripModelMarkup, isErrorNoticeMessage } from './messageMarkup.ts';

// W12 / RI-12 · RI-14 — the shared markup normaliser is the single owner of both
// the "strip model markup" rule and the "is this an error notice" predicate.
describe('stripModelMarkup', () => {
  it('strips notify_context comments (previously leaked on the legacy path)', () => {
    expect(stripModelMarkup('hello<!-- notify_context: secret --> world')).toBe('hello world');
  });

  it('strips think blocks', () => {
    expect(stripModelMarkup('a thinkSECRET</think>b')).toBe('ab');
  });

  it('strips tool-call markup and orphan tool tags', () => {
    expect(stripModelMarkup('<invoke name="x">body</invoke>visible')).toBe('visible');
    expect(stripModelMarkup('x<function_calls>y')).toBe('x');
  });

  it('trims and returns empty string when nothing remains', () => {
    expect(stripModelMarkup('   ')).toBe('');
  });

  it('leaves ordinary prose untouched', () => {
    expect(stripModelMarkup('plain 中文 text')).toBe('plain 中文 text');
  });
});

describe('isErrorNoticeMessage', () => {
  it('is true when isError is set', () => {
    expect(isErrorNoticeMessage({ isError: true, text: 'boom' })).toBe(true);
  });

  it('is true when text starts with the warning glyph', () => {
    expect(isErrorNoticeMessage({ text: '⚠ failed' })).toBe(true);
  });

  it('is false for normal text', () => {
    expect(isErrorNoticeMessage({ text: 'hello' })).toBe(false);
  });

  it('is null-safe (missing/undefined text never throws)', () => {
    expect(isErrorNoticeMessage({})).toBe(false);
    expect(isErrorNoticeMessage({ text: undefined })).toBe(false);
    expect(isErrorNoticeMessage({ text: null })).toBe(false);
  });
});
