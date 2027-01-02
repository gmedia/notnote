import { describe, expect, it } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import { documentOutline, documentStats } from '../src/index';
import type { DocumentOutlineEntry } from '../src/index';

interface JsonNode {
  readonly type: string;
  readonly text?: string;
  readonly attrs?: Readonly<Record<string, unknown>>;
  readonly marks?: readonly unknown[];
  readonly content?: readonly unknown[];
}

const MAX_CPU_MS = 1_000;

const node = (type: string, ...content: readonly unknown[]): JsonNode => ({ type, content });
const text = (value: string, ...marks: readonly unknown[]): JsonNode =>
  marks.length === 0 ? { type: 'text', text: value } : { type: 'text', text: value, marks };
const heading = (level: number, ...content: readonly unknown[]): JsonNode => ({
  type: 'heading',
  attrs: { level },
  content,
});
const doc = (...content: readonly unknown[]): JsonNode => node('doc', ...content);
const h = (level: number, value = ''): JsonNode =>
  heading(level, ...(value === '' ? [] : [text(value)]));
const paragraph = (value: string): JsonNode => node('paragraph', text(value));

const outlineOf = (...content: readonly unknown[]): readonly DocumentOutlineEntry[] =>
  documentOutline(doc(...content));

const compact = (entries: readonly DocumentOutlineEntry[]) =>
  entries.map(({ level, text: value, path, children }) => ({ level, text: value, path, children }));

describe('documentOutline', () => {
  it('returns no entries for a document without headings', () => {
    expect(documentOutline({ type: 'doc' })).toEqual([]);
    expect(outlineOf(paragraph('a'), paragraph('b'))).toEqual([]);
  });

  it.each([1, 2, 3, 4, 5, 6])('reads a level %i heading', (level) => {
    expect(outlineOf(h(level, 'Title'))).toEqual([
      { level, text: 'Title', path: [0], children: 0 },
    ]);
  });

  it('normalises missing and invalid heading levels', () => {
    const cases: readonly (readonly [Readonly<Record<string, unknown>>, number])[] = [
      [{}, 1],
      [{ level: 0 }, 1],
      [{ level: -3 }, 1],
      [{ level: 7 }, 6],
      [{ level: 2.9 }, 2],
      [{ level: Number.NaN }, 1],
      [{ level: Number.POSITIVE_INFINITY }, 1],
      [{ level: '3' }, 1],
    ];
    for (const [attrs, expected] of cases) {
      const entries = outlineOf({ type: 'heading', attrs, content: [text('x')] });
      expect(entries[0]?.level).toBe(expected);
    }
  });

  it('reads plain text without marks or hard breaks and trims it', () => {
    expect(
      outlineOf(
        heading(
          1,
          text('Hello', { type: 'bold' }, { type: 'italic' }),
          text(' world', { type: 'link', attrs: { href: '/x' } }),
        ),
      )[0]?.text,
    ).toBe('Hello world');
    expect(outlineOf(heading(1, text('Line'), { type: 'hardBreak' }, text('break')))[0]?.text).toBe(
      'Line break',
    );
    expect(outlineOf(heading(1, text('  padded  ')))[0]?.text).toBe('padded');
    expect(outlineOf(heading(1, text(' \t ')))[0]?.text).toBe('');
    expect(outlineOf(h(1))[0]?.text).toBe('');
    expect(outlineOf(heading(1, text('')))[0]?.text).toBe('');
    expect(outlineOf(heading(1, { type: 'mention', attrs: { label: '@Bob' } }))[0]?.text).toBe(
      '@Bob',
    );
  });

  it('keeps the reading order and paths of headings in the document', () => {
    expect(
      compact(outlineOf(h(1, 'First'), node('paragraph', text('text')), h(2, 'Second'))),
    ).toEqual([
      { level: 1, text: 'First', path: [0], children: 1 },
      { level: 2, text: 'Second', path: [2], children: 0 },
    ]);
  });

  it('passes over blocks without text, which count no words either', () => {
    const others = [
      { type: 'tableOfContents' },
      { type: 'breadcrumb' },
      { type: 'equation', attrs: { expression: 'x^2' } },
      { type: 'video', attrs: { src: 'https://example.com/a', caption: 'Tour' } },
    ];
    expect(compact(outlineOf(...others, h(1, 'A'), ...others, h(2, 'B')))).toEqual([
      { level: 1, text: 'A', path: [4], children: 1 },
      { level: 2, text: 'B', path: [9], children: 0 },
    ]);
    expect(documentStats(doc(...others)).words).toBe(0);
  });

  it('nests a heading deeper than the previous one as its child', () => {
    expect(compact(outlineOf(h(1, 'A'), h(2, 'B'), h(3, 'C')))).toEqual([
      { level: 1, text: 'A', path: [0], children: 1 },
      { level: 2, text: 'B', path: [1], children: 1 },
      { level: 3, text: 'C', path: [2], children: 0 },
    ]);
  });

  it('handles skipped levels and closes open headings on the same or a lower level', () => {
    expect(compact(outlineOf(h(2, 'A'), h(4, 'B')))).toEqual([
      { level: 2, text: 'A', path: [0], children: 1 },
      { level: 4, text: 'B', path: [1], children: 0 },
    ]);
    expect(
      compact(outlineOf(h(2, 'A'), h(4, 'B'), h(3, 'C'), h(2, 'D'), h(1, 'E'), h(3, 'F'))),
    ).toEqual([
      { level: 2, text: 'A', path: [0], children: 2 },
      { level: 4, text: 'B', path: [1], children: 0 },
      { level: 3, text: 'C', path: [2], children: 0 },
      { level: 2, text: 'D', path: [3], children: 0 },
      { level: 1, text: 'E', path: [4], children: 1 },
      { level: 3, text: 'F', path: [5], children: 0 },
    ]);
    expect(compact(outlineOf(h(3, 'A'), h(2, 'B')))).toEqual([
      { level: 3, text: 'A', path: [0], children: 0 },
      { level: 2, text: 'B', path: [1], children: 0 },
    ]);
  });

  it('finds headings inside containers in reading order with their paths', () => {
    const document = doc(
      node('blockquote', h(2, 'quote')),
      node('bulletList', node('listItem', h(2, 'bullet'))),
      node('orderedList', node('listItem', h(2, 'ordered'))),
      node('taskList', node('taskItem', h(2, 'task'))),
      node('toggle', h(2, 'toggle')),
      node('callout', h(2, 'callout')),
      node('columns', node('column', h(2, 'col 1'), h(2, 'col 1b')), node('column', h(2, 'col 2'))),
      node(
        'table',
        node('tableRow', node('tableHeader', h(2, 'r1c1')), node('tableCell', h(2, 'r1c2'))),
        node('tableRow', node('tableCell', h(2, 'r2c1')), node('tableCell', h(2, 'r2c2'))),
      ),
    );
    expect(compact(documentOutline(document))).toEqual([
      { level: 2, text: 'quote', path: [0, 0], children: 0 },
      { level: 2, text: 'bullet', path: [1, 0, 0], children: 0 },
      { level: 2, text: 'ordered', path: [2, 0, 0], children: 0 },
      { level: 2, text: 'task', path: [3, 0, 0], children: 0 },
      { level: 2, text: 'toggle', path: [4, 0], children: 0 },
      { level: 2, text: 'callout', path: [5, 0], children: 0 },
      { level: 2, text: 'col 1', path: [6, 0, 0], children: 0 },
      { level: 2, text: 'col 1b', path: [6, 0, 1], children: 0 },
      { level: 2, text: 'col 2', path: [6, 1, 0], children: 0 },
      { level: 2, text: 'r1c1', path: [7, 0, 0, 0], children: 0 },
      { level: 2, text: 'r1c2', path: [7, 0, 1, 0], children: 0 },
      { level: 2, text: 'r2c1', path: [7, 1, 0, 0], children: 0 },
      { level: 2, text: 'r2c2', path: [7, 1, 1, 0], children: 0 },
    ]);
  });

  it('never takes headings from a code block', () => {
    const document = doc(
      h(1, 'before'),
      node('codeBlock', text('# not a heading'), h(2, 'hidden')),
      node('blockquote', node('codeBlock', h(2, 'hidden too'))),
      h(2, 'after'),
    );
    expect(compact(documentOutline(document))).toEqual([
      { level: 1, text: 'before', path: [0], children: 1 },
      { level: 2, text: 'after', path: [3], children: 0 },
    ]);
  });

  it('walks unknown nodes without throwing and still finds known containers', () => {
    const document = doc(
      node('widget', h(2, 'inside unknown')),
      node('blockquote', { type: 'chart', attrs: { src: 'x' } }, h(3, 'inside quote')),
      { type: 'emptyWidget' },
    );
    expect(compact(documentOutline(document))).toEqual([
      { level: 2, text: 'inside unknown', path: [0, 0], children: 1 },
      { level: 3, text: 'inside quote', path: [1, 1], children: 0 },
    ]);
  });

  it('handles a document nested 20,000 levels deep', () => {
    const depth = 20_000;
    let nested: JsonNode = h(2, 'deep');
    for (let level = 0; level < depth; level += 1) nested = node('blockquote', nested);
    const entries = documentOutline(doc(nested));
    expect(entries).toHaveLength(1);
    expect(entries[0]?.text).toBe('deep');
    expect(entries[0]?.path).toHaveLength(depth + 1);
    expect(entries[0]?.path.every((value) => value === 0)).toBe(true);
  });
});

const INVALID: readonly (readonly [string, unknown])[] = [
  ['undefined', undefined],
  ['null', null],
  ['a string', 'doc'],
  ['a list', []],
  ['another node', node('paragraph')],
  ['content that is not a list', { type: 'doc', content: 'x' }],
  ['a node without a type', doc({ content: [] })],
  ['a text without a text', doc(node('paragraph', { type: 'text' }))],
  ['a mark without a type', doc(node('paragraph', text('a', {})))],
  ['a mark of the document without a type', { type: 'doc', marks: [{}] }],
  ['a wrong node in an unknown one', doc(node('later', 1))],
];

describe('invalid documents', () => {
  it.each(INVALID)('rejects %s with invalid_document', (_name, value) => {
    for (const run of [documentOutline, documentStats]) {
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
});

describe('documentStats', () => {
  it('returns zeros for a document without text', () => {
    expect(documentStats({ type: 'doc' })).toEqual({
      words: 0,
      characters: 0,
      charactersWithoutSpaces: 0,
      readingMinutes: 0,
    });
    expect(documentStats(doc(node('paragraph')))).toEqual({
      words: 0,
      characters: 0,
      charactersWithoutSpaces: 0,
      readingMinutes: 0,
    });
  });

  it('counts words and characters of simple text', () => {
    expect(documentStats(doc(paragraph('Hello world')))).toEqual({
      words: 2,
      characters: 11,
      charactersWithoutSpaces: 10,
      readingMinutes: 1,
    });
  });

  it('does not join words across paragraphs but joins adjacent text nodes', () => {
    expect(documentStats(doc(paragraph('Hello'), paragraph('world'))).words).toBe(2);
    expect(
      documentStats(
        doc(node('paragraph', text('hel', { type: 'bold' }), text('lo', { type: 'italic' }))),
      ),
    ).toEqual({ words: 1, characters: 5, charactersWithoutSpaces: 5, readingMinutes: 1 });
  });

  it('treats hard breaks as word boundaries and not as text', () => {
    expect(
      documentStats(doc(node('paragraph', text('a'), { type: 'hardBreak' }, text('b')))),
    ).toEqual({ words: 2, characters: 2, charactersWithoutSpaces: 2, readingMinutes: 1 });
  });

  it('counts runs of letters and digits and splits on punctuation', () => {
    expect(documentStats(doc(paragraph('abc123'))).words).toBe(1);
    expect(documentStats(doc(paragraph('123 456'))).words).toBe(2);
    expect(documentStats(doc(paragraph('hello,world'))).words).toBe(2);
    expect(documentStats(doc(paragraph("don't"))).words).toBe(2);
    expect(documentStats(doc(paragraph('a-b_c'))).words).toBe(3);
  });

  it('excludes whitespace from charactersWithoutSpaces', () => {
    expect(documentStats(doc(paragraph(' a\tb\nc\r\nd\u00a0e ')))).toEqual({
      words: 5,
      characters: 12,
      charactersWithoutSpaces: 5,
      readingMinutes: 1,
    });
  });

  it('counts code points, not UTF-16 units, including emoji and combining marks', () => {
    expect(documentStats(doc(paragraph('😀')))).toEqual({
      words: 0,
      characters: 1,
      charactersWithoutSpaces: 1,
      readingMinutes: 0,
    });
    expect(documentStats(doc(paragraph('a😀b')))).toEqual({
      words: 2,
      characters: 3,
      charactersWithoutSpaces: 3,
      readingMinutes: 1,
    });
    expect(documentStats(doc(paragraph('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}')))).toEqual({
      words: 0,
      characters: 5,
      charactersWithoutSpaces: 5,
      readingMinutes: 0,
    });
    expect(documentStats(doc(paragraph('e\u0301')))).toEqual({
      words: 1,
      characters: 2,
      charactersWithoutSpaces: 2,
      readingMinutes: 1,
    });
    expect(documentStats(doc(paragraph('e\u0301x'))).words).toBe(1);
    expect(documentStats(doc(paragraph('\u0301'))).words).toBe(0);
  });

  it.each([
    ['Han', '\u65e5\u672c\u8a9e', 3],
    ['Hiragana', 'こんにちは', 5],
    ['Katakana', 'カタカナ', 4],
    ['Hangul', '안녕하세요', 5],
    ['halfwidth Katakana', 'ｶﾀｶﾅ', 4],
    ['mixed Latin and Han', 'abc漢def', 3],
    ['Han with punctuation', '日本語、です。', 5],
    ['Katakana with prolonged sound mark', 'コーヒー', 4],
    ['Han with spaces', '日本 語', 3],
  ])('counts %s as one word per character', (_name, value, words) => {
    const stats = documentStats(doc(paragraph(value)));
    expect(stats.words).toBe(words);
    expect(stats.characters).toBe([...value].length);
    expect(stats.charactersWithoutSpaces).toBe([...value].filter((char) => char !== ' ').length);
  });

  it('counts code blocks in characters but not in words', () => {
    expect(documentStats(doc(paragraph('one'), node('codeBlock', text('code block'))))).toEqual({
      words: 1,
      characters: 13,
      charactersWithoutSpaces: 12,
      readingMinutes: 1,
    });
    expect(documentStats(doc(node('codeBlock', text('code block'))))).toEqual({
      words: 0,
      characters: 10,
      charactersWithoutSpaces: 9,
      readingMinutes: 0,
    });
  });

  it('counts inline code marks in words and characters', () => {
    expect(
      documentStats(doc(node('paragraph', text('run', { type: 'code' }), text(' now')))),
    ).toEqual({ words: 2, characters: 7, charactersWithoutSpaces: 6, readingMinutes: 1 });
  });

  it('walks unknown nodes and counts their text nodes', () => {
    const document = doc(
      node('mystery', text('alpha'), text(' beta')),
      node('other', node('paragraph', text('gamma'))),
    );
    expect(documentStats(document)).toEqual({
      words: 3,
      characters: 15,
      charactersWithoutSpaces: 14,
      readingMinutes: 1,
    });
  });

  it.each([
    [0, 0],
    [1, 1],
    [200, 1],
    [201, 2],
    [400, 2],
    [401, 3],
  ])('rounds %i words up to %i reading minutes', (wordCount, minutes) => {
    const words = Array.from({ length: wordCount }, () => 'w').join(' ');
    const document = wordCount === 0 ? doc() : doc(paragraph(words));
    const stats = documentStats(document);
    expect(stats.words).toBe(wordCount);
    expect(stats.readingMinutes).toBe(minutes);
  });

  it('handles a document nested 20,000 levels deep', () => {
    const depth = 20_000;
    let nested: JsonNode = node('paragraph', text('one two'));
    for (let level = 0; level < depth; level += 1) nested = node('blockquote', nested);
    expect(documentStats(doc(nested))).toEqual({
      words: 2,
      characters: 7,
      charactersWithoutSpaces: 6,
      readingMinutes: 1,
    });
  });
});

/** The same numbers in every run. */
function createRandom(seed: number): (max: number) => number {
  let state = seed;
  return (max) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * max);
  };
}

const HEADING_TEXTS = ['Intro', '  Plan  ', '日本', '', 'A\u0301 B'];

function randomContent(random: (max: number) => number, depth: number): JsonNode[] {
  const count = random(4);
  const nodes: JsonNode[] = [];
  for (let index = 0; index < count; index += 1) nodes.push(randomNode(random, depth));
  return nodes;
}

function randomHeading(random: (max: number) => number): JsonNode {
  const value = HEADING_TEXTS[random(HEADING_TEXTS.length)] ?? '';
  if (random(3) === 0) {
    return heading(
      1 + random(6),
      text(value, { type: 'bold' }),
      { type: 'hardBreak' },
      text('tail'),
    );
  }
  return value === '' ? heading(1 + random(6)) : heading(1 + random(6), text(value));
}

function randomNode(random: (max: number) => number, depth: number): JsonNode {
  if (depth >= 4) {
    switch (random(4)) {
      case 0:
        return randomHeading(random);
      case 1:
        return node('paragraph', text('p'));
      case 2:
        return text('inline');
      default:
        return { type: 'hardBreak' };
    }
  }
  switch (random(11)) {
    case 0:
      return randomHeading(random);
    case 1:
      return node('paragraph', text('p'));
    case 2:
      return text('inline');
    case 3:
      return { type: 'hardBreak' };
    case 4:
      return node('blockquote', ...randomContent(random, depth + 1));
    case 5:
      return node('bulletList', node('listItem', ...randomContent(random, depth + 1)));
    case 6:
      return node('toggle', ...randomContent(random, depth + 1));
    case 7:
      return node('callout', ...randomContent(random, depth + 1));
    case 8:
      return node(
        'columns',
        node('column', ...randomContent(random, depth + 1)),
        node('column', ...randomContent(random, depth + 1)),
      );
    case 9:
      return node(
        'table',
        node('tableRow', node('tableCell', ...randomContent(random, depth + 1))),
      );
    default:
      return node('widget', ...randomContent(random, depth + 1));
  }
}

function expectedHeadings(
  content: readonly unknown[],
  path: readonly number[],
  inCodeBlock: boolean,
  out: { readonly level: number; readonly text: string; readonly path: readonly number[] }[],
): void {
  content.forEach((value, index) => {
    const current = value as JsonNode;
    const childPath = [...path, index];
    const code = inCodeBlock || current.type === 'codeBlock';
    if (current.type === 'heading' && !code) {
      const level = typeof current.attrs?.level === 'number' ? current.attrs.level : 1;
      let plain = '';
      for (const child of current.content ?? []) {
        const item = child as JsonNode;
        if (item.type === 'hardBreak') plain += ' ';
        else if (typeof item.text === 'string') plain += item.text;
      }
      out.push({ level, text: plain.trim(), path: childPath });
    }
    if (Array.isArray(current.content)) {
      expectedHeadings(current.content, childPath, code, out);
    }
  });
}

describe('random documents', () => {
  it('lists every heading in document reading order', () => {
    for (let seed = 1; seed <= 100; seed += 1) {
      const random = createRandom(seed);
      const document = doc(...randomContent(random, 0));
      const expected: {
        readonly level: number;
        readonly text: string;
        readonly path: readonly number[];
      }[] = [];
      expectedHeadings(document.content ?? [], [], false, expected);
      const outline = documentOutline(document);
      expect(outline.map(({ level, text: value, path }) => ({ level, text: value, path }))).toEqual(
        expected,
      );
      const stats = documentStats(document);
      expect(Number.isInteger(stats.words)).toBe(true);
      expect(stats.words).toBeGreaterThanOrEqual(0);
      expect(stats.characters).toBeGreaterThanOrEqual(stats.charactersWithoutSpaces);
      expect(stats.charactersWithoutSpaces).toBeGreaterThanOrEqual(0);
      expect(stats.readingMinutes).toBe(stats.words === 0 ? 0 : Math.ceil(stats.words / 200));
    }
  });
});

describe('performance', () => {
  it('handles 50,000 text nodes in less than 1 second of CPU time', () => {
    const document = doc(
      ...Array.from({ length: 50_000 }, (_, index) =>
        index % 5 === 0
          ? heading(2, text(`Heading ${index}`))
          : node('paragraph', text(`Some words here ${index}`)),
      ),
    );
    const cpuMs = (run: () => unknown): number => {
      const timedRun = (): number => {
        const start = process.cpuUsage();
        run();
        const { user, system } = process.cpuUsage(start);
        return (user + system) / 1_000;
      };
      timedRun();
      return Math.min(timedRun(), timedRun());
    };
    expect(documentOutline(document)).toHaveLength(10_000);
    expect(documentStats(document).words).toBeGreaterThan(0);
    expect(cpuMs(() => documentOutline(document))).toBeLessThan(MAX_CPU_MS);
    expect(cpuMs(() => documentStats(document))).toBeLessThan(MAX_CPU_MS);
  }, 60_000);
});
