import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MAX_PAGE_COVER_LENGTH, MAX_PAGE_ICON_BYTES, readPageLook } from '../src/index.js';

const URL_OF_IMAGE = 'https://example.com/a%20b.png?x=1#y';
const HOSTED = { url: 'https://files.example/a.png?signature=1', expiry_time: '2026-01-02T03:04Z' };
const NOTHING = { icon: null, cover: null, losses: [] };

function lossOf(part: 'icon' | 'cover', value: unknown): string {
  const { losses, ...look } = readPageLook({ [part]: value });
  expect(look).toEqual({ icon: null, cover: null });
  expect(losses).toEqual([{ part, reason: expect.any(String) }]);
  return losses[0]?.reason ?? '';
}

function emoji(value: unknown): object {
  return { type: 'emoji', emoji: value };
}

function external(url: unknown): object {
  return { type: 'external', external: { url } };
}

describe('readPageLook', () => {
  it.each([[{}], [{ icon: null, cover: null }], [{ icon: undefined, cover: undefined }]])(
    'finds nothing and no loss in %j',
    (object) => {
      expect(readPageLook(object)).toEqual(NOTHING);
    },
  );

  it.each(['😀', '❤', '❤️', '👨‍👩‍👧‍👦', '🇮🇩', '1️⃣', '👍🏽', '🏴󠁧󠁢󠁥󠁮󠁧󠁿'])('keeps the emoji %s', (icon) => {
    expect(readPageLook({ icon: emoji(icon) })).toEqual({ ...NOTHING, icon });
  });

  it.each([
    '',
    ' ',
    'a',
    '1',
    '中',
    '😀😀',
    '😀 ',
    '😀\u0301',
    '🇮',
    '\ud83d',
    // One emoji of 35 bytes.
    '👩🏻‍❤️‍💋‍👨🏼',
    '😀'.repeat(100_000),
  ])('reports an emoji that NotNote refuses, case %#', (icon) => {
    expect(lossOf('icon', emoji(icon))).toBe('refused_icon: not one emoji of at most 32 bytes');
  });

  it.each<[string, object]>([
    ['external', external(URL_OF_IMAGE)],
    ['file', { type: 'file', file: HOSTED }],
    ['custom_emoji', { type: 'custom_emoji', custom_emoji: { id: 'e', url: URL_OF_IMAGE } }],
    ['icon', { type: 'icon', icon: { name: 'pizza', color: 'blue' } }],
  ])('reports an icon of the type %s', (type, icon) => {
    expect(lossOf('icon', icon)).toBe(
      `unsupported_icon: ${type}, the icon of a page can only be an emoji`,
    );
  });

  it.each([
    URL_OF_IMAGE,
    'HTTP://localhost:9000/ä',
    'https://example.com/@user/a.png?by=a@b.example',
    `https://example.com/${'x'.repeat(1_980)}`,
  ])('keeps the external cover, case %#', (cover) => {
    expect(readPageLook({ cover: external(cover) })).toEqual({ ...NOTHING, cover });
  });

  it.each([
    '',
    '/images/a.png',
    'https://',
    'https:example.com',
    'ftp://example.com/a',
    'data:image/png;base64,AAAA',
    'https://example.com/a b',
    'https://example.com/\n',
    'https://example.com/\u0000',
    'https://example.com/"',
    "https://example.com/'",
    'https://example.com/<a>',
    'https://example.com/\\',
    'https://example.com/\ud83d',
    'https://user@example.com/',
    'https://user:word@example.com/',
    'https://@example.com/',
    'https://example.com:99999/',
    `https://example.com/${'x'.repeat(1_981)}`,
  ])('reports an address that NotNote refuses, case %#', (cover) => {
    expect(lossOf('cover', external(cover))).toBe(
      'refused_cover: NotNote does not accept the address of the image',
    );
  });

  it('reports a cover that Notion hosts, without its address', () => {
    expect(lossOf('cover', { type: 'file', file: HOSTED })).toBe(
      'cover_not_downloaded: Notion hosts the file, and its address expires',
    );
    expect(lossOf('cover', { type: 'file' })).toMatch(/^cover_not_downloaded: /);
    expect(lossOf('cover', { type: 'file_upload', file_upload: { id: 'f' } })).toMatch(
      /^unsupported_cover: file_upload, /,
    );
  });

  it.each([['😀'], [1], [true], [[]], [{}], [{ emoji: '😀' }], [{ type: 1 }]])(
    'reports the broken shape %j',
    (value) => {
      expect(lossOf('icon', value)).toMatch(/^invalid_icon: /);
      expect(lossOf('cover', value)).toMatch(/^invalid_cover: /);
    },
  );

  it.each([[undefined], [null], [1], [{}]])('reports the broken content %j', (value) => {
    expect(lossOf('icon', emoji(value))).toMatch(/^invalid_icon: /);
    expect(lossOf('cover', external(value))).toMatch(/^invalid_cover: /);
    expect(lossOf('cover', { type: 'external', external: value })).toMatch(/^invalid_cover: /);
  });

  it('lists both losses, the icon first, and does not change its input', () => {
    const object = Object.freeze({
      cover: Object.freeze({ type: 'file', file: HOSTED }),
      icon: Object.freeze(external(URL_OF_IMAGE)),
    });
    expect(readPageLook(object).losses.map(({ part }) => part)).toEqual(['icon', 'cover']);
  });
});

/** The statements of a function without comments and braces, so both code styles look the same. */
function rulesOf(source: string, name: string): string[] {
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf('\n}\n', start);
  expect(start, name).toBeGreaterThan(-1);
  return source
    .slice(source.indexOf('{\n', start) + 1, end)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && line !== '}' && !line.startsWith('//'))
    .join(' ')
    .replaceAll(') { return', ') return')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '');
}

describe('the rules of apps/api', () => {
  const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
  const api = read('../../../apps/api/src/page-features.ts');
  const own = read('../src/page-look.ts');

  it('have the same limits', () => {
    const limit = (name: string): number => {
      const [, value = ''] = api.split(`export const ${name} = `);
      return Number(value.slice(0, value.indexOf(';')).replaceAll('_', ''));
    };
    expect(limit('MAX_PAGE_ICON_BYTES')).toBe(MAX_PAGE_ICON_BYTES);
    expect(limit('MAX_PAGE_COVER_LENGTH')).toBe(MAX_PAGE_COVER_LENGTH);
  });

  it('have the same pattern for an emoji', () => {
    const pattern = (source: string): string => {
      const start = source.indexOf('const EMOJI_PATTERN =');
      expect(start).toBeGreaterThan(-1);
      return source.slice(start, source.indexOf(';\n', start));
    };
    expect(pattern(own)).toBe(pattern(api));
    const segmenter = "const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });";
    expect(api).toContain(segmenter);
    expect(own).toContain(segmenter);
  });

  it('have the same checks', () => {
    // `readPageLook` calls its checks only with strings.
    const onlyInApi = new Map([
      ['if (value === null) return true', ''],
      ["if (typeof value !== 'string' || value === '') return false", ''],
      [
        "if (typeof value !== 'string' || value.length > MAX_PAGE_COVER_LENGTH) return false",
        'if (value.length > MAX_PAGE_COVER_LENGTH) return false',
      ],
    ]);
    for (const [name, count] of [
      ['isPageIcon', 2],
      ['isPageCover', 4],
    ] as const) {
      const expected = rulesOf(api, name)
        .map((rule) => onlyInApi.get(rule) ?? rule)
        .filter((rule) => rule !== '');
      expect(expected).toHaveLength(count);
      expect(rulesOf(own, name)).toEqual(expected);
    }
  });
});
