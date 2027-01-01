import { describe, expect, it } from 'vitest';
import { pageStatsOf, pageStatsText, readingTimeLabel, wordCountLabel } from '../src/page-stats.js';
import { code, doc, h, p } from './editor/documents.js';

const json = (...content: Parameters<typeof doc>) => doc(...content);

describe('pageStatsOf', () => {
  it('counts words and reading time from the document text', () => {
    expect(
      pageStatsOf(json(h(1, 'Hello world'), p('one two three'), code('text', 'ignored'))),
    ).toEqual({ words: 5, readingMinutes: 1 });
    expect(pageStatsOf({ type: 'doc' })).toEqual({ words: 0, readingMinutes: 0 });
  });

  it('rounds reading time up to the next minute', () => {
    const words = Array.from({ length: 201 }, () => 'word').join(' ');
    expect(pageStatsOf(json(p(words)))).toEqual({ words: 201, readingMinutes: 2 });
  });
});

describe('page statistics labels', () => {
  it('uses singular and plural words and minutes', () => {
    expect(wordCountLabel(0)).toBe('0 words');
    expect(wordCountLabel(1)).toBe('1 word');
    expect(wordCountLabel(2)).toBe('2 words');
    expect(readingTimeLabel(0)).toBe('0 min read');
    expect(readingTimeLabel(1)).toBe('1 min read');
    expect(pageStatsText({ words: 1, readingMinutes: 1 })).toBe('1 word · 1 min read');
    expect(pageStatsText({ words: 250, readingMinutes: 2 })).toBe('250 words · 2 min read');
  });
});
