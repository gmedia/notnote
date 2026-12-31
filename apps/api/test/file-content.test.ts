import { describe, expect, it } from 'vitest';
import { cleanFileName, contentDisposition, matchesEtag, parseRange } from '../src/file-content';

describe('file names', () => {
  it.each([
    ['photo.png', 'photo.png'],
    ['  Laporan akhir (1).pdf ', 'Laporan akhir (1).pdf'],
    ['../../etc/passwd', '_.._etc_passwd'],
    ['C:\\temp\\a.txt', 'C__temp_a.txt'],
    ['a\r\nSet-Cookie: x.txt', 'a__Set-Cookie_ x.txt'],
    ['invoice\u202Egnp.exe', 'invoice_gnp.exe'],
    ['a\uD800b', 'a_b'],
    ['.htaccess', 'htaccess'],
    ['日本語 👩‍👩‍👧.txt', '日本語 👩‍👩‍👧.txt'],
    ['', 'file'],
    ['...', 'file'],
    ['. .a . b. .', 'a . b'],
    ['e\u0301.txt', '\u00e9.txt'],
  ])('%j becomes %j', (raw, name) => {
    expect(cleanFileName(raw)).toBe(name);
  });

  it('shortens a long name and keeps its extension', () => {
    const name = cleanFileName(`${'😀'.repeat(300)}.jpeg`);
    expect([...name]).toHaveLength(200);
    expect(name.endsWith('😀.jpeg')).toBe(true);
    expect([...cleanFileName('a'.repeat(300))]).toHaveLength(200);
  });

  it('take no longer for many spaces in the middle', () => {
    expect(cleanFileName(`a${' '.repeat(300_000)}b`)).toBe('a');
  });

  it('cannot leave their header', () => {
    expect(contentDisposition('attachment', `a";x='1' (é)%.pdf`)).toBe(
      `attachment; filename="a_;x='1' (_)_.pdf"; filename*=UTF-8''a%22%3Bx%3D%271%27%20%28%C3%A9%29%25.pdf`,
    );
  });
});

describe('ranges', () => {
  it.each([
    [undefined, undefined],
    ['bytes=0-3', { start: 0, end: 3 }],
    ['bytes=8-', { start: 8, end: 9 }],
    ['bytes=5-99', { start: 5, end: 9 }],
    ['bytes=-3', { start: 7, end: 9 }],
    ['bytes=-99', { start: 0, end: 9 }],
    ['bytes=10-', null],
    ['bytes=-0', null],
    ['bytes=4-2', undefined],
    ['bytes=-', undefined],
    ['bytes=0-1,3-4', undefined],
    ['items=0-1', undefined],
    ['bytes=1e1-', undefined],
  ])('%s of ten bytes is %j', (header, range) => {
    expect(parseRange(header, 10)).toEqual(range);
  });

  it('do not exist in an empty file', () => {
    expect(parseRange('bytes=0-', 0)).toBeNull();
    expect(parseRange('bytes=-1', 0)).toBeNull();
  });
});

it('compares ETags', () => {
  expect(matchesEtag(undefined, '"a"')).toBe(false);
  expect(matchesEtag('"b", W/"a"', '"a"')).toBe(true);
  expect(matchesEtag('*', '"a"')).toBe(true);
  expect(matchesEtag('"ab"', '"a"')).toBe(false);
});
