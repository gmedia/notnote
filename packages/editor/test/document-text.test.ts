import { describe, expect, it } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import { documentToBlocks, documentToText, findSnippets } from '../src/index';
import type { Snippet, SnippetOptions } from '../src/index';

const MAX_CPU_MS = 1_000;
const LARGE = 5_000_000;
const URL = 'https://example.com/a';
const FAMILY = '👨‍👩‍👧';
/** Longer than a piece. */
const GAP = ` ${'- '.repeat(200)}`;

interface JsonNode {
  readonly type: string;
  readonly text?: string;
  readonly attrs?: Readonly<Record<string, unknown>>;
  readonly marks?: readonly unknown[];
  readonly content?: readonly unknown[];
}

const node = (type: string, ...content: readonly unknown[]): JsonNode => ({ type, content });
const leaf = (type: string, attrs: Readonly<Record<string, unknown>>): JsonNode => ({
  type,
  attrs,
});
const text = (value: string, ...marks: readonly unknown[]): JsonNode => ({
  type: 'text',
  text: value,
  marks,
});
const p = (value: string): JsonNode => node('paragraph', text(value));
const item = (...content: readonly unknown[]): JsonNode => node('listItem', ...content);
const doc = (...content: readonly unknown[]): JsonNode => node('doc', ...content);
const read = (...content: readonly unknown[]): string => documentToText(doc(...content)).text;

const CASES: readonly (readonly [name: string, input: JsonNode, expected: string])[] = [
  ['paragraph and text', p('a'), 'a'],
  ['empty paragraph', node('paragraph'), ''],
  ['heading', { ...node('heading', text('a')), attrs: { level: 2 } }, 'a'],
  ['hardBreak', node('paragraph', text('a'), { type: 'hardBreak' }, text('b')), 'a b'],
  ['bulletList and listItem', node('bulletList', item(p('a'), p('b')), item(p('c'))), 'a\nb\nc'],
  ['orderedList', node('orderedList', item(p('a'), node('bulletList', item(p('b'))))), 'a\nb'],
  [
    'taskList and taskItem',
    node('taskList', { ...node('taskItem', p('a')), attrs: { checked: true } }),
    'a',
  ],
  ['toggle', node('toggle', p('a'), p('b')), 'a\nb'],
  ['callout', { ...node('callout', p('a'), p('b')), attrs: { icon: '🔥' } }, 'a\nb'],
  ['blockquote', node('blockquote', p('a'), p('b')), 'a\nb'],
  [
    'codeBlock',
    { ...node('codeBlock', text('if (a) {\n\tb;\n}')), attrs: { language: 'ts' } },
    'if (a) { b; }',
  ],
  ['horizontalRule', { type: 'horizontalRule' }, ''],
  [
    'table, tableRow, tableHeader and tableCell',
    node(
      'table',
      node('tableRow', node('tableHeader', p('a')), node('tableHeader', p('b'))),
      node(
        'tableRow',
        node('tableCell', p('c'), node('bulletList', item(p('d')), item(p('e')))),
        node('tableCell', leaf('image', { src: URL, alt: null }), leaf('file', { name: 'f' })),
      ),
    ),
    'a b\nc d e f',
  ],
  ['image', leaf('image', { src: URL, alt: 'A cat' }), 'A cat'],
  ['image without a caption', leaf('image', { src: URL, alt: null }), ''],
  ['bookmark', leaf('bookmark', { url: URL, title: 'a', description: 'b' }), 'a b'],
  ['bookmark that shows its address', leaf('bookmark', { url: URL, title: null }), URL],
  ['file', leaf('file', { url: URL, name: 'a.pdf' }), 'a.pdf'],
  ['file that shows its address', leaf('file', { url: URL, name: '' }), URL],
  ['childPage', leaf('childPage', { pageId: 'x', title: 'Plan' }), 'Plan'],
  ['equation', leaf('equation', { expression: 'E = mc^2\n+ 1' }), 'E = mc^2 + 1'],
  ['equation without a formula', leaf('equation', { expression: null }), ''],
  ['tableOfContents', leaf('tableOfContents', {}), ''],
  ['breadcrumb', leaf('breadcrumb', {}), ''],
  ['video', leaf('video', { src: URL, caption: 'Tour' }), 'Tour'],
  ['audio', leaf('audio', { src: URL, caption: 'Song' }), 'Song'],
  ['pdf', leaf('pdf', { src: URL, name: 'a.pdf' }), 'a.pdf'],
  ['columns and column', node('columns', node('column', p('a')), node('column', p('b'))), 'a\nb'],
  ['syncedBlock', node('syncedBlock', p('a')), 'a'],
  [
    'mention',
    node('paragraph', text('a '), leaf('mention', { id: 'x', label: '@Bob' }), text(' b')),
    'a @Bob b',
  ],
  [
    'marks',
    node(
      'paragraph',
      text('a', { type: 'bold' }, { type: 'link', attrs: { href: URL } }),
      text('b', { type: 'color', attrs: { color: 'red' } }, { type: 'unknown' }),
    ),
    'ab',
  ],
  ['unknown block with text', node('widget', text('a'), node('other', text('b'))), 'ab'],
  ['unknown block with blocks', node('widget', p('a'), node('other', p('b'))), 'a\nb'],
  ['unknown inline node', node('paragraph', text('a'), { type: 'tag', text: 'b' }), 'ab'],
  ['unknown node without text', leaf('chart', { src: URL }), ''],
];

describe('documentToText', () => {
  it.each(CASES)('reads %s', (_name, input, expected) => {
    expect(documentToText(doc(input))).toEqual({ text: expected, truncated: false });
  });

  it('writes one line for each block with text, in the order of the page', () => {
    const lines = CASES.map(([, , expected]) => expected).filter((expected) => expected !== '');
    expect(read(...CASES.map(([, input]) => input))).toBe(lines.join('\n'));
    expect(documentToText({ type: 'doc' })).toEqual({ text: '', truncated: false });
  });

  it('leaves out control characters and halves of characters', () => {
    expect(read(p('\u0000a\u0007b\r\n\tc\u0085d\u00a0 e\u2028f\u007f'), p(' \n '))).toBe(
      'ab c d e f',
    );
    expect(read(p('a\u202eb\u202c \u2066c\u2069'))).toBe('ab c');
    expect(read(p('a\ud83d'), p('\ude00b'))).toBe('a\ufffd\n\ufffdb');
    expect(read(node('paragraph', text('\ud83d'), text('\ude00')))).toBe('😀');
  });

  it.each([
    'Rapat besok pagi',
    'Meeting tomorrow',
    '明日の会議',
    'اجتماع مُهِمّ',
    `a ${FAMILY} 👍🏽`,
  ])('keeps %s', (value) => {
    expect(read(p(value))).toBe(value);
  });

  it.each([
    ['at the end of the text', 'abc', 3, 'abc', false],
    ['in a word', 'abcd', 3, 'abc', true],
    ['after a space', 'ab cd', 3, 'ab', true],
    ['in an emoji', 'a😀b', 2, 'a', true],
    ['in a joined emoji', `a${FAMILY}b`, 5, 'a', true],
    ['before an accent', 'abe\u0301', 3, 'ab', true],
    ['in the second flag', '🇮🇩🇸🇬', 6, '🇮🇩', true],
    ['in one of many flags', '🇮🇩'.repeat(2_000), 4_002, '🇮🇩'.repeat(1_000), true],
    ['in a very long character', `ab${'\u0301'.repeat(5_000)}c`, 4_000, 'a', true],
    [
      'after a very long character',
      `b${'\u0301'.repeat(5_000)}cd`,
      5_002,
      `b${'\u0301'.repeat(5_000)}c`,
      true,
    ],
    ['at zero', 'abc', 0, '', true],
    ['below zero', 'abc', -1, '', true],
  ])('stops at the limit %s', (_name, value, limit, expected, truncated) => {
    expect(documentToText(doc(p(value)), { limit })).toEqual({ text: expected, truncated });
  });

  it('stops at the limit between blocks', () => {
    const cut = { text: 'ab', truncated: true };
    expect(documentToText(doc(p('ab'), p('c')), { limit: 2 })).toEqual(cut);
    expect(documentToText(doc(p('ab'), p('c')), { limit: 3 })).toEqual(cut);
    expect(documentToText(doc(p('ab'), node('paragraph')), { limit: 2 }).truncated).toBe(false);
    expect(documentToText(doc(p('ab'), p('c')), { limit: Number.NaN }).text).toBe('ab\nc');
  });

  it('has a limit of 200,000 characters', () => {
    const { text: long, truncated } = documentToText(doc(p('a'.repeat(200_001))));
    expect([long.length, truncated]).toEqual([200_000, true]);
    expect(documentToText(doc(p('a'.repeat(200_000)))).truncated).toBe(false);
  });

  it.each([
    ['undefined', undefined],
    ['a string', 'doc'],
    ['a list', []],
    ['another node', p('a')],
    ['content that is not a list', { type: 'doc', content: {} }],
    ['a node without a type', doc({ content: [] })],
    ['a text without text', doc(node('paragraph', { type: 'text' }))],
    ['a mark without a type', doc(node('paragraph', text('a', {})))],
    ['a mark of the document without a type', { type: 'doc', marks: [{}] }],
  ])('rejects %s like documentToBlocks', (_name, value) => {
    for (const run of [documentToText, documentToBlocks]) {
      let error: unknown;
      try {
        run(value);
      } catch (thrown) {
        error = thrown;
      }
      expect(error).toBeInstanceOf(NotNoteError);
      expect(error).toHaveProperty('code', 'invalid_document');
    }
  });

  it('reads 20,000 nested blocks', () => {
    let nested = p('end');
    for (let depth = 0; depth < 20_000; depth += 1) nested = node('blockquote', nested);
    expect(read(nested)).toBe('end');
  });
});

/** Puts brackets around the hits. */
function marked({ text: value, hits }: Snippet): string {
  let result = '';
  let end = 0;
  for (const hit of hits) {
    result += `${value.slice(end, hit.start)}[${value.slice(hit.start, hit.end)}]`;
    end = hit.end;
  }
  return result + value.slice(end);
}

const search = (value: string, query: string, options?: SnippetOptions): readonly string[] =>
  findSnippets(value, query, options).map(marked);

function bordersOf(value: string, granularity: 'grapheme' | 'word'): ReadonlySet<number> {
  const segments = new Intl.Segmenter('en', { granularity }).segment(value);
  return new Set([...Array.from(segments, ({ index }) => index), value.length]);
}

describe('findSnippets', () => {
  it.each([
    ['case', 'Plan PLAN plan', 'pLaN', '[Plan] [PLAN] [plan]'],
    ['accents of the text', 'Café cafe\u0301', 'cafe', '[Café] [cafe\u0301]'],
    ['accents of the query', 'cafe', 'CAFÉ', '[cafe]'],
    ['letters with a stroke', 'Đà Nẵng, Łódź', 'da nang lodz', '[Đà] [Nẵng], [Łódź]'],
    ['sharp s', 'Straße STRASSE', 'strasse', '[Straße] [STRASSE]'],
    ['the start of a longer word', 'planning a floorplan', 'plan', '[plan]ning a floorplan'],
    ['all words', 'one two three', 'three one', '[one] two [three]'],
    ['words with punctuation', 'node.js, snake_case', 'js case', 'node.[js], snake_[case]'],
    ['signs', 'C++ or $5', 'c++ $5', '[C++] or [$5]'],
    [
      'Indonesian',
      "Hari Jum'at, Jumat, anak-anak",
      'jumat anak',
      "Hari [Jum'at], [Jumat], [anak]-[anak]",
    ],
    ['English', 'It’s the team’s plan', "team's it's", '[It’s] the [team’s] plan'],
    ['Japanese', '私は東京タワーへ行く', '東京 行く', '私は[東京]タワーへ[行く]'],
    ['Japanese voicing', 'かっこうとがっこう', 'がっこう', 'かっこうと[がっこう]'],
    ['Japanese width', 'ＴＯＫＹＯ ｶﾞｽ', 'tokyo ガス', '[ＴＯＫＹＯ] [ｶﾞｽ]'],
    ['Arabic', 'ذهب مُحَمَّد مع أحمد', 'محمد احمد', 'ذهب [مُحَمَّد] مع [أحمد]'],
    ['emoji', 'go 🎉now ❤️', '🎉 now ❤', 'go [🎉][now] [❤️]'],
    ['a part of an emoji', `a ${FAMILY} 👍🏽`, '👩 👍', `a [${FAMILY}] [👍🏽]`],
    ['flags', '🇸🇮🇩🇪 🇮🇩', '🇮🇩', '🇸🇮🇩🇪 [🇮🇩]'],
    ['overlapping words', 'planning', 'plan planning', '[planning]'],
    ['overlapping hits', 'ababa', 'ab', '[ab]aba'],
    ['hits that share a letter', '東京都京都', '東京 京都', '[東京都][京都]'],
    ['a word that repeats a letter', 'ああああ', 'ああ', '[ああああ]'],
  ])('finds %s', (_name, value, query, expected) => {
    expect(search(value, query)).toEqual([expected]);
  });

  it.each([
    ['no hit', 'plan', 'x'],
    ['a hit inside a word', 'floorplan', 'plan'],
    ['an empty query', 'plan', ''],
    ['a query without words', 'a, b', ' ,. '],
    ['an empty text', '', 'plan'],
  ])('finds nothing for %s', (_name, value, query) => {
    expect(findSnippets(value, query)).toEqual([]);
  });

  it('returns positions in the text and in the snippet, and no HTML', () => {
    const value = `${'word '.repeat(100)}<b>plan</b>\nnext`;
    const [snippet] = findSnippets(value, 'plan');
    expect(snippet?.text).toBe(value.slice(snippet?.start));
    expect(snippet?.text.endsWith('word <b>plan</b>\nnext')).toBe(true);
    expect(snippet?.hits.map(({ start, end }) => snippet.text.slice(start, end))).toEqual(['plan']);
  });

  it('returns up to 3 pieces in the order of the text', () => {
    const value = Array.from({ length: 9 }, (_, index) => `plan${index} ${'x '.repeat(150)}`);
    const snippets = search(value.join(''), 'plan');
    expect(snippets.map((snippet) => snippet.trim().slice(0, 7))).toHaveLength(3);
    expect(snippets.map((snippet) => /\[plan\]\d/.exec(snippet)?.[0])).toEqual([
      '[plan]0',
      '[plan]1',
      '[plan]2',
    ]);
    expect(findSnippets(value.join(''), 'plan', { maxSnippets: 5 })).toHaveLength(5);
    expect(findSnippets(value.join(''), 'plan', { maxSnippets: 0 })).toEqual([]);
  });

  it('prefers the pieces that show the most words', () => {
    const gap = 'x '.repeat(150);
    const value = `${`one ${gap}`.repeat(5)}two ${gap}one three ${gap}one`;
    const found = search(value, 'one two three').map((snippet) => snippet.match(/\[\w+\]/g));
    expect(found).toEqual([['[one]'], ['[two]'], ['[one]', '[three]']]);
  });

  const SENTENCES = [
    [
      'Indonesian',
      'Kami akan mempertanggungjawabkan keputusan rapat di kantor besok pagi. ',
      'rapat',
    ],
    ['English', "We don't know whether the well-known plan (v1.5) works, do we? ", 'plan'],
    ['Japanese', '明日の会議は東京タワーの近くで行われます。資料を準備してください。', '東京'],
    ['Arabic', 'سيُعقد الاجتماع غدًا في المكتب الرئيسي مع جميع الموظفين. ', 'المكتب'],
    ['emoji', `Pesta 🎉🎉 besok ${FAMILY}👍🏽 di 🇮🇩🇸🇬 ya e\u0301 `, '👍'],
  ] as const;
  it.each(SENTENCES)(
    'cuts %s at the borders of words and characters',
    (_name, sentence, query) => {
      const value = Array.from({ length: 40 }, (_, index) => sentence + 'a '.repeat(index)).join(
        '',
      );
      const characters = bordersOf(value, 'grapheme');
      const words = bordersOf(value, 'word');
      for (let length = 60; length <= 200; length += 5) {
        const snippets = findSnippets(value, query, { length });
        expect(snippets).toHaveLength(3);
        let last = 0;
        for (const { text: piece, start, hits } of snippets) {
          const end = start + piece.length;
          expect(start).toBeGreaterThanOrEqual(last);
          expect([words.has(start), words.has(end)]).toEqual([true, true]);
          expect(piece).toBe(value.slice(start, end));
          expect(piece).toBe(piece.trim());
          expect(Math.abs(piece.length - length)).toBeLessThanOrEqual(length / 2);
          expect(hits.length).toBeGreaterThan(0);
          for (const hit of hits) {
            expect(characters.has(start + hit.start) && characters.has(start + hit.end)).toBe(true);
          }
          last = end;
        }
      }
    },
    60_000,
  );

  const shown = (value: string, query: string): readonly string[] =>
    findSnippets(value, query).flatMap(({ text: piece, hits }) =>
      hits.map((hit) => piece.slice(hit.start, hit.end)),
    );

  it.each([
    ['far from each other', ['one', 'one', 'one two', 'one two', 'three'], 'one two three'],
    [
      'that the piece with the most words leaves out',
      ['a b c d', 'a b e', 'c d f', 'g'],
      'a b c d e f g',
    ],
    ['that overlap', ['東京都', '京都', '会議', '東京'], '東京 京都 会議'],
    [
      'that start with another word',
      ['plan', 'plan', 'planning', 'two', 'six'],
      'plan planning two six',
    ],
  ])('shows all words %s', (_name, groups, query) => {
    const found = shown(groups.join(GAP), query).join(' ');
    expect(query.split(' ').filter((word) => !found.includes(word))).toEqual([]);
  });

  it('reads all of a long query', () => {
    const others = (count: number): string =>
      Array.from({ length: count }, (_, index) => `other${index} `).join('');
    expect(shown('plan a planet', `${others(999)}planet`)).toEqual(['planet']);
    expect(shown('plan a planet', `${'other '.repeat(5_000)}planet`)).toEqual(['planet']);
    expect(shown('plan a planet', `${others(1_000)}planet`)).toEqual([]);
  });

  it('keeps a long word whole, and has no piece for one that is much too long', () => {
    const long = 'a'.repeat(200);
    expect(search(`x ${long} y`, 'aa')).toEqual([`x [aa]${'a'.repeat(198)}`]);
    expect(search('a'.repeat(1_000), 'a')).toEqual([]);
    expect(search(`a${'\u0301'.repeat(1_000)} b`, 'a')).toEqual([]);
    expect(search(`${'a'.repeat(1_000)}${GAP}`.repeat(5) + 'abc', 'a')).toEqual([
      expect.stringMatching(/^- .* \[a\]bc$/),
    ]);
    expect(findSnippets(FAMILY.repeat(1_000), FAMILY)[0]?.text.length).toBeLessThanOrEqual(160);
  });

  it.each([
    ['accents', `a${'\u0301'.repeat(1_500)}`, 'plan'],
    ['letters', 'b'.repeat(1_500), 'plan'],
    ['joined emoji', `👩${'\u200d👩'.repeat(600)}`, 'plan'],
  ])('does not cut a word or character with very many %s', (_name, long, expected) => {
    const value = `${long}c plan ${long}`;
    const start = value.indexOf(expected);
    const hits = [{ start: expected.length - 4, end: expected.length }];
    expect(findSnippets(value, 'plan')).toEqual([{ text: expected, start, hits }]);
  });
});

/** The CPU time of the faster of two runs. */
function cpuMs(run: () => void): number {
  const timedRun = (): number => {
    const start = process.cpuUsage();
    run();
    const { user, system } = process.cpuUsage(start);
    return (user + system) / 1_000;
  };
  return Math.min(timedRun(), timedRun());
}

describe('5 MB of text', () => {
  const fill = (part: string): string => part.repeat(Math.ceil(LARGE / part.length));
  const nested = (letter: string): string =>
    Array.from({ length: 18 }, (_, index) => letter.repeat(index + 1)).join(' ');

  it.each([
    ['one letter and a query of one word', fill('a'), 'a'.repeat(200)],
    ['one letter and a query of many words', fill('a'), nested('a')],
    ['one letter as words', fill('a '), 'a '.repeat(100)],
    ['one Japanese letter', fill('あ'), 'あ'],
    ['one Japanese letter and a query of one word', fill('あ'), 'あ'.repeat(200)],
    ['almost the query', fill(`${'あ'.repeat(199)}い`), 'あ'.repeat(200)],
    ['one accent', `a${fill('\u0301')}`, 'a\u0301'.repeat(100)],
    ['one emoji', fill(FAMILY), '👩 '.repeat(66)],
    ['one flag', fill('🇮🇩'), '🇮🇩'.repeat(50)],
    [
      'words that do not fit in 3 pieces',
      fill(`${[...'abcdefgh'].join(GAP)}${GAP}`),
      'a b c d e f g h',
    ],
    ['a sentence', fill('Mari kita rapat besok pagi di kantor. '), 'kantor besok mari '.repeat(11)],
  ])(
    'searches %s in less than 1 second of CPU time',
    (_name, value, query) => {
      expect(query.length).toBeLessThanOrEqual(200);
      expect(cpuMs(() => findSnippets(value, query))).toBeLessThan(MAX_CPU_MS);
    },
    60_000,
  );

  it.each([
    ['one paragraph', doc(p(fill('Mari kita rapat. ')))],
    ['one letter', doc(p(fill('a')))],
    [
      '100,000 paragraphs',
      { type: 'doc', content: Array.from({ length: 100_000 }, () => p('a'.repeat(50))) },
    ],
  ])(
    'reads %s in less than 1 second of CPU time',
    (_name, document) => {
      const limit = LARGE * 2;
      expect(documentToText(document, { limit }).text.length).toBeGreaterThanOrEqual(LARGE);
      expect(cpuMs(() => documentToText(document, { limit }))).toBeLessThan(MAX_CPU_MS);
      expect(cpuMs(() => documentToText(document))).toBeLessThan(MAX_CPU_MS);
    },
    60_000,
  );
});
