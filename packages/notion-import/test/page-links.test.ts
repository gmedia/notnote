import { describe, expect, it } from 'vitest';
import { notionPageKey } from '../src/page-links.js';

const KEY = '0123456789abcdef0123456789abcdef';
const UUID = '01234567-89ab-cdef-0123-456789abcdef';
const OTHER = 'f'.repeat(32);

describe('notionPageKey', () => {
  it.each([
    ['an ID', `https://www.notion.so/${KEY}`],
    ['an ID with dashes', `https://notion.so/${UUID}`],
    ['a title before the ID', `https://www.notion.so/team/My-page-${KEY}?pvs=4#abc`],
    ['a title before an ID with dashes', `https://www.notion.so/My-page-${UUID}`],
    ['upper case', `https://www.notion.so/${KEY.toUpperCase()}`],
    ['a slash at the end', `https://www.notion.so/${KEY}/`],
    ['a public site', `https://team.notion.site/Page-${KEY}`],
    ['a page that is open in a database', `https://www.notion.so/${OTHER}?v=${OTHER}&p=${KEY}`],
  ])('reads %s', (_name, link) => {
    expect(notionPageKey(link)).toBe(KEY);
  });

  it.each([
    ['another site', `https://example.com/${KEY}`],
    ['a domain that only ends the same', `https://notnotion.so/${KEY}`],
    ['a page without an ID', 'https://www.notion.so/help/guides'],
    ['an ID that is part of a longer word', `https://www.notion.so/a${KEY}`],
    ['a path', `/${KEY}`],
    ['an empty text', ''],
  ])('ignores %s', (_name, link) => {
    expect(notionPageKey(link)).toBeNull();
  });
});
