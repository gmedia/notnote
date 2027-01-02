import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BLOCK_TYPES } from '@notnote/shared';
import type { BlockType, RichTextAnnotations, RichTextSpan } from '@notnote/shared';
import {
  blocksToDocument,
  documentToBlocks,
  isInlineColor,
  markdownToBlocks,
  markdownToDocument,
} from '../src/index';
import type { EditorNode, MarkdownBlock } from '../src/index';

const MAX_LARGE_CPU_MS = 6_000;
const TIMEOUT_MS = 60_000;
const ADDRESS = 'https://example.com/a';

type Format = Partial<RichTextAnnotations>;
type Text = string | readonly RichTextSpan[];

function span(text: string, format: Format = {}, link: string | null = null): RichTextSpan {
  const annotations = {
    bold: false,
    italic: false,
    strikethrough: false,
    underline: false,
    code: false,
    color: 'default',
    ...format,
  };
  return { text, annotations, link };
}

const spans = (text: Text): readonly RichTextSpan[] =>
  typeof text !== 'string' ? text : text === '' ? [] : [span(text)];
const leaf = (type: BlockType, text: Text, props: Partial<MarkdownBlock> = {}): MarkdownBlock => ({
  type,
  text: spans(text),
  ...props,
});
const paragraph = (text: Text): MarkdownBlock => leaf('paragraph', text);
const parent = (
  type: BlockType,
  text: Text,
  children: readonly MarkdownBlock[] = [],
  props: Partial<MarkdownBlock> = {},
): MarkdownBlock => leaf(type, text, { children, ...props });
const group = (type: BlockType, ...children: readonly MarkdownBlock[]): MarkdownBlock => ({
  type,
  children,
});
const row = (...cells: readonly Text[]): MarkdownBlock => ({
  type: 'table_row',
  cells: cells.map(spans),
});

const node = (type: string, ...content: EditorNode[]): EditorNode =>
  content.length === 0 ? { type } : { type, content };
const withAttrs = (value: EditorNode, attrs: Record<string, unknown>): EditorNode => ({
  ...value,
  attrs,
});
const t = (
  text: string,
  ...marks: (string | { type: string; attrs: Record<string, unknown> })[]
): EditorNode => ({
  type: 'text',
  text,
  ...(marks.length === 0
    ? {}
    : { marks: marks.map((mark) => (typeof mark === 'string' ? { type: mark } : { ...mark })) }),
});
const p = (...content: (string | EditorNode)[]): EditorNode =>
  node('paragraph', ...content.map((part) => (typeof part === 'string' ? t(part) : part)));
const linkTo = (href: string) => ({ type: 'link', attrs: { href } });
const colored = (color: string) => ({ type: 'color', attrs: { color } });
const lineBreak = node('hardBreak');
const equation = (expression: string | null): EditorNode =>
  withAttrs(node('equation'), { expression });

interface Case {
  readonly name: string;
  readonly blocks: readonly MarkdownBlock[];
  readonly nodes: readonly EditorNode[];
  readonly unsupported?: readonly (readonly [string, number])[];
  /** What `documentToBlocks` returns, if it is not the same. */
  readonly back?: readonly MarkdownBlock[];
}

const native = (name: string, block: MarkdownBlock, ...nodes: readonly EditorNode[]): Case => ({
  name,
  blocks: [block],
  nodes,
});
const heading = (level: 1 | 2 | 3 | 4): Case =>
  native(
    `heading${level}`,
    leaf(`heading${level}`, 'a'),
    withAttrs(node('heading', t('a')), { level }),
  );
/** A type without a node. `text` is what is left of it. */
const textOnly = (block: MarkdownBlock, ...text: readonly RichTextSpan[]): Case => ({
  name: block.type,
  blocks: [block],
  nodes: text.length === 0 ? [p()] : [p(...text.map((part) => textNode(part)))],
  unsupported: [[block.type, 1]],
  back: [paragraph(text)],
});
const textNode = ({ text, link }: RichTextSpan): EditorNode =>
  link === null ? t(text) : t(text, linkTo(link));
const linked = span('a', {}, ADDRESS);

const CASES: readonly Case[] = [
  native('paragraph', paragraph('a'), p('a')),
  native('empty paragraph', paragraph(''), p()),
  native('line breaks', paragraph('\na\n\nb'), p(lineBreak, 'a', lineBreak, lineBreak, 'b')),
  heading(1),
  heading(2),
  heading(3),
  heading(4),
  {
    name: 'lists: neighbors with one type share a list',
    blocks: [
      parent('bulleted_list_item', 'a', [paragraph('b'), parent('numbered_list_item', 'c')]),
      parent('bulleted_list_item', ''),
      parent('numbered_list_item', 'd'),
    ],
    nodes: [
      node(
        'bulletList',
        node('listItem', p('a'), p('b'), node('orderedList', node('listItem', p('c')))),
        node('listItem', p()),
      ),
      node('orderedList', node('listItem', p('d'))),
    ],
  },
  {
    name: 'task',
    blocks: [
      parent('task', 'a', [paragraph('b')], { checked: true }),
      parent('task', 'c', [], { checked: false }),
    ],
    nodes: [
      node(
        'taskList',
        withAttrs(node('taskItem', p('a'), p('b')), { checked: true }),
        withAttrs(node('taskItem', p('c')), { checked: false }),
      ),
    ],
  },
  native('toggle', parent('toggle', 'a', [paragraph('b')]), node('toggle', p('a'), p('b'))),
  native('quote', parent('quote', '', [paragraph('b')]), node('blockquote', p(), p('b'))),
  native(
    'callout',
    parent('callout', 'a', [paragraph('b')], { icon: '🔥' }),
    withAttrs(node('callout', p('a'), p('b')), { icon: '🔥' }),
  ),
  native(
    'callout without an icon',
    parent('callout', 'a'),
    withAttrs(node('callout', p('a')), { icon: '' }),
  ),
  native(
    'code',
    leaf('code', 'a\n  b', { language: 'ts' }),
    withAttrs(node('codeBlock', t('a\n  b')), { language: 'ts' }),
  ),
  native('empty code', leaf('code', ''), withAttrs(node('codeBlock'), { language: null })),
  native('divider', { type: 'divider' }, node('horizontalRule')),
  native(
    'image',
    leaf('image', 'cat', { url: ADDRESS }),
    withAttrs(node('image'), { src: ADDRESS, alt: 'cat' }),
  ),
  native(
    'image without an address',
    leaf('image', '', { url: '' }),
    withAttrs(node('image'), { src: null, alt: null }),
  ),
  native(
    'file',
    leaf('file', 'a.pdf', { url: ADDRESS }),
    withAttrs(node('file'), { url: ADDRESS, name: 'a.pdf' }),
  ),
  native(
    'bookmark',
    parent('bookmark', 'a', [paragraph('b')], { url: ADDRESS }),
    withAttrs(node('bookmark'), { url: ADDRESS, title: 'a', description: 'b' }),
  ),
  native(
    'child_page',
    leaf('child_page', 'Plan'),
    withAttrs(node('childPage'), { pageId: null, title: 'Plan' }),
  ),
  native(
    'table and table_row',
    group('table', row('a', ''), row('b\nc'), row()),
    node(
      'table',
      node('tableRow', node('tableHeader', p('a')), node('tableHeader', p())),
      node('tableRow', node('tableCell', p('b', lineBreak, 'c'))),
      node('tableRow'),
    ),
  ),
  native(
    'columns and column',
    group('columns', group('column', paragraph('a')), group('column', paragraph('b'))),
    node('columns', node('column', p('a')), node('column', p('b'))),
  ),
  native('synced_block', group('synced_block', paragraph('a')), node('syncedBlock', p('a'))),
  {
    name: 'annotations and links',
    blocks: [
      paragraph([
        span('a', { bold: true }),
        span('b', { italic: true }),
        span('c', { strikethrough: true }),
        span('d', { underline: true }),
        span('e', { code: true }),
        span('f\n', { bold: true, color: 'red' }, ADDRESS),
        span('g', { color: 'blue_background' }, '/page'),
      ]),
    ],
    nodes: [
      p(
        t('a', 'bold'),
        t('b', 'italic'),
        t('c', 'strike'),
        t('d', 'underline'),
        t('e', 'code'),
        t('f', linkTo(ADDRESS), 'bold', colored('red')),
        {
          type: 'hardBreak',
          marks: [linkTo(ADDRESS), { type: 'bold' }, colored('red')],
        },
        t('g', linkTo('/page'), colored('blue_background')),
      ),
    ],
  },

  native('equation', { type: 'equation', expression: 'x^2' }, equation('x^2')),
  native('equation without a formula', { type: 'equation', expression: '' }, equation(null)),
  {
    name: 'equation with a text',
    blocks: [leaf('equation', 'a', { expression: 'x^2' })],
    nodes: [equation('x^2'), p('a')],
    back: [{ type: 'equation', expression: 'x^2' }, paragraph('a')],
  },
  ...[leaf('equation', 'x^2', { expression: 'x^2' }), leaf('equation', 'x^2')].map((block) => ({
    ...native('equation with its formula as text', block, equation('x^2')),
    back: [{ type: 'equation', expression: 'x^2' } as const],
  })),
  {
    name: 'equation with its formula as text and a format',
    blocks: [leaf('equation', [span('x^2', { bold: true })], { expression: 'x^2' })],
    nodes: [equation('x^2')],
    unsupported: [['bold', 1]],
    back: [{ type: 'equation', expression: 'x^2' }],
  },
  {
    name: 'equation without a formula and a formatted text',
    blocks: [leaf('equation', [span('a', { bold: true })])],
    nodes: [equation('a')],
    unsupported: [['bold', 1]],
    back: [{ type: 'equation', expression: 'a' }],
  },
  native(
    'video',
    leaf('video', 'a', { url: ADDRESS }),
    withAttrs(node('video'), { src: ADDRESS, caption: 'a' }),
  ),
  native(
    'audio',
    leaf('audio', '', { url: ADDRESS }),
    withAttrs(node('audio'), { src: ADDRESS, caption: null }),
  ),
  native(
    'pdf',
    leaf('pdf', 'a.pdf', { url: ADDRESS }),
    withAttrs(node('pdf'), { src: ADDRESS, name: 'a.pdf' }),
  ),
  // The address stays as it is: the page shows it as text, and somebody can correct it.
  native(
    'video with an address that is not safe',
    leaf('video', '', { url: 'javascript:b' }),
    withAttrs(node('video'), { src: 'javascript:b', caption: null }),
  ),
  textOnly(leaf('video', 'a', { url: ' ' }), span('a')),
  textOnly(leaf('audio', 'a'), span('a')),
  textOnly({ type: 'pdf' }),
  native('table_of_contents', { type: 'table_of_contents' }, node('tableOfContents')),
  native('breadcrumb', { type: 'breadcrumb' }, node('breadcrumb')),
  {
    name: 'table_of_contents and breadcrumb with a text and children',
    blocks: [parent('table_of_contents', 'a', [paragraph('b')]), leaf('breadcrumb', 'c')],
    nodes: [p('a'), node('tableOfContents'), p('b'), p('c'), node('breadcrumb')],
    back: [
      ...[paragraph('a'), { type: 'table_of_contents' } as const, paragraph('b')],
      ...[paragraph('c'), { type: 'breadcrumb' } as const],
    ],
  },
  textOnly(leaf('embed', 'a', { url: ADDRESS }), linked),
  textOnly(
    leaf('link_preview', [linked], { url: '/b' }),
    linked,
    span(' ('),
    span('/b', {}, '/b'),
    span(')'),
  ),
  textOnly(leaf('embed', '', { url: ADDRESS }), span(ADDRESS, {}, ADDRESS)),
  textOnly(leaf('embed', 'a', { url: 'javascript:b' }), span('a (javascript:b)')),
  textOnly(leaf('link_preview', 'a', { url: '' }), span('a')),
  ...(['child_database', 'template', 'link_to_page', 'unsupported'] as const).map((type) =>
    textOnly(leaf(type, 'a'), span('a')),
  ),
  ...(['tabs', 'tab', 'meeting_notes'] as const).map((type): Case => ({
    name: type,
    blocks: [parent(type, 'a', [paragraph('b')])],
    nodes: [p('a'), p('b')],
    unsupported: [[type, 1]],
    back: [paragraph('a'), paragraph('b')],
  })),
];

const EXCEPTIONS: readonly Case[] = [
  { name: 'an empty list of blocks', blocks: [], nodes: [p()], back: [paragraph('')] },
  {
    name: 'children of a block that cannot contain others',
    blocks: [
      parent('paragraph', 'a', [parent('heading1', 'b', [paragraph('c')])]),
      parent('divider', 'd', [paragraph('e')]),
    ],
    nodes: [
      p('a'),
      withAttrs(node('heading', t('b')), { level: 1 }),
      ...[p('c'), p('d'), node('horizontalRule'), p('e')],
    ],
    back: [
      ...[paragraph('a'), leaf('heading1', 'b'), paragraph('c'), paragraph('d')],
      ...[{ type: 'divider' } as const, paragraph('e')],
    ],
  },
  {
    name: 'more than a description in a bookmark',
    blocks: [
      group('bookmark', { ...paragraph('a'), children: [paragraph('b')] }, paragraph('c')),
      group('bookmark', leaf('heading1', 'd')),
    ],
    nodes: [
      withAttrs(node('bookmark'), { url: null, title: null, description: 'a' }),
      ...[p('b'), p('c')],
      withAttrs(node('bookmark'), { url: null, title: null, description: null }),
      withAttrs(node('heading', t('d')), { level: 1 }),
    ],
    back: [
      parent('bookmark', '', [paragraph('a')], { url: '' }),
      ...[paragraph('b'), paragraph('c')],
      parent('bookmark', '', [], { url: '' }),
      leaf('heading1', 'd'),
    ],
  },
  {
    name: 'other blocks in a table and in a row',
    blocks: [
      {
        type: 'table',
        text: [span('a')],
        children: [paragraph('d'), { ...row('b'), text: [span('c')], children: [paragraph('e')] }],
      },
      row('f'),
      group('table'),
    ],
    nodes: [
      p('a'),
      node('table', node('tableRow', node('tableHeader', p('b')), node('tableHeader', p('c')))),
      ...[p('d'), p('e')],
      node('table', node('tableRow', node('tableHeader', p('f')))),
      node('table', node('tableRow', node('tableHeader', p()))),
    ],
    back: [
      ...[paragraph('a'), group('table', row('b', 'c')), paragraph('d'), paragraph('e')],
      ...[group('table', row('f')), group('table', row(''))],
    ],
  },
  {
    name: 'columns in the wrong place or without content',
    blocks: [
      group('column', paragraph('a')),
      group('column'),
      paragraph('b'),
      parent('columns', 'c', [
        paragraph('d'),
        parent('bulleted_list_item', 'e'),
        parent('column', 'f', [paragraph('g')]),
      ]),
      group('columns'),
      group('synced_block', { type: 'link_to_page' }),
    ],
    nodes: [
      node('columns', node('column', p('a')), node('column', p())),
      ...[p('b'), p('c')],
      node(
        'columns',
        node('column', p('d'), node('bulletList', node('listItem', p('e')))),
        node('column', p('f'), p('g')),
      ),
      node('columns', node('column', p())),
      node('syncedBlock', p()),
    ],
    unsupported: [['link_to_page', 1]],
    back: [
      group('columns', group('column', paragraph('a')), group('column', paragraph(''))),
      ...[paragraph('b'), paragraph('c')],
      group(
        'columns',
        group('column', paragraph('d'), parent('bulleted_list_item', 'e')),
        group('column', paragraph('f'), paragraph('g')),
      ),
      group('columns', group('column', paragraph(''))),
      group('synced_block', paragraph('')),
    ],
  },
  {
    name: 'formats that the schema does not allow',
    blocks: [
      paragraph([
        span(''),
        span('a', { code: true, bold: true, color: 'red' }),
        span('b', { code: true }),
        span('c', { code: true, italic: true }, ADDRESS),
        span('d', { color: 'mauve' }, 'javascript:alert(1)'),
        span('e', { color: 'default_background' }),
      ]),
      leaf('code', [span('f', { bold: true }), span('g')]),
      leaf('image', [span('h', {}, ADDRESS)], { url: ADDRESS }),
    ],
    nodes: [
      p(t('ab', 'code'), t('c', linkTo(ADDRESS), 'italic'), 'de'),
      withAttrs(node('codeBlock', t('fg')), { language: null }),
      withAttrs(node('image'), { src: ADDRESS, alt: 'h' }),
    ],
    unsupported: [
      ['bold', 2],
      ['color', 2],
      ['code', 1],
      ['link', 2],
    ],
    back: [
      paragraph([span('ab', { code: true }), span('c', { italic: true }, ADDRESS), span('de')]),
      leaf('code', 'fg'),
      leaf('image', 'h', { url: ADDRESS }),
    ],
  },
];

const BLOCK =
  'paragraph heading codeBlock horizontalRule blockquote bulletList orderedList taskList toggle ' +
  'callout table columns syncedBlock image file bookmark childPage video audio pdf equation ' +
  'tableOfContents breadcrumb';

/** The allowed children of each node. Only a node with `*` may be empty. */
const CONTENT: ReadonlyMap<string, string> = new Map([
  ...['doc', 'blockquote', 'toggle', 'callout', 'column', 'syncedBlock', 'tableHeader'].map(
    (type) => [type, BLOCK] as const,
  ),
  ...['tableCell', 'listItem', 'taskItem'].map((type) => [type, BLOCK] as const),
  ...['bulletList', 'orderedList'].map((type) => [type, 'listItem'] as const),
  ...['paragraph', 'heading'].map((type) => [type, '* text hardBreak'] as const),
  ['taskList', 'taskItem'],
  ['table', 'tableRow'],
  ['tableRow', '* tableHeader tableCell'],
  ['columns', 'column'],
  ['codeBlock', '* text'],
  ...['text', 'hardBreak', 'horizontalRule', 'image', 'file', 'bookmark', 'childPage'].map(
    (type) => [type, '*'] as const,
  ),
  ...['video', 'audio', 'pdf', 'equation', 'tableOfContents', 'breadcrumb'].map(
    (type) => [type, '*'] as const,
  ),
]);

const isLabel = (value: unknown): boolean =>
  value === null || (typeof value === 'string' && value !== '');
/** All attributes of the nodes and marks. A type that is not here has none. */
const ATTRIBUTES: ReadonlyMap<
  string,
  Readonly<Record<string, (value: unknown) => boolean>>
> = new Map([
  ['heading', { level: (value: unknown) => [1, 2, 3, 4].some((level) => level === value) }],
  ['codeBlock', { language: isLabel }],
  ['taskItem', { checked: (value: unknown) => typeof value === 'boolean' }],
  ['callout', { icon: (value: unknown) => typeof value === 'string' }],
  ['image', { src: isLabel, alt: isLabel }],
  ['file', { url: isLabel, name: isLabel }],
  ['bookmark', { url: isLabel, title: isLabel, description: isLabel }],
  ['childPage', { pageId: isLabel, title: isLabel }],
  ['video', { src: isLabel, caption: isLabel }],
  ['audio', { src: isLabel, caption: isLabel }],
  ['pdf', { src: isLabel, name: isLabel }],
  ['equation', { expression: isLabel }],
  ['link', { href: (value: unknown) => typeof value === 'string' && value !== '' }],
  ['color', { color: isInlineColor }],
]);
const MARKS = ['link', 'bold', 'italic', 'strike', 'underline', 'color', 'code'];

function problemOf({ type, text, attrs = {}, marks = [], content = [] }: EditorNode): string {
  const rule = CONTENT.get(type);
  if (rule === undefined) return 'unknown node';
  const allowed = new Set(rule.split(' '));
  if (content.some((child) => !allowed.has(child.type))) return 'child';
  if (content.length === 0 && !allowed.has('*')) return 'empty';
  if (/^(?:list|task)Item$/.test(type) && content[0]?.type !== 'paragraph') return 'first child';
  if (type === 'codeBlock' && content.some((child) => child.marks !== undefined)) return 'marks';
  if ((type === 'text') !== (text !== undefined) || text === '') return 'text';
  if (!['text', 'hardBreak'].includes(type) && marks.length > 0) return 'marked node';
  const names = marks.map((mark) => mark.type);
  if (names.some((name) => !MARKS.includes(name))) return 'unknown mark';
  if (new Set(names).size < names.length) return 'mark twice';
  if (names.includes('code') && names.length > 1) return 'mark next to code';
  for (const [name, values = {}] of [
    [type, attrs] as const,
    ...marks.map((mark) => [mark.type, mark.attrs] as const),
  ]) {
    const checks = ATTRIBUTES.get(name) ?? {};
    const known = Object.keys(checks).sort().join();
    if (Object.keys(values).sort().join() !== known) return `attributes of ${name}`;
    if (Object.entries(checks).some(([key, check]) => !check(values[key]))) return `value ${name}`;
  }
  return '';
}

/** Returns the first problem, or nothing if the schema allows the document. */
function schemaProblem(root: EditorNode): string {
  const stack = [root];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const problem = problemOf(next);
    if (problem !== '') return `${next.type}: ${problem}`;
    for (const child of next.content ?? []) stack.push(child);
  }
  return '';
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

describe('blocksToDocument', () => {
  it.each([...CASES, ...EXCEPTIONS])(
    'writes $name',
    ({ blocks, nodes, unsupported = [], back = blocks }) => {
      const result = blocksToDocument(blocks);
      expect(result.document).toStrictEqual({ type: 'doc', content: nodes });
      expect([...result.unsupported]).toEqual(unsupported);
      expect(schemaProblem(result.document)).toBe('');
      expect(documentToBlocks(result.document).blocks).toStrictEqual(back);
    },
  );

  it('has a case for every type', () => {
    const types = new Set<BlockType>();
    const visit = (blocks: readonly MarkdownBlock[]): void => {
      for (const { type, children = [] } of blocks) {
        types.add(type);
        visit(children);
      }
    };
    for (const { blocks } of CASES) visit(blocks);
    expect([...types].sort()).toEqual([...BLOCK_TYPES].sort());
  });

  it('gives every node its own marks', () => {
    const { document } = blocksToDocument([paragraph([span('a\nb', { bold: true }, ADDRESS)])]);
    const marks = document.content[0]?.content?.flatMap((child) => child.marks ?? []) ?? [];
    expect(marks).toHaveLength(6);
    expect(new Set(marks).size).toBe(6);
  });
});

describe('schemaProblem', () => {
  it.each<readonly [string, EditorNode]>([
    ['doc: empty', node('doc')],
    ['doc: child', node('doc', t('a'))],
    ['widget: unknown node', node('widget')],
    ['listItem: first child', node('listItem', node('horizontalRule'))],
    ['paragraph: marked node', { type: 'paragraph', marks: [{ type: 'bold' }] }],
    ['text: text', t('')],
    ['text: mark next to code', t('a', 'code', 'bold')],
    ['text: unknown mark', t('a', 'highlight')],
    ['codeBlock: marks', withAttrs(node('codeBlock', t('a', 'bold')), { language: null })],
    ['image: attributes of image', withAttrs(node('image'), { src: null })],
    ['heading: value heading', withAttrs(node('heading'), { level: 5 })],
  ])('notices "%s"', (problem, value) => {
    expect(schemaProblem(value)).toBe(problem);
  });
});

function randomOf(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) % limit;
  };
}

const NATIVE_TYPES = [
  ...['paragraph', 'heading1', 'heading2', 'heading3', 'heading4', 'code', 'divider'],
  ...['image', 'file', 'bookmark', 'child_page', 'video', 'audio', 'pdf', 'equation'],
  ...['table_of_contents', 'breadcrumb', 'bulleted_list_item', 'numbered_list_item'],
  ...['task', 'toggle', 'quote', 'callout', 'table', 'columns', 'synced_block'],
] as readonly BlockType[];

class Generator {
  /** The types that were used, also inside other blocks. */
  readonly types = new Set<BlockType>();
  /** The texts of `anyBlock`. Each is there once. */
  readonly tokens: string[] = [];

  constructor(private readonly random: (limit: number) => number) {}

  private pick<T>(values: readonly T[]): T {
    return values[this.random(values.length)] as T;
  }

  private list<T>(min: number, max: number, build: () => T): T[] {
    return Array.from({ length: min + this.random(max - min + 1) }, build);
  }

  private characters(): string {
    return this.list(1, 5, () =>
      this.pick(['a', 'b ', ' ', '\n', '\r', '\t', '*', '<', '😀']),
    ).join('');
  }

  private format(): RichTextSpan {
    const flag = (): boolean => this.random(3) === 0;
    if (this.random(4) === 0) return span(this.characters(), { code: true });
    const format = { bold: flag(), italic: flag(), strikethrough: flag(), underline: flag() };
    const color = this.pick(['default', 'default', 'red', 'gray_background']);
    const link = this.pick([null, null, ADDRESS, '/a b', 'mailto:a@example.com']);
    return span(this.characters(), { ...format, color }, link);
  }

  private text(): RichTextSpan[] {
    const formatOf = (value?: RichTextSpan): string =>
      JSON.stringify([value?.annotations, value?.link]);
    const result: RichTextSpan[] = [];
    for (const next of this.list(0, 4, () => this.format())) {
      if (formatOf(result.at(-1)) !== formatOf(next)) result.push(next);
    }
    return result;
  }

  private caption(): Text {
    return this.random(3) === 0 ? '' : this.characters();
  }

  blocks(depth: number, min = 0): MarkdownBlock[] {
    return this.list(min, 4, () => this.block(depth));
  }

  /** Only blocks that `documentToBlocks` can return. */
  private block(depth: number): MarkdownBlock {
    const type = this.pick(depth > 0 ? NATIVE_TYPES : NATIVE_TYPES.slice(0, 17));
    this.types.add(type);
    const url = this.pick(['', ADDRESS, 'not safe:']);
    switch (type) {
      case 'divider':
      case 'table_of_contents':
      case 'breadcrumb':
        return { type };
      case 'equation':
        return { type, expression: this.pick(['', 'x^2', '\\frac{a}{b}\n& <c>']) };
      case 'video':
      case 'audio':
      case 'pdf':
        return leaf(type, this.caption(), { url: this.pick([ADDRESS, 'not safe:']) });
      case 'code':
        return leaf(type, this.caption(), this.pick([{}, { language: 'c++' }]));
      case 'image':
      case 'file':
        return leaf(type, this.caption(), { url });
      case 'child_page':
        return leaf(type, this.caption());
      case 'bookmark': {
        const description = this.caption();
        const children = description === '' ? [] : [paragraph(description)];
        return parent(type, this.caption(), children, { url });
      }
      case 'table':
        return group(type, ...this.list(1, 3, () => row(...this.list(0, 3, () => this.text()))));
      case 'columns':
        return group(type, ...this.list(1, 3, () => group('column', ...this.blocks(depth - 1, 1))));
      case 'synced_block':
        return group(type, ...this.blocks(depth - 1, 1));
      case 'task':
        return parent(type, this.text(), this.blocks(depth - 1), { checked: this.random(2) === 0 });
      case 'callout':
        return parent(type, this.text(), this.blocks(depth - 1), this.pick([{}, { icon: '💡' }]));
      case 'bulleted_list_item':
      case 'numbered_list_item':
      case 'toggle':
      case 'quote':
        return parent(type, this.text(), this.blocks(depth - 1));
      default:
        return leaf(type, this.text());
    }
  }

  private token(): string {
    const token = `[${this.tokens.length}]`;
    this.tokens.push(token);
    return token;
  }

  private anyText(): RichTextSpan[] {
    return this.list(0, 2, () => {
      const code = this.random(3) === 0;
      const color = this.pick(['default', 'red', 'mauve']);
      const link = this.pick([null, ADDRESS, 'javascript:a']);
      return span(this.pick(['', this.token()]), { code, color, bold: this.random(2) === 0 }, link);
    });
  }

  /** Any type with any content in any place. */
  anyBlock(depth: number): MarkdownBlock {
    const type = this.pick(BLOCK_TYPES);
    const some = (): boolean => this.random(2) === 0;
    const count = depth > 0 ? this.random(5) : 0;
    return {
      type,
      ...(some() ? { text: this.anyText() } : {}),
      ...(type === 'equation' && some() ? { expression: this.token() } : {}),
      ...(/image|video|audio|file|pdf|bookmark|embed|link_preview/.test(type) && some()
        ? { url: this.pick([`${ADDRESS}${this.token()}`, `javascript:${this.token()}`]) }
        : {}),
      ...(type === 'table_row' && some() ? { cells: this.list(0, 3, () => this.anyText()) } : {}),
      ...(some()
        ? { children: Array.from({ length: count }, () => this.anyBlock(depth - 1)) }
        : {}),
    };
  }
}

describe('properties', () => {
  it(
    'returns the blocks of 1,000 random trees',
    () => {
      const types = new Set<BlockType>();
      for (let seed = 1; seed <= 1_000; seed += 1) {
        const generator = new Generator(randomOf(seed));
        const blocks = deepFreeze(generator.blocks(4, 1));
        generator.types.forEach((type) => types.add(type));
        const { document, unsupported } = blocksToDocument(blocks);
        expect(schemaProblem(document), `seed ${seed}`).toBe('');
        expect(unsupported.size, `seed ${seed}`).toBe(0);
        expect(documentToBlocks(document).blocks, `seed ${seed}`).toStrictEqual(blocks);
      }
      expect([...types].sort()).toEqual([...NATIVE_TYPES].sort());
    },
    TIMEOUT_MS,
  );

  it(
    'fits the schema and keeps all text for any blocks',
    () => {
      for (let seed = 1; seed <= 2_000; seed += 1) {
        const generator = new Generator(randomOf(seed));
        const blocks = deepFreeze([1, 2, 3].map(() => generator.anyBlock(4)));
        const { document } = blocksToDocument(blocks);
        expect(schemaProblem(document), `seed ${seed}`).toBe('');
        const input = JSON.stringify(blocks);
        const output = JSON.stringify(document);
        const lost = generator.tokens.filter(
          (token) => input.includes(token) && !output.includes(token),
        );
        expect(lost, `seed ${seed}`).toEqual([]);
        // What was changed once stays the same.
        const changed = documentToBlocks(document).blocks;
        const again = blocksToDocument(changed);
        expect(documentToBlocks(again.document).blocks, `seed ${seed}`).toStrictEqual(changed);
        expect(again.unsupported.size, `seed ${seed}`).toBe(0);
      }
    },
    TIMEOUT_MS,
  );
});

describe('markdownToDocument', () => {
  const markdown = [
    ...['# Plan', '', 'Read **this** and [`that`](/a).', '', '- [x] done', '- open', ''],
    ...['| A | B |', '| --- | --- |', '| 1 | 2 |', '', '$$', 'x^2', '$$'],
  ].join('\n');

  it('combines both functions', () => {
    const { document, unsupported } = markdownToDocument(markdown);
    expect({ document, unsupported }).toEqual(blocksToDocument(markdownToBlocks(markdown)));
    expect(document.content).toStrictEqual([
      withAttrs(node('heading', t('Plan')), { level: 1 }),
      p('Read ', t('this', 'bold'), ' and ', t('that', linkTo('/a')), '.'),
      node('taskList', withAttrs(node('taskItem', p('done')), { checked: true })),
      node('bulletList', node('listItem', p('open'))),
      node(
        'table',
        node('tableRow', node('tableHeader', p('A')), node('tableHeader', p('B'))),
        node('tableRow', node('tableCell', p('1')), node('tableCell', p('2'))),
      ),
      equation('x^2'),
    ]);
    expect([...unsupported]).toEqual([['code', 1]]);
  });

  it('reads an empty file as an empty paragraph', () => {
    expect(markdownToDocument('').document).toEqual({ type: 'doc', content: [p()] });
  });
});

describe('the schema of the web app', () => {
  const read = (name: string): string =>
    readFileSync(new URL(`../../../apps/web/src/editor/${name}`, import.meta.url), 'utf8');
  const schema = read('schema.ts');
  const definitions = [
    ...['planned-blocks', 'container-blocks', 'media-blocks', 'content-blocks', 'color-mark'],
  ]
    .map((name) => read(`${name}.ts`))
    .join('\nexport const ');
  /** Attributes from the packages of TipTap, and what adds them to the schema. */
  const TIPTAP = new Map([
    ['heading.level', 'StarterKit.configure('],
    ['link.href', 'StarterKit.configure('],
    ['codeBlock.language', 'CodeBlockWithLanguage,'],
    ['taskItem.checked', 'TaskItem.configure('],
  ]);

  function between(value: string, start: string, end: string): string {
    const from = value.indexOf(start);
    return from < 0 ? '' : (value.slice(from + start.length).split(end)[0] ?? '');
  }

  function isListed(list: 'NODE_NAMES' | 'MARK_NAMES', name: string): boolean {
    return between(schema, `export const ${list} = [`, ']').includes(`'${name}',`);
  }

  function hasAttribute(type: string, name: string): boolean {
    const extension = TIPTAP.get(`${type}.${name}`);
    if (extension !== undefined) {
      return between(schema, 'documentExtensions: Extensions = [', '\n];').includes(extension);
    }
    const definition = between(definitions, `name: '${type}',`, '\nexport const ');
    return (
      between(definition, 'attributes: [', ']').includes(`'${name}'`) ||
      between(definition, 'addAttributes: () => ({', '  renderHTML').includes(`${name}: {`)
    );
  }

  /** Adds the name of everything in the document, also of what `schemaProblem` does not know. */
  function addNames(root: EditorNode, names: Set<string>): void {
    const stack = [root];
    for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
      const { type, attrs = {}, marks = [], content = [] } = next;
      names.add(`node ${type}`);
      for (const name of Object.keys(attrs)) names.add(`attribute ${type}.${name}`);
      for (const mark of marks) {
        names.add(`mark ${mark.type}`);
        for (const name of Object.keys(mark.attrs ?? {})) {
          names.add(`attribute ${mark.type}.${name}`);
        }
      }
      for (const child of content) stack.push(child);
    }
  }

  /** The names that the files of the web app do not have. */
  function missingNames(names: ReadonlySet<string>): string[] {
    return [...names].filter((entry) => {
      const [kind = '', name = ''] = entry.split(' ');
      if (kind === 'node') return !isListed('NODE_NAMES', name);
      if (kind === 'mark') return !isListed('MARK_NAMES', name);
      const [type = '', attribute = ''] = name.split('.');
      return !hasAttribute(type, attribute);
    });
  }

  it(
    'has every node, mark and attribute that is written',
    () => {
      const names = new Set<string>();
      for (const { blocks } of [...CASES, ...EXCEPTIONS]) {
        addNames(blocksToDocument(blocks).document, names);
      }
      for (let seed = 1; seed <= 500; seed += 1) {
        const generator = new Generator(randomOf(seed));
        addNames(blocksToDocument(generator.blocks(4, 1)).document, names);
        addNames(blocksToDocument([generator.anyBlock(4)]).document, names);
      }
      expect(missingNames(names)).toEqual([]);
      // The documents above are not too small to notice a name.
      const known = [
        ...[...CONTENT.keys()].map((name) => `node ${name}`),
        ...MARKS.map((name) => `mark ${name}`),
      ];
      expect(known.filter((name) => !names.has(name))).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it.each<readonly [string, EditorNode]>([
    ['node widget', node('widget', p('a'))],
    ['mark highlight', p(t('a', 'highlight'))],
    ['attribute image.width', withAttrs(node('image'), { src: null, alt: null, width: 1 })],
    ['attribute paragraph.align', withAttrs(p('a'), { align: 'left' })],
    ['attribute link.title', p(t('a', { type: 'link', attrs: { href: ADDRESS, title: 'b' } }))],
  ])('notices "%s" inside a document', (name, value) => {
    const names = new Set<string>();
    addNames(node('doc', node('blockquote', value)), names);
    expect(missingNames(names)).toEqual([name]);
  });

  it('does not have other names', () => {
    expect(isListed('NODE_NAMES', 'widget')).toBe(false);
    expect(isListed('MARK_NAMES', 'highlight')).toBe(false);
    expect(hasAttribute('image', 'width')).toBe(false);
    expect(hasAttribute('bookmark', 'name')).toBe(false);
    expect(hasAttribute('video', 'name')).toBe(false);
    expect(hasAttribute('tableOfContents', 'src')).toBe(false);
    expect(hasAttribute('heading', 'color')).toBe(false);
  });
});

describe('large input', () => {
  function cpuMsOf(run: () => void): number {
    const started = process.threadCpuUsage();
    run();
    const { user, system } = process.threadCpuUsage(started);
    return (user + system) / 1_000;
  }

  it(
    'writes 100,000 blocks',
    () => {
      const blocks = Array.from({ length: 100_000 }, (_, index) =>
        index % 3 === 0 ? paragraph(`a ${index}`) : parent('bulleted_list_item', `b ${index}`),
      );
      let content: readonly EditorNode[] = [];
      const cpuMs = cpuMsOf(() => {
        content = blocksToDocument(blocks).document.content;
      });
      expect(content).toHaveLength(66_667);
      expect(documentToBlocks({ type: 'doc', content }).blocks).toEqual(blocks);
      expect(cpuMs).toBeLessThan(MAX_LARGE_CPU_MS);
    },
    TIMEOUT_MS,
  );

  it.each<
    readonly [name: string, nodesPerLevel: number, wrap: (inner: MarkdownBlock) => MarkdownBlock]
  >([
    ['list items', 2, (inner) => parent('bulleted_list_item', 'a', [inner])],
    ['tasks', 2, (inner) => parent('task', 'a', [inner])],
    ['quotes', 1, (inner) => parent('quote', 'a', [inner])],
    ['toggles', 1, (inner) => parent('toggle', 'a', [inner])],
    ['columns', 2, (inner) => group('columns', group('column', inner))],
    ['columns without a column', 2, (inner) => group('columns', inner)],
    ['paragraphs', 0, (inner) => parent('paragraph', 'a', [inner])],
    ['bookmarks', 0, (inner) => parent('bookmark', 'a', [inner])],
    ['tables', 0, (inner) => group('table', inner)],
    ['tabs', 0, (inner) => group('tabs', group('tab', inner))],
  ])(
    'writes 5,000 nested %s',
    (_name, nodesPerLevel, wrap) => {
      let nested = leaf('heading1', 'end');
      for (let level = 0; level < 5_000; level += 1) nested = wrap(nested);
      const { document } = blocksToDocument([nested]);
      expect(schemaProblem(document)).toBe('');

      let depth = 0;
      let last = document.content.at(-1);
      while (last !== undefined && last.type !== 'heading') {
        last = last.content?.at(-1);
        depth += 1;
      }
      expect(last?.content).toEqual([t('end')]);
      expect(depth).toBe(5_000 * nodesPerLevel);
    },
    TIMEOUT_MS,
  );
});
