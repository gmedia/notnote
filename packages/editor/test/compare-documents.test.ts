import { describe, expect, it } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import { BLOCK_STATES, compareDocuments } from '../src/index';
import type { BlockChange, CompareOptions, ComparedBlock, DocumentComparison } from '../src/index';

const MAX_CPU_MS = 2_000;
const LARGE = 10_000;
const FAMILY = '👨‍👩‍👧';

interface JsonNode {
  readonly type: string;
  readonly text?: string;
  readonly attrs?: Readonly<Record<string, unknown>>;
  readonly marks?: readonly unknown[];
  readonly content?: readonly JsonNode[];
}

const node = (type: string, ...content: readonly JsonNode[]): JsonNode => ({ type, content });
const withAttrs = (attrs: Readonly<Record<string, unknown>>, value: JsonNode): JsonNode => ({
  ...value,
  attrs,
});
const text = (value: string, ...marks: readonly string[]): JsonNode => ({
  type: 'text',
  text: value,
  marks: marks.map((type) => ({ type })),
});
const p = (value: string): JsonNode => node('paragraph', ...(value === '' ? [] : [text(value)]));
const item = (...content: readonly JsonNode[]): JsonNode => node('listItem', ...content);
const list = (...items: readonly JsonNode[]): JsonNode => node('bulletList', ...items);
const cell = (value: string): JsonNode => node('tableCell', p(value));
const row = (...values: readonly string[]): JsonNode => node('tableRow', ...values.map(cell));
const doc = (...content: readonly JsonNode[]): JsonNode => node('doc', ...content);

/** What each state is when the documents are swapped. */
const OPPOSITES = {
  same: 'same',
  added: 'removed',
  removed: 'added',
  changed: 'changed',
  moved: 'moved',
} as const;
const SIGNS = { same: '=', added: '+', removed: '-', changed: '~', moved: '>' } as const;

/** One line for each block: its state, depth and type, and what changed. */
function lines({ blocks }: DocumentComparison): readonly string[] {
  return blocks.map(({ state, depth, before, after, changes, parts }) => {
    const type = (after ?? before)?.node.type ?? '';
    const words = parts.map((part) => `${SIGNS[part.state]}[${part.text}]`).join('');
    return [`${SIGNS[state]}${depth}`, type, changes.join('+'), words].filter(Boolean).join(' ');
  });
}

const shown = (before: readonly JsonNode[], after: readonly JsonNode[]): readonly string[] =>
  lines(compareDocuments(doc(...before), doc(...after)));

type Blocks = readonly JsonNode[];

const equation = (expression: string): JsonNode => withAttrs({ expression }, { type: 'equation' });
const video = (src: string, caption: string | null): JsonNode =>
  withAttrs({ src, caption }, { type: 'video' });

const BLOCK_CASES: readonly (readonly [string, Blocks, Blocks, readonly string[]])[] = [
  [
    'the formula of an equation and the caption of a video',
    [{ type: 'tableOfContents' }, equation('x'), video('https://example.com/a', null), p('end')],
    [{ type: 'tableOfContents' }, equation('y'), video('https://example.com/a', 'A'), p('end')],
    ['=0 tableOfContents', '~0 equation attributes', '~0 video attributes', '=0 paragraph'],
  ],
  ['an added block', [p('a')], [p('a'), p('b')], ['=0 paragraph', '+0 paragraph']],
  ['a removed block', [p('a'), p('b')], [p('b')], ['-0 paragraph', '=0 paragraph']],
  [
    'a removed block before an added one in its place',
    [p('a'), p('one'), p('b')],
    [p('a'), { type: 'horizontalRule' }, p('b')],
    ['=0 paragraph', '-0 paragraph', '+0 horizontalRule', '=0 paragraph'],
  ],
  [
    'a changed block between equal ones',
    [p('x'), p('x'), p('x'), p('x')],
    [p('x'), p('x y'), p('x'), p('x z')],
    ['=0 paragraph', '~0 paragraph text =[x]+[ y]', '=0 paragraph', '~0 paragraph text =[x]+[ z]'],
  ],
  [
    'changed blocks between empty ones',
    [p('one two three'), p(''), p('gone'), p(''), p('four five six'), p('')],
    [p('one two 3'), p(''), p('four five 6'), p('')],
    [
      '~0 paragraph text =[one two ]-[three]+[3]',
      '=0 paragraph',
      '-0 paragraph',
      '-0 paragraph',
      '~0 paragraph text =[four five ]-[six]+[6]',
      '=0 paragraph',
    ],
  ],
  [
    'a block in a list',
    [list(item(p('milk')), item(p('eggs and ham')))],
    [list(item(p('milk')), item(p('eggs and jam')))],
    [
      '=0 bulletList',
      '=1 listItem',
      '=2 paragraph',
      '=1 listItem',
      '~2 paragraph text =[eggs and ]-[ham]+[jam]',
    ],
  ],
  [
    'a block in a toggle',
    [node('toggle', p('title'), p('old text'))],
    [node('toggle', p('title'), p('new text'))],
    ['=0 toggle', '=1 paragraph', '~1 paragraph text -[old]+[new]=[ text]'],
  ],
  [
    'the text and the icon of a callout',
    [withAttrs({ icon: '🔥' }, node('callout', p('one'), p('two')))],
    [withAttrs({ icon: '💡' }, node('callout', p('one'), p('2')))],
    ['~0 callout attributes', '=1 paragraph', '~1 paragraph text -[two]+[2]'],
  ],
  [
    'two cells of a table',
    [node('table', row('a', '1', '2'), row('b', '', ''))],
    [node('table', row('a', '3', '4'), row('b', '', ''))],
    [
      '=0 table',
      '=1 tableRow',
      ...['=2 tableCell', '=3 paragraph', '=2 tableCell', '~3 paragraph text -[1]+[3]'],
      ...['=2 tableCell', '~3 paragraph text -[2]+[4]'],
      '=1 tableRow',
      ...['=2 tableCell', '=3 paragraph', '=2 tableCell', '=3 paragraph'],
      ...['=2 tableCell', '=3 paragraph'],
    ],
  ],
  [
    'a removed list with its items',
    [p('a'), list(item(p('b')))],
    [p('a')],
    ['=0 paragraph', '-0 bulletList', '-1 listItem', '-2 paragraph'],
  ],
];

const CHANGE_CASES: readonly (readonly [string, JsonNode, JsonNode, readonly BlockChange[]])[] = [
  ['marks', p('ab'), node('paragraph', text('a', 'bold'), text('b')), ['marks']],
  ['the type', p('a'), withAttrs({ level: 1 }, node('heading', text('a'))), ['type']],
  ['the type of a list', list(item(p('a'))), node('orderedList', item(p('a'))), ['type']],
  [
    'an attribute',
    withAttrs({ level: 1 }, node('heading', text('a'))),
    withAttrs({ level: 2 }, node('heading', text('a'))),
    ['attributes'],
  ],
  [
    'an attribute of an empty block',
    withAttrs({ align: 'left' }, p('')),
    withAttrs({ align: 'right' }, p('')),
    ['attributes'],
  ],
  [
    'the type and an attribute that both types have',
    withAttrs({ align: 'left' }, p('a')),
    withAttrs({ align: 'right', level: 1 }, node('heading', text('a'))),
    ['type', 'attributes'],
  ],
  [
    'the address of an image',
    withAttrs({ src: 'https://example.com/a' }, node('image')),
    withAttrs({ src: 'https://example.com/b' }, node('image')),
    ['attributes'],
  ],
  [
    'the text and marks of other text',
    p('one two'),
    node('paragraph', text('one', 'bold'), text(' two three')),
    ['marks', 'text'],
  ],
  ['only the text next to marks', p('one'), node('paragraph', text('one'), text(' 2')), ['text']],
  [
    'a line break that was a character',
    p('a\nb'),
    node('paragraph', text('a'), node('hardBreak'), text('b')),
    ['content'],
  ],
  [
    'the person of a mention with the same name',
    node('paragraph', withAttrs({ id: '1', label: 'Ani' }, node('mention'))),
    node('paragraph', withAttrs({ id: '2', label: 'Ani' }, node('mention'))),
    ['content'],
  ],
  [
    'the marks of a node without text',
    node('paragraph', { type: 'formula', marks: [] }, text('a')),
    node('paragraph', { type: 'formula', marks: [{ type: 'bold' }] }, text('a')),
    ['marks'],
  ],
  [
    'a block in an unknown node',
    withAttrs({ a: 1 }, node('later', p('a'))),
    withAttrs({ a: 1 }, node('later', p('b'))),
    ['content'],
  ],
  [
    'an attribute of an unknown node',
    withAttrs({ a: { b: 1 } }, node('later')),
    withAttrs({ a: { b: 2 } }, node('later')),
    ['attributes'],
  ],
];

const SAME_CASES: readonly (readonly [string, JsonNode, JsonNode])[] = [
  ['text in one or more nodes', p('ab'), node('paragraph', text('a'), text('b'))],
  [
    'another order of marks',
    node('paragraph', text('a', 'bold', 'italic')),
    node('paragraph', text('a', 'italic', 'bold')),
  ],
  [
    'another order of keys',
    withAttrs({ a: 1, b: { c: 1, d: 2 } }, node('later')),
    withAttrs({ b: { d: 2, c: 1 }, a: 1 }, node('later')),
  ],
  ['lists that are empty or not there', { type: 'paragraph' }, p('')],
];

const TEXT_CASES: readonly (readonly [string, string, string, string])[] = [
  ['a word', 'Mari rapat besok', 'Mari kita rapat besok', '=[Mari ]+[kita ]=[rapat besok]'],
  ['part of a word', 'one planned day', 'one planning day', '=[one ]-[planned]+[planning]=[ day]'],
  ['a word with an apostrophe', 'I don’t', 'I won’t', '=[I ]-[don’t]+[won’t]'],
  ['words next to each other', 'a b c', 'x y c', '-[a b]+[x y]=[ c]'],
  ['punctuation', 'yes, no', 'yes; no', '=[yes]-[,]+[;]=[ no]'],
  ['Japanese', '今日は会議です', '明日は会議です', '-[今]+[明]=[日は会議です]'],
  ['Thai', 'กขค', 'กคค', '=[ก]-[ข]+[ค]=[ค]'],
  ['one emoji of a family', `a ${FAMILY} b`, 'a 👨‍👩‍👦 b', `=[a ]-[${FAMILY}]+[👨‍👩‍👦]=[ b]`],
  ['a skin tone', '👍', '👍🏽', '-[👍]+[👍🏽]'],
  ['flags', '🇮🇩🇯🇵', '🇯🇵', '-[🇮🇩]=[🇯🇵]'],
  ['an accent of its own', 'か', 'か\u3099', '-[か]+[か\u3099]'],
  ['a line end', 'a\r\nb', 'a\nb', '=[a]-[\r\n]+[\n]=[b]'],
  ['a new text', '', 'new', '+[new]'],
];

const MOVE_CASES: readonly (readonly [string, Blocks, Blocks, readonly string[]])[] = [
  [
    'a unique block',
    [p('a'), p('b'), p('c')],
    [p('c'), p('a'), p('b')],
    ['>0 paragraph', '=0 paragraph', '=0 paragraph'],
  ],
  [
    'a block into a toggle',
    [p('in'), p('x')],
    [node('toggle', p('title'), p('in')), p('x')],
    ['+0 toggle', '+1 paragraph', '>1 paragraph', '=0 paragraph'],
  ],
  [
    'a list, but not what is in it',
    [list(item(p('a')), item(p(''))), p('b'), p('c')],
    [p('b'), p('c'), list(item(p('a')), item(p('')))],
    [
      ...['=0 paragraph', '=0 paragraph', '>0 bulletList'],
      ...['=1 listItem', '=2 paragraph', '=1 listItem', '=2 paragraph'],
    ],
  ],
  [
    'no block that one document has twice',
    [p('a'), p('b'), p('c')],
    [p('b'), p('c'), p('a'), p('a')],
    ['-0 paragraph', '=0 paragraph', '=0 paragraph', '+0 paragraph', '+0 paragraph'],
  ],
  [
    'no empty paragraph',
    [p(''), p('a'), p('b')],
    [p('a'), p('b'), p('')],
    ['-0 paragraph', '=0 paragraph', '=0 paragraph', '+0 paragraph'],
  ],
  [
    'a block to where another one was removed',
    [p('a'), p('b'), p('c'), p('d')],
    [p('new'), p('b'), p('c'), p('a')],
    ['+0 paragraph', '=0 paragraph', '=0 paragraph', '-0 paragraph', '>0 paragraph'],
  ],
];

/** Every block with its path, read without the code that is tested. */
function blocksOf(root: JsonNode, path: readonly number[] = []): readonly ComparedBlockPlace[] {
  if (['paragraph', 'heading', 'codeBlock', 'later'].includes(root.type)) return [];
  return (root.content ?? []).flatMap((child, index) => {
    const childPath = [...path, index];
    return [{ node: child, path: childPath }, ...blocksOf(child, childPath)];
  });
}

interface ComparedBlockPlace {
  readonly node: JsonNode;
  readonly path: readonly number[];
}

const textOf = ({ text: own = '', content = [] }: JsonNode): string =>
  own + content.map(textOf).join('');
const jsonOf = (value: unknown): string => JSON.stringify(value);
const joined = ({ parts }: ComparedBlock, without: 'added' | 'removed'): string =>
  parts.map((part) => (part.state === without ? '' : part.text)).join('');
const byJson = (values: readonly unknown[]): readonly string[] => values.map(jsonOf).sort();

/** The ends of all parts that one text has. */
function endsOf({ parts }: ComparedBlock, without: 'added' | 'removed'): readonly number[] {
  let end = 0;
  return parts
    .filter(({ state }) => state !== without)
    .map(({ text: { length } }) => (end += length));
}

/** Checks every rule that holds for all documents. */
function check(before: JsonNode, after: JsonNode, options?: CompareOptions): DocumentComparison {
  const result = compareDocuments(before, after, options);
  const [old, current] = [blocksOf(before), blocksOf(after)];
  const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
  const countOf = (places: readonly ComparedBlockPlace[], value: unknown): number =>
    places.filter((place) => jsonOf(place.node) === jsonOf(value)).length;

  const inAfter = result.blocks.flatMap((block) => (block.after === null ? [] : [block.after]));
  const inBefore = result.blocks.flatMap((block) => (block.before === null ? [] : [block.before]));
  expect(inAfter).toEqual(current);
  expect(byJson(inBefore)).toEqual(byJson(old));

  for (const block of result.blocks) {
    const { state, depth, changes, parts } = block;
    expect(depth).toBe(((block.after ?? block.before)?.path.length ?? 0) - 1);
    expect(state === 'added').toBe(block.before === null);
    expect(state === 'removed').toBe(block.after === null);
    expect(state === 'changed').toBe(changes.length > 0);
    if (block.before === null || block.after === null) continue;
    const [from, to] = [block.before.node, block.after.node];
    if (state === 'moved') {
      expect(jsonOf(from)).toBe(jsonOf(to));
      expect([countOf(old, from), countOf(current, from)]).toEqual([1, 1]);
      expect(jsonOf(from)).not.toBe(jsonOf(p('')));
    }
    if (from.type === 'paragraph' || from.type === 'heading') {
      expect(state === 'changed').toBe(jsonOf(from) !== jsonOf(to));
      if (state !== 'changed') continue;
      expect(changes.includes('text')).toBe(textOf(from) !== textOf(to));
      for (const [value, without] of [
        [textOf(from), 'added'],
        [textOf(to), 'removed'],
      ] as const) {
        expect(joined(block, without)).toBe(value);
        const borders = Array.from(segmenter.segment(value), ({ index }) => index);
        const allowed = new Set([...borders, value.length]);
        expect(endsOf(block, without).every((end) => allowed.has(end))).toBe(true);
      }
    } else {
      expect(parts).toEqual([]);
    }
  }

  for (const state of BLOCK_STATES) {
    expect(result.counts[state]).toBe(result.blocks.filter((b) => b.state === state).length);
  }
  expect(result.isSame).toBe(jsonOf(before) === jsonOf(after));

  const swapped = compareDocuments(after, before, options);
  expect(byJson(swapped.blocks.map((block) => entryOf(block)))).toEqual(
    byJson(
      result.blocks.map((block) => {
        const { state, before: from, after: to, parts } = block;
        const pieces = parts.map((part) => ({ ...part, state: OPPOSITES[part.state] }));
        return entryOf({
          ...block,
          state: OPPOSITES[state],
          before: to,
          after: from,
          parts: pieces,
        });
      }),
    ),
  );
  return result;
}

/** A block without what depends on the order of the documents. Removed parts come first. */
function entryOf({ state, before, after, changes, parts }: ComparedBlock): unknown {
  const of = (state: string): readonly string[] =>
    parts.filter((part) => part.state === state).map((part) => part.text);
  return [state, before?.path, after?.path, changes, of('same'), of('added'), of('removed')];
}

describe('compareDocuments', () => {
  it.each(BLOCK_CASES)('shows %s', (_name, before, after, expected) => {
    expect(shown(before, after)).toEqual(expected);
    check(doc(...before), doc(...after));
  });

  it.each(CHANGE_CASES)('says that %s changed', (_name, before, after, expected) => {
    for (const [from, to] of [
      [before, after],
      [after, before],
    ] as const) {
      const { blocks, counts } = compareDocuments(doc(p('x'), from), doc(p('x'), to));
      expect(counts).toMatchObject({ added: 0, removed: 0, changed: 1, moved: 0 });
      expect(blocks.find(({ state }) => state === 'changed')?.changes).toEqual(expected);
    }
  });

  it.each(SAME_CASES)('ignores %s', (_name, before, after) => {
    expect(compareDocuments(doc(before), doc(after)).isSame).toBe(true);
  });

  it.each(TEXT_CASES)('compares %s', (_name, before, after, expected) => {
    expect(shown([p(before)], [p(after)])).toEqual([`~0 paragraph text ${expected}`]);
    check(doc(p(before)), doc(p(after)));
  });

  it.each(MOVE_CASES)('moves %s', (_name, before, after, expected) => {
    expect(shown(before, after)).toEqual(expected);
    check(doc(...before), doc(...after));
  });

  it('gives the nodes of the documents and their paths', () => {
    const [before, after] = [doc(list(item(p('a b')))), doc(p('x'), list(item(p('a c'))))];
    const changed = compareDocuments(before, after).blocks.find((b) => b.state === 'changed');
    expect(changed?.before?.path).toEqual([0, 0, 0]);
    expect(changed?.after?.path).toEqual([1, 0, 0]);
    expect(changed?.before?.node).toBe(before.content?.[0]?.content?.[0]?.content?.[0]);
  });

  it('says when only the document node is different', () => {
    const result = compareDocuments(doc(p('a')), withAttrs({ wide: true }, doc(p('a'))));
    expect(result).toMatchObject({ isSame: false, documentChanges: ['attributes'] });
    expect(result.counts.same).toBe(1);
  });

  it.each([
    ['null', null],
    ['a list', []],
    ['another node', p('a')],
    ['a node without a type', { type: 'doc', content: [{}] }],
    ['content that is not a list', { type: 'doc', content: 'a' }],
    ['a text without a text', { type: 'doc', content: [node('paragraph', { type: 'text' })] }],
    ['a mark without a type', { type: 'doc', content: [{ ...p('a'), marks: [{}] }] }],
    ['a wrong node in an unknown one', { type: 'doc', content: [{ type: 'later', content: [1] }] }],
  ])('throws for %s', (_name, value) => {
    for (const run of [
      () => compareDocuments(value, doc()),
      () => compareDocuments(doc(), value),
    ]) {
      expect(run).toThrow(NotNoteError);
      expect(run).toThrow(expect.objectContaining({ code: 'invalid_document' }));
    }
  });

  it('compares 20,000 nested blocks', () => {
    const nest = (value: string): JsonNode => {
      let nested = p(value);
      for (let depth = 0; depth < 20_000; depth += 1) nested = node('blockquote', nested);
      return doc(nested);
    };
    const result = compareDocuments(nest('a'), nest('b'));
    expect(result.counts).toEqual({ same: 200, added: 0, removed: 0, changed: 1, moved: 0 });
    expect(result.isCoarse).toBe(true);
    expect(compareDocuments(nest('a'), nest('a')).isSame).toBe(true);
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

const WORDS = ['a', 'b', 'rapat', 'besok', FAMILY, '🇮🇩', '会議', 'é', 'e\u0301', ',', '\r\n', '👍🏽'];

function randomBlock(random: (max: number) => number, depth = 0): JsonNode {
  const words = Array.from({ length: random(6) }, () => WORDS[random(WORDS.length)] ?? '');
  const value = words.join(random(3) === 0 ? '' : ' ');
  const children = (): readonly JsonNode[] =>
    Array.from({ length: 1 + random(3) }, () => randomBlock(random, depth + 1));
  switch (depth > 2 ? random(6) : random(10)) {
    case 0:
      return withAttrs({ level: 1 + random(3) }, node('heading', ...(p(value).content ?? [])));
    case 1:
      return value === '' ? p('') : node('paragraph', text(value, 'bold'));
    case 6:
      return list(...children().map((child) => item(child)));
    case 7:
      return node('toggle', ...children());
    case 8:
      return node('table', row(value, 'a'), row('b', value));
    case 9:
      return node('later', ...children());
    default:
      return p(value);
  }
}

function randomEdit(blocks: Blocks, random: (max: number) => number, depth = 0): Blocks {
  const result = blocks.map((block) => {
    if (random(4) !== 0 || block.content === undefined || block.type === 'later') return block;
    const isText = block.type === 'paragraph' || block.type === 'heading';
    if (isText) return { ...block, content: p(`${textOf(block)} ${random(9)}`).content ?? [] };
    return block.type === 'toggle'
      ? { ...block, content: randomEdit(block.content, random, depth + 1) }
      : block;
  });
  for (let edits = random(4); edits > 0; edits -= 1) {
    const [taken] = result.splice(random(result.length), 1);
    const place = random(result.length + 1);
    if (random(2) === 0) result.splice(place, 0, randomBlock(random, depth));
    else if (taken !== undefined) result.splice(place, 0, taken);
  }
  return result;
}

describe('compareDocuments with random documents', () => {
  it.each([
    ['', {}, 0],
    [' with little work', { maxWork: 1_000 }, 50],
    [' with no work', { maxWork: 0 }, 200],
  ])(
    'keeps every rule for 500 pairs%s',
    (_name, options, minCoarse) => {
      const random = createRandom(472);
      const total = { same: 0, added: 0, removed: 0, changed: 0, moved: 0 };
      let coarse = 0;
      for (let pair = 0; pair < 500; pair += 1) {
        const before = Array.from({ length: random(9) }, () => randomBlock(random));
        const after =
          random(5) === 0
            ? Array.from({ length: random(9) }, () => randomBlock(random))
            : randomEdit(before, random);
        const { counts, isCoarse } = check(doc(...before), doc(...after), options);
        for (const state of BLOCK_STATES) total[state] += counts[state];
        if (isCoarse) coarse += 1;
        expect(compareDocuments(doc(...before), doc(...before), options).isSame).toBe(true);
      }
      expect(Math.min(...Object.values(total))).toBeGreaterThan(100);
      expect(coarse).toBeGreaterThanOrEqual(minCoarse);
      if (minCoarse === 0) expect(coarse).toBe(0);
    },
    60_000,
  );
});

/** The CPU time of the faster of two runs. */
function cpuMs(run: () => void): number {
  const times = [0, 1].map(() => {
    const start = process.threadCpuUsage();
    run();
    const { user, system } = process.threadCpuUsage(start);
    return (user + system) / 1_000;
  });
  return Math.min(...times);
}

describe('compareDocuments with 10,000 blocks', () => {
  const random = createRandom(1);
  const sentence = (): string =>
    Array.from({ length: 15 }, () => `w${random(3_000).toString(36)}`).join(' ');
  const base = Array.from({ length: LARGE }, sentence);
  const equal = Array.from({ length: LARGE }, () => 'the same text');
  const empty = equal.map(() => '');
  const edit = (values: readonly string[]): readonly string[] => {
    const result = [...values];
    for (let index = 0; index < 500; index += 1) {
      const place = random(result.length);
      if (index % 4 === 0) result[place] = `${result[place] ?? ''} ${index}`;
      else if (index % 4 === 1) result.splice(place, 1);
      else if (index % 4 === 2) result.splice(place, 0, sentence());
      else result.splice(random(LARGE - 200), 0, ...result.splice(place, 1));
    }
    return result;
  };

  it.each([
    ['500 changes', base, edit(base), 9_500],
    ['500 changes in equal blocks', equal, edit(equal), 9_500],
    ['only equal blocks', equal, equal, LARGE],
    ['500 fewer empty blocks', ['a', ...empty], ['b', ...empty.slice(500)], 9_500],
    ['no equal block', base, base.map(sentence), 0],
    ['a new word in every block', base, base.map((value) => `${value} new`), 0],
    ['the blocks in reverse', base, [...base].reverse(), 1],
  ])(
    'needs less than 2 seconds of CPU time for %s',
    (_name, before, after, minSame) => {
      const [old, current] = [doc(...before.map(p)), doc(...after.map(p))];
      let result = compareDocuments(doc(), doc());
      expect(cpuMs(() => (result = compareDocuments(old, current)))).toBeLessThan(MAX_CPU_MS);
      expect(result.counts.same).toBeGreaterThanOrEqual(minSame);
      expect(result.blocks.flatMap((block) => block.after?.path ?? [])).toEqual(
        after.map((_, i) => i),
      );
      const { same, changed, moved, removed } = result.counts;
      expect(same + changed + moved + removed).toBe(before.length);
    },
    60_000,
  );
});
