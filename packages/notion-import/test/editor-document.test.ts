import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { COLOR_NAMES, documentToBlocks, isInlineColor } from '@notnote/editor';
import type { MarkdownBlock } from '@notnote/editor';
import { BLOCK_TYPES } from '@notnote/shared';
import type { BlockType, RichTextSpan } from '@notnote/shared';
import { blocksToEditorDocument, mapNotionBlocks } from '../src/index.js';
import type {
  BlockTreeNode,
  EditorDocumentResult,
  MappedBlock,
  MappedBlockProps,
  SimplifiedReason,
} from '../src/index.js';

const PLAIN = {
  bold: false,
  italic: false,
  strikethrough: false,
  underline: false,
  code: false,
  color: 'default',
};
const URL = 'https://example.com/a';

function span(
  text: string,
  annotations: Partial<RichTextSpan['annotations']> = {},
  link: string | null = null,
): RichTextSpan {
  return { text, annotations: { ...PLAIN, ...annotations }, link };
}

function block(
  id: string,
  type: BlockType = 'paragraph',
  parentId: string | null = null,
  more: Partial<MappedBlock> = {},
): MappedBlock {
  return { id, parentId, position: 0, type, text: [span(id)], props: {}, ...more };
}

function text(value: string, ...marks: unknown[]) {
  return marks.length > 0 ? { type: 'text', text: value, marks } : { type: 'text', text: value };
}

function p(...content: unknown[]) {
  return content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph' };
}

function item(...content: unknown[]) {
  return { type: 'listItem', content };
}

function bullets(...content: unknown[]) {
  return { type: 'bulletList', content };
}

function quote(...content: unknown[]) {
  return { type: 'blockquote', content };
}

function cell(...content: unknown[]) {
  return { type: 'tableCell', content: [p(...content)] };
}

function header(...content: unknown[]) {
  return { type: 'tableHeader', content: [p(...content)] };
}

function table(...rows: unknown[][]) {
  return { type: 'table', content: rows.map((content) => ({ type: 'tableRow', content })) };
}

function columns(...content: unknown[][]) {
  return { type: 'columns', content: content.map((nodes) => ({ type: 'column', content: nodes })) };
}

const BREAK = { type: 'hardBreak' };
const LINK = { type: 'link', attrs: { href: URL } };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type Check = (value: unknown) => boolean;
type NodeSet = ReadonlySet<unknown>;

const isString: Check = (value) => typeof value === 'string';
const isLabel: Check = (value) => value === null || (isString(value) && value !== '');
const isColor: Check = (value) => isInlineColor(value);
const names = (list: string): NodeSet => new Set(list.split(' '));

/** All attributes of each node and mark. A type that is not here has none. */
const ATTRIBUTES = new Map<unknown, Readonly<Record<string, Check>>>([
  ['heading', { level: (value) => [1, 2, 3, 4].some((level) => level === value) }],
  ['codeBlock', { language: (value) => value === null || isString(value) }],
  ['taskItem', { checked: (value) => typeof value === 'boolean' }],
  ['callout', { icon: isString }],
  ['image', { src: isString, alt: isLabel }],
  ['file', { url: isString, name: isLabel }],
  ['bookmark', { url: isString, title: isLabel, description: isLabel }],
  ['childPage', { pageId: isLabel, title: isLabel }],
  ['link', { href: isString }],
  ['color', { color: isColor }],
]);

const LEAVES = names('hardBreak horizontalRule image file bookmark childPage');
const BLOCK_NODES = names(
  'paragraph heading codeBlock horizontalRule blockquote bulletList orderedList taskList toggle ' +
    'callout table columns image file bookmark childPage',
);
const INLINE = names('text hardBreak');

/** The allowed children of each node, and whether it may be empty. */
const RULES = new Map<unknown, readonly [NodeSet, boolean]>([
  ['doc', [BLOCK_NODES, false]],
  ['blockquote', [BLOCK_NODES, false]],
  ['toggle', [BLOCK_NODES, false]],
  ['callout', [BLOCK_NODES, false]],
  ['column', [BLOCK_NODES, false]],
  ['tableCell', [BLOCK_NODES, false]],
  ['tableHeader', [BLOCK_NODES, false]],
  ['listItem', [BLOCK_NODES, false]],
  ['taskItem', [BLOCK_NODES, false]],
  ['bulletList', [names('listItem'), false]],
  ['orderedList', [names('listItem'), false]],
  ['taskList', [names('taskItem'), false]],
  ['table', [names('tableRow'), false]],
  ['tableRow', [names('tableCell tableHeader'), false]],
  ['columns', [names('column'), false]],
  ['paragraph', [INLINE, true]],
  ['heading', [INLINE, true]],
  ['codeBlock', [names('text'), true]],
]);
const MARKS = names('bold italic strike underline code link color');

function hasItsAttributes({ type, attrs }: Record<string, unknown>): boolean {
  const checks = Object.entries(ATTRIBUTES.get(type) ?? {});
  if (checks.length === 0) {
    return attrs === undefined;
  }
  return (
    isObject(attrs) &&
    Object.keys(attrs).length === checks.length &&
    checks.every(([name, check]) => Object.hasOwn(attrs, name) && check(attrs[name]))
  );
}

function markProblem(marks: unknown, parent: unknown): string | null {
  if (marks === undefined) {
    return null;
  }
  if (!Array.isArray(marks) || !marks.every(isObject) || parent === 'codeBlock') {
    return 'marks are not allowed here';
  }
  const types = marks.map((mark) => mark['type']);
  if (new Set(types).size !== types.length || (types.includes('code') && types.length > 1)) {
    return 'marks exclude each other';
  }
  const areKnown = marks.every((mark) => MARKS.has(mark['type']) && hasItsAttributes(mark));
  return areKnown ? null : 'unknown mark';
}

function lengthOf(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

/** Checks the rules of the editor without recursion and returns the problems and all text. */
function inspect(document: unknown): { problems: string[]; text: string } {
  const problems: string[] = [];
  const texts: string[] = [];
  const stack: { node: unknown; parent: unknown }[] = [{ node: document, parent: null }];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const { node, parent } = entry;
    if (!isObject(node)) {
      problems.push('a node is not an object');
      continue;
    }
    const { type, attrs, content } = node;
    if (type === 'text') {
      if (typeof node['text'] !== 'string' || node['text'] === '') {
        problems.push('a text node is empty');
      } else if (parent !== 'codeBlock' && /[\r\n]/.test(node['text'])) {
        problems.push('a line break is not a hardBreak');
      }
      const problem = markProblem(node['marks'], parent);
      if (problem !== null) {
        problems.push(problem);
      }
      texts.push(String(node['text']));
      continue;
    }
    if (!hasItsAttributes(node)) {
      problems.push(`${String(type)} has other attributes`);
    }
    if (LEAVES.has(type)) {
      if (content !== undefined || node['marks'] !== undefined) {
        problems.push(`${String(type)} has content`);
      }
      const { alt, name, title } = isObject(attrs) ? attrs : {};
      texts.push(...[alt, name, title].filter((label) => typeof label === 'string'));
      continue;
    }
    const rule = RULES.get(type);
    if (rule === undefined) {
      problems.push(`unknown node ${String(type)}`);
      continue;
    }
    const [allowed, mayBeEmpty] = rule;
    const children: readonly unknown[] = Array.isArray(content) ? content : [];
    if (children.length === 0 && (!mayBeEmpty || content !== undefined)) {
      problems.push(`${String(type)} is empty`);
    }
    const isItem = type === 'listItem' || type === 'taskItem';
    if (isItem && !(isObject(children[0]) && children[0]['type'] === 'paragraph')) {
      problems.push(`a ${type} does not start with a paragraph`);
    }
    const lengths = children.map((row) => (isObject(row) ? row['content'] : undefined));
    const isEven = lengths.every((row, _index, [first]) => lengthOf(row) === lengthOf(first));
    if (type === 'table' && !isEven) {
      problems.push('the rows of a table have different lengths');
    }
    for (const child of children.toReversed()) {
      if (!isObject(child) || !allowed.has(child['type'])) {
        problems.push(`${String(type)} has a child that is not allowed`);
      }
      stack.push({ node: child, parent: type });
    }
  }
  return { problems, text: texts.join('') };
}

function deepFreeze(value: unknown): void {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
}

/** Builds from frozen input and checks the rules of the editor. */
function build(blocks: readonly MappedBlock[]): EditorDocumentResult {
  deepFreeze(blocks);
  const result = blocksToEditorDocument(blocks);
  expect(inspect(result.document).problems).toEqual([]);
  // The export of the editor knows everything in the document.
  expect([...documentToBlocks(result.document).unsupported]).toEqual([]);
  return result;
}

function contentOf(blocks: readonly MappedBlock[]): readonly unknown[] {
  return build(blocks).document.content;
}

function reasonsOf(blocks: readonly MappedBlock[]): string[] {
  return build(blocks).simplified.map(({ id, reason }) => `${id}: ${reason}`);
}

const HI = [span('Hi')];
const NOTHING = { text: [] };
const CAPTION = [span('Cap', { bold: true })];
const CAP = [text(' '), text('Cap', { type: 'bold' })];

interface Case {
  readonly text?: readonly RichTextSpan[];
  readonly props?: MappedBlockProps;
  readonly content: readonly unknown[];
  readonly isNative?: true;
}

function heading(level: number): Case {
  const content = [{ type: 'heading', attrs: { level }, content: [text('Hi')] }];
  return { text: HI, content, isNative: true };
}

const BOOKMARK = { type: 'bookmark', attrs: { url: URL, title: 'Cap', description: null } };
const FILE = { type: 'file', attrs: { url: URL, name: 'Cap' } };

/** The caption is not bold, because an attribute has no formats. */
function address(node: unknown, isNative?: true): Case {
  const props = { url: URL, caption: [span('Cap')] };
  return { props, content: [node], ...(isNative ? { isNative } : {}) };
}

function named(type: BlockType): Case {
  return { text: HI, content: [p(text(`[${type}]`), text(' '), text('Hi'))] };
}

function titled(): Case {
  return { props: { targetId: 'x', title: 'Sub' }, content: [p(text('[Sub]'))] };
}

const CASES: Record<BlockType, Case> = {
  paragraph: { text: HI, content: [p(text('Hi'))], isNative: true },
  heading1: heading(1),
  heading2: heading(2),
  heading3: heading(3),
  heading4: heading(4),
  bulleted_list_item: { text: HI, content: [bullets(item(p(text('Hi'))))], isNative: true },
  numbered_list_item: {
    text: HI,
    content: [{ type: 'orderedList', content: [item(p(text('Hi')))] }],
    isNative: true,
  },
  quote: { text: HI, content: [quote(p(text('Hi')))], isNative: true },
  code: {
    text: HI,
    props: { language: 'c++' },
    content: [{ type: 'codeBlock', attrs: { language: 'c++' }, content: [text('Hi')] }],
    isNative: true,
  },
  divider: { content: [{ type: 'horizontalRule' }], isNative: true },
  task: {
    text: HI,
    props: { checked: true },
    content: [
      {
        type: 'taskList',
        content: [{ type: 'taskItem', attrs: { checked: true }, content: [p(text('Hi'))] }],
      },
    ],
    isNative: true,
  },
  toggle: { text: HI, content: [{ type: 'toggle', content: [p(text('Hi'))] }], isNative: true },
  callout: {
    text: HI,
    props: { icon: '🔥' },
    content: [{ type: 'callout', attrs: { icon: '🔥' }, content: [p(text('Hi'))] }],
    isNative: true,
  },
  equation: {
    props: { expression: 'e=mc^2' },
    content: [{ type: 'codeBlock', attrs: { language: null }, content: [text('e=mc^2')] }],
  },
  table_row: {
    props: { cells: [[span('a')], [], [span('b', { italic: true })]] },
    content: [p(text('a'), text(' | '), text(' | '), text('b', { type: 'italic' }))],
  },
  image: address({ type: 'image', attrs: { src: URL, alt: 'Cap' } }, true),
  file: address(FILE, true),
  video: address(FILE),
  audio: address(FILE),
  pdf: address(FILE),
  bookmark: address(BOOKMARK, true),
  embed: address(BOOKMARK),
  link_preview: address(BOOKMARK),
  child_page: {
    props: { targetId: 'x', title: 'Sub', pageId: 'new' },
    content: [{ type: 'childPage', attrs: { pageId: 'new', title: 'Sub' } }],
    isNative: true,
  },
  child_database: titled(),
  link_to_page: { props: { targetId: 'x' }, content: [p(text('[link_to_page]'))] },
  // With their own text, which Notion never sends. What is inside them has its own tests.
  table: { text: HI, content: [p(text('Hi')), table([cell()])], isNative: true },
  columns: { text: HI, content: [p(text('Hi')), columns([p()])], isNative: true },
  // Outside of its parent.
  column: named('column'),
  synced_block: named('synced_block'),
  template: named('template'),
  table_of_contents: named('table_of_contents'),
  breadcrumb: named('breadcrumb'),
  tabs: named('tabs'),
  tab: named('tab'),
  meeting_notes: named('meeting_notes'),
  unsupported: named('unsupported'),
};

describe('blocksToEditorDocument block types', () => {
  it.each(BLOCK_TYPES)('builds a %s', (type) => {
    const { text: spans = [], props = {}, content, isNative } = CASES[type];
    expect(build([block('b1', type, null, { text: spans, props })])).toEqual({
      document: { type: 'doc', content },
      simplified: isNative ? [] : [{ id: 'b1', type, reason: 'no_editor_node' }],
    });
  });

  it.each(BLOCK_TYPES)('builds a %s without text and props', (type) => {
    build([block('b1', type, null, { text: [] }), block('b2', type, null, { text: [span('')] })]);
  });

  it.each(BLOCK_TYPES)('keeps the text of a %s, also where none is expected', (type) => {
    const { document } = build([block('some text', type)]);
    expect(inspect(document).text).toContain('some text');
  });

  it.each<[string, BlockType, MappedBlockProps, unknown]>([
    ['a toggle without text', 'toggle', {}, { type: 'toggle', content: [p()] }],
    [
      'a callout without an icon',
      'callout',
      {},
      { type: 'callout', attrs: { icon: '' }, content: [p()] },
    ],
    [
      'an image without a caption',
      'image',
      { url: URL },
      { type: 'image', attrs: { src: URL, alt: null } },
    ],
    ['a file without a URL', 'file', { caption: CAPTION }, p(text('[file]'), ...CAP)],
    ['an image without a URL', 'image', { caption: CAPTION }, p(text('[image]'), ...CAP)],
    [
      'a page that is not known, without its ID of Notion',
      'child_page',
      { title: '', targetId: 'x' },
      { type: 'childPage', attrs: { pageId: null, title: null } },
    ],
    ['a table without rows', 'table', { hasColumnHeader: true }, table([header()])],
    ['code without a language', 'code', {}, { type: 'codeBlock', attrs: { language: null } }],
  ])('builds %s', (_label, type, props, expected) => {
    expect(contentOf([block('b1', type, null, { text: [], props })])).toEqual([expected]);
  });

  it('gives one empty paragraph for no blocks', () => {
    expect(build([])).toEqual({ document: { type: 'doc', content: [p()] }, simplified: [] });
  });
});

describe('blocksToEditorDocument text', () => {
  function inline(...spans: RichTextSpan[]): unknown {
    return contentOf([block('b1', 'paragraph', null, { text: spans })]);
  }

  it('turns annotations and links into marks', () => {
    const all = { bold: true, italic: true, strikethrough: true, underline: true };
    const marks = ['bold', 'italic', 'strike', 'underline'].map((type) => ({ type }));
    expect(inline(span('a', all, URL), span('b', { code: true }), span('c'))).toEqual([
      p(text('a', LINK, ...marks), text('b', { type: 'code' }), text('c')),
    ]);
  });

  it('keeps only code, or the link when there is one, and reports it', () => {
    const spans = [span('a', { code: true, bold: true }), span('b', { code: true }, URL)];
    const blocks = [block('b1', 'paragraph', null, { text: spans })];
    expect(contentOf(blocks)).toEqual([p(text('a', { type: 'code' }), text('b', LINK))]);
    expect(reasonsOf(blocks)).toEqual(['b1: formatting']);
  });

  it('turns every kind of line break into a hardBreak', () => {
    expect(inline(span('a\nb\r\nc\rd'), span('\n', { bold: true }), span('\n\ne'))).toEqual([
      p(
        ...[text('a'), BREAK, text('b'), BREAK, text('c'), BREAK, text('d')],
        ...[BREAK, BREAK, BREAK, text('e')],
      ),
    ]);
  });

  it('keeps line breaks in code, joins its spans and reports lost formatting', () => {
    const spans = [span('a\n', { code: true }), span('\tb', { underline: true })];
    const blocks = [
      block('b1', 'code', null, { text: spans }),
      block('b2', 'code', null, { text: [span('x', { code: true })] }),
      block('b3', 'equation', null, { text: [], props: { expression: 'a\\\\\nb' } }),
    ];
    const code = (value: string) => ({
      type: 'codeBlock',
      attrs: { language: null },
      content: [text(value)],
    });
    expect(contentOf(blocks)).toEqual([code('a\n\tb'), code('x'), code('a\\\\\nb')]);
    expect(reasonsOf(blocks)).toEqual(['b1: formatting', 'b3: no_editor_node']);
  });

  it.each(COLOR_NAMES.flatMap((name) => [name, `${name}_background`]))('keeps %s', (color) => {
    const blocks = [block('b1', 'paragraph', null, { text: [span('a', { color, bold: true })] })];
    const mark = { type: 'color', attrs: { color } };
    expect(contentOf(blocks)).toEqual([p(text('a', { type: 'bold' }, mark))]);
    expect(reasonsOf(blocks)).toEqual([]);
  });

  it('reports a color that is unknown, next to code, in code or in a caption', () => {
    const red = [span('a', { color: 'red' })];
    const blocks = [
      block('b1', 'paragraph', null, { text: [span('a', { color: 'mauve' })] }),
      block('b2', 'paragraph', null, { text: [span('a', { color: 'red', code: true })] }),
      block('b3', 'code', null, { text: red }),
      block('b4', 'image', null, { text: [], props: { url: URL, caption: red } }),
      block('b5', 'file', null, {
        text: [],
        props: { url: URL, caption: [span('a', { code: true })] },
      }),
    ];
    expect(contentOf(blocks).slice(0, 2)).toEqual([p(text('a')), p(text('a', { type: 'code' }))]);
    expect(reasonsOf(blocks)).toEqual(blocks.map(({ id }) => `${id}: formatting`));
  });

  it('shows the text of an unsafe URL without a link and reports it', () => {
    const unsafe = 'javascript:alert(1)';
    const blocks = [
      block('b1', 'paragraph', null, { text: [span('a', {}, unsafe)] }),
      block('b2', 'image', null, { text: [], props: { url: unsafe } }),
    ];
    expect(contentOf(blocks)).toEqual([p(text('a')), p(text(unsafe))]);
    expect(reasonsOf(blocks)).toEqual(['b1: unsafe_url', 'b2: no_editor_node', 'b2: unsafe_url']);
  });
});

describe('blocksToEditorDocument tree', () => {
  const BULLET = 'bulleted_list_item';

  it('shares a list only between neighbours of one type and one parent', () => {
    const blocks = [
      block('a', BULLET),
      block('b', BULLET),
      block('1', 'numbered_list_item'),
      block('c', 'toggle'),
      block('d', BULLET),
      block('x'),
      block('e', BULLET, 'x'),
      block('f', BULLET),
      block('-', 'divider', null, { text: [] }),
      block('g', BULLET),
    ];
    const li = (id: string) => item(p(text(id)));
    expect(contentOf(blocks)).toEqual([
      bullets(li('a'), li('b')),
      { type: 'orderedList', content: [li('1')] },
      { type: 'toggle', content: [p(text('c'))] },
      bullets(li('d')),
      p(text('x')),
      bullets(li('e')),
      bullets(li('f')),
      { type: 'horizontalRule' },
      bullets(li('g')),
    ]);
  });

  it.each(['bulleted_list_item', 'numbered_list_item', 'task'] as const)(
    'puts children inside a %s and continues its list after them',
    (type) => {
      const blocks = [
        block('a', type),
        block('a1', 'heading2', 'a'),
        block('a2', BULLET, 'a'),
        block('a21', 'quote', 'a2'),
        block('b', type),
      ];
      const [list, ...rest] = build(blocks).document.content;
      expect(rest).toEqual([]);
      const inA = [{ type: 'heading' }, bullets(item(p(text('a2')), quote(p(text('a21')))))];
      expect(list).toMatchObject({
        content: [{ content: [{ type: 'paragraph' }, ...inA] }, { content: [p(text('b'))] }],
      });
    },
  );

  it.each([
    ['quote', { type: 'blockquote' }],
    ['callout', { type: 'callout', attrs: { icon: '' } }],
    ['toggle', { type: 'toggle' }],
  ] as const)('puts children inside a %s', (type, node) => {
    const blocks = [block('a', type), block('b', 'paragraph', 'a'), block('c')];
    const content = [p(text('a')), p(text('b'))];
    expect(contentOf(blocks)).toEqual([{ ...node, content }, p(text('c'))]);
    expect(reasonsOf(blocks)).toEqual([]);
  });

  it('makes a heading that is a toggle the title of a toggle', () => {
    const props = { isToggleable: true } as const;
    const blocks = [block('h', 'heading2', null, { props }), block('a', 'divider', 'h', NOTHING)];
    const title = { type: 'heading', attrs: { level: 2 }, content: [text('h')] };
    expect(contentOf(blocks)).toEqual([
      { type: 'toggle', content: [title, { type: 'horizontalRule' }] },
    ]);
    expect(reasonsOf(blocks)).toEqual([]);
  });

  it('fills short rows and marks the headers of a table', () => {
    const row = (id: string, ...cells: string[]): MappedBlock =>
      block(id, 'table_row', 't', {
        text: [],
        props: { cells: cells.map((name) => [span(name)]) },
      });
    const rows = [row('r1', 'a'), row('r2'), row('r3', 'b', 'c', 'd')];
    const build3 = (props: MappedBlockProps) => [
      block('t', 'table', null, { text: [], props }),
      ...rows,
    ];
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((name) => text(name));

    expect(contentOf(build3({}))).toEqual([
      table([cell(a), cell(), cell()], [cell(), cell(), cell()], [cell(b), cell(c), cell(d)]),
    ]);
    expect(contentOf(build3({ hasColumnHeader: true, hasRowHeader: true }))).toEqual([
      table(
        [header(a), header(), header()],
        [header(), cell(), cell()],
        [header(b), cell(c), cell(d)],
      ),
    ]);
    expect(reasonsOf(build3({}))).toEqual([]);
  });

  it('puts blocks into columns and fills an empty column', () => {
    const blocks = [
      block('cs', 'columns', null, NOTHING),
      block('c1', 'column', 'cs', NOTHING),
      block('a', BULLET, 'c1'),
      block('inner', 'columns', 'c1', NOTHING),
      block('c2', 'column', 'cs', NOTHING),
    ];
    expect(contentOf(blocks)).toEqual([
      columns([bullets(item(p(text('a')))), columns([p()])], [p()]),
    ]);
    expect(reasonsOf(blocks)).toEqual([]);
  });

  it('places what the schema forbids in a table or in columns after it and reports it', () => {
    const cells = { text: [], props: { cells: [[span('1')]] } };
    const blocks = [
      block('t', 'table', null, NOTHING),
      block('r1', 'table_row', 't', cells),
      block('q', 'quote', 'r1'),
      block('t2', 'table', 't', NOTHING),
      block('r2', 'table_row', 't', cells),
      block('cs', 'columns', null, NOTHING),
      block('x', 'paragraph', 'cs'),
      block('c', 'column', 'cs'),
      block('c2', 'column', 'c'),
    ];
    const one = cell(text('1'));
    expect(contentOf(blocks)).toEqual([
      ...[table([one], [one]), quote(p(text('q'))), table([cell()])],
      ...[columns([p(text('c')), p(text('[column]'), text(' '), text('c2'))]), p(text('x'))],
    ]);
    expect(reasonsOf(blocks)).toEqual([
      ...['t: nesting', 'r1: nesting', 'cs: nesting', 'c2: no_editor_node'],
    ]);
  });

  it('puts the children of any other block after it and reports lost nesting', () => {
    const blocks = [
      block('a'),
      block('b', 'paragraph', 'a'),
      block('c', 'paragraph', 'b'),
      block('h', 'heading1'),
      block('d', 'paragraph', 'h'),
      block('i', 'image', null, { props: { url: URL } }),
      block('e', 'paragraph', 'i'),
    ];
    const h = { type: 'heading', attrs: { level: 1 }, content: [text('h')] };
    const image = { type: 'image', attrs: { src: URL, alt: 'i' } };
    const before = [p(text('a')), p(text('b')), p(text('c')), h, p(text('d'))];
    expect(contentOf(blocks)).toEqual([...before, image, p(text('e'))]);
    expect(reasonsOf(blocks)).toEqual(['a', 'b', 'h', 'i'].map((id) => `${id}: nesting`));
  });

  it('places a block without its parent at the top level, at its position in the list', () => {
    const blocks = [
      block('a', BULLET),
      block('lost', BULLET, 'gone'),
      block('child', 'paragraph', 'lost'),
      block('b', BULLET),
    ];
    expect(contentOf(blocks)).toEqual([
      bullets(item(p(text('a')))),
      bullets(item(p(text('lost')), p(text('child')))),
      bullets(item(p(text('b')))),
    ]);
    expect(reasonsOf(blocks)).toEqual(['lost: missing_parent']);
  });

  it('places the blocks of a cycle at the top level and keeps what is below them', () => {
    const blocks = [
      block('start'),
      block('a', 'quote', 'c'),
      block('b', 'quote', 'a'),
      block('c', 'quote', 'b'),
      block('below', 'paragraph', 'b'),
      block('self', 'quote', 'self'),
      block('end'),
    ];
    expect(contentOf(blocks)).toEqual([
      p(text('start')),
      quote(p(text('a'))),
      quote(p(text('b')), p(text('below'))),
      quote(p(text('c'))),
      quote(p(text('self'))),
      p(text('end')),
    ]);
    expect(reasonsOf(blocks)).toEqual(['a', 'b', 'c', 'self'].map((id) => `${id}: parent_cycle`));
  });

  it('finds a parent that comes later in the list', () => {
    const blocks = [block('b', 'paragraph', 'a'), block('a', 'quote'), block('c', 'quote', 'b')];
    expect(contentOf(blocks)).toEqual([quote(p(text('a')), p(text('b')), quote(p(text('c'))))]);
  });

  it('keeps blocks with repeated IDs in their own synced copy', () => {
    const copy = (id: string): MappedBlock[] => [
      block(id, 'quote'),
      block('shared', 'quote', id),
      block('text', 'paragraph', 'shared'),
    ];
    const inner = quote(p(text('shared')), p(text('text')));
    expect(contentOf([...copy('original'), ...copy('copy')])).toEqual([
      quote(p(text('original')), inner),
      quote(p(text('copy')), inner),
    ]);
  });

  it('never uses a copy that has ended, also when a position is missing', () => {
    const blocks = [
      block('shared', 'quote'),
      block('a', 'paragraph', 'shared'),
      block('shared', 'quote'),
      block('b', 'paragraph', 'shared', { position: 1 }),
    ];
    expect(contentOf(blocks)).toEqual([
      quote(p(text('shared')), p(text('a'))),
      quote(p(text('shared')), p(text('b'))),
    ]);
  });

  it('uses the position when a block is inside a block with the same ID', () => {
    const blocks = [
      block('a', 'quote'),
      block('a', 'quote', 'a'),
      block('b', 'paragraph', 'a', { position: 1 }),
    ];
    expect(contentOf(blocks)).toEqual([quote(p(text('a')), quote(p(text('a'))), p(text('b')))]);
  });

  it('builds a document from a tree that goes through mapNotionBlocks', () => {
    const rich = (value: string) => ({
      rich_text: [{ type: 'text', plain_text: value, href: null, annotations: PLAIN }],
      color: 'default',
    });
    const node = (
      id: string,
      parentId: string | null,
      position: number,
      type: string,
      content: unknown,
    ): BlockTreeNode => {
      const depth = parentId === null ? 1 : 2;
      return { id, parentId, position, depth, block: { id, type, [type]: content } };
    };
    const nodes = [
      node('h', null, 0, 'heading_1', rich('Plan')),
      node('t', null, 1, 'to_do', { ...rich('Ship'), checked: true }),
      node('t1', 't', 0, 'paragraph', rich('Soon')),
      node('c', null, 2, 'child_page', { title: 'Sub' }),
      node('u', null, 3, 'button', {}),
    ];
    const { blocks } = mapNotionBlocks({ nodes });
    expect(build(blocks)).toEqual({
      document: {
        type: 'doc',
        content: [
          { type: 'heading', attrs: { level: 1 }, content: [text('Plan')] },
          {
            type: 'taskList',
            content: [
              {
                type: 'taskItem',
                attrs: { checked: true },
                content: [p(text('Ship')), p(text('Soon'))],
              },
            ],
          },
          { type: 'childPage', attrs: { pageId: null, title: 'Sub' } },
          p(text('[unsupported]')),
        ],
      },
      simplified: [{ id: 'u', type: 'unsupported', reason: 'no_editor_node' }],
    });
  });
});

describe('blocksToEditorDocument and the editor', () => {
  const RICH = [
    span('a', { bold: true, color: 'red' }),
    span('b', { underline: true }, URL),
    span('\n'),
    span('c', { code: true }),
  ];
  const PLAIN_CAPTION = { url: URL, caption: HI };

  /** What `documentToBlocks` must return for a block that is not an exception. */
  function readBack({ type, text: own, props }: MappedBlock, children: MarkdownBlock[]) {
    const { caption = [], url = '', cells = [], title = '' } = props;
    const { checked = false, language = '', icon = '' } = props;
    const blocks: Partial<Record<BlockType, MarkdownBlock>> = {
      divider: { type },
      image: { type, text: caption, url },
      file: { type, text: caption, url },
      bookmark: { type, text: caption, url, children },
      child_page: { type, text: [span(title)] },
      table: { type, children },
      table_row: { type, cells },
      columns: { type, children },
      column: { type, children },
      code: { type, text: own, language },
      task: { type, text: own, checked, children },
      callout: { type, text: own, icon, children },
    };
    const isLine = type === 'paragraph' || type.startsWith('heading');
    return blocks[type] ?? { type, text: own, ...(isLine ? {} : { children }) };
  }

  const SAMPLES: readonly MappedBlock[] = [
    ...(['paragraph', 'heading1', 'heading2', 'heading3', 'heading4'] as const).map((type) =>
      block(type, type, null, { text: RICH }),
    ),
    ...(['bulleted_list_item', 'numbered_list_item', 'quote', 'toggle'] as const).map((type) =>
      block(type, type, null, { text: RICH }),
    ),
    block('task', 'task', null, { text: RICH, props: { checked: true } }),
    block('open task', 'task', 'task', { text: HI, props: { checked: false } }),
    block('callout', 'callout', null, { text: RICH, props: { icon: '🔥' } }),
    block('in callout', 'numbered_list_item', 'callout', { text: HI }),
    block('code', 'code', null, { text: [span('a\nb')], props: { language: 'c++' } }),
    block('divider', 'divider', null, NOTHING),
    ...(['image', 'file', 'bookmark'] as const).map((type) =>
      block(type, type, null, { text: [], props: PLAIN_CAPTION }),
    ),
    block('child_page', 'child_page', null, { text: [], props: { title: 'Sub' } }),
    block('table', 'table', null, NOTHING),
    block('row 1', 'table_row', 'table', { text: [], props: { cells: [RICH, []] } }),
    block('row 2', 'table_row', 'table', { text: [], props: { cells: [HI, RICH] } }),
    block('columns', 'columns', null, NOTHING),
    block('column', 'column', 'columns', NOTHING),
    block('in column', 'toggle', 'column', { text: RICH }),
    block('in toggle', 'paragraph', 'in column', { text: HI }),
  ];

  it('gives the same blocks for every type that both know', () => {
    const children = new Map<string | null, MarkdownBlock[]>([[null, []]]);
    for (const sample of SAMPLES) {
      const own: MarkdownBlock[] = [];
      children.set(sample.id, own);
      children.get(sample.parentId)?.push(readBack(sample, own));
    }
    const { document, simplified } = build(SAMPLES);
    expect(documentToBlocks(document).blocks).toEqual(children.get(null));
    expect(simplified).toEqual([]);
  });

  it('gives another type only for the exceptions in the comment', () => {
    const known = new Set(SAMPLES.map(({ type }) => type));
    const others = BLOCK_TYPES.filter((type) => !known.has(type)).map((type) => {
      const { text: own = [], props = {} } = CASES[type];
      const [first] = documentToBlocks(
        build([block('b1', type, null, { text: own, props })]).document,
      ).blocks;
      return `${type}: ${first?.type}`;
    });
    expect(others.sort()).toEqual(
      [
        ...['embed: bookmark', 'link_preview: bookmark'],
        ...['video: file', 'audio: file', 'pdf: file', 'equation: code'],
        ...['table_of_contents', 'breadcrumb', 'child_database', 'link_to_page', 'template'].map(
          (type) => `${type}: paragraph`,
        ),
        ...['tabs', 'tab', 'meeting_notes', 'unsupported', 'synced_block'].map(
          (type) => `${type}: paragraph`,
        ),
      ].sort(),
    );
  });

  const read = (name: string): string =>
    readFileSync(
      new globalThis.URL(`../../../apps/web/src/editor/${name}`, import.meta.url),
      'utf8',
    );
  const schema = read('schema.ts');
  const definitions = [
    'planned-blocks.ts',
    'container-blocks.ts',
    'media-blocks.ts',
    'color-mark.ts',
  ]
    .map(read)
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

  function isInSchema(list: 'NODE_NAMES' | 'MARK_NAMES', name: string): boolean {
    return between(schema, `export const ${list} = [`, ']').includes(`'${name}',`);
  }

  function hasAttribute(type: string, name: string): boolean {
    const extension = TIPTAP.get(`${type}.${name}`);
    if (extension !== undefined) {
      return between(schema, 'documentExtensions: Extensions = [', '\n];').includes(extension);
    }
    const definition = between(definitions, `name: '${type}',`, '\nexport const ');
    const stored = between(definition, 'attributes: [', ']').includes(`'${name}'`);
    return (
      stored ||
      between(definition, 'addAttributes: () => ({', '  renderHTML').includes(`${name}: {`)
    );
  }

  it('writes only nodes, marks and attributes that the schema of the web app has', () => {
    const all = BLOCK_TYPES.map((type) =>
      block(type, type, null, { text: CASES[type].text ?? [], props: CASES[type].props ?? {} }),
    );
    const nodes = new Set<string>();
    const marks = new Set<string>();
    const attributes = new Set<string>();
    const note = (names: Set<string>, value: unknown): void => {
      const { type, attrs } = isObject(value) ? value : {};
      names.add(String(type));
      Object.keys(isObject(attrs) ? attrs : {}).forEach((name) =>
        attributes.add(`${String(type)}.${name}`),
      );
    };
    const everyFormat = { bold: true, italic: true, strikethrough: true, underline: true };
    const texts = [span('a\n', { ...everyFormat, color: 'red' }, URL), span('b', { code: true })];
    const rows = [
      block('t', 'table', null, { text: [], props: { hasColumnHeader: true } }),
      block('r', 'table_row', 't', NOTHING),
      block('s', 'table_row', 't', NOTHING),
    ];
    const stack: unknown[] = [
      build([...all, ...rows, block('x', 'paragraph', null, { text: texts })]).document,
    ];
    for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
      note(nodes, node);
      if (isObject(node)) {
        stack.push(...(Array.isArray(node['content']) ? node['content'] : []));
        (Array.isArray(node['marks']) ? node['marks'] : []).forEach((mark) => note(marks, mark));
      }
    }

    // Everything that the checker knows was written, so nothing is left out here.
    expect([...nodes].sort()).toEqual([...RULES.keys(), ...LEAVES, 'text'].sort());
    expect([...marks].sort()).toEqual([...MARKS].sort());
    expect([...nodes].filter((name) => !isInSchema('NODE_NAMES', name))).toEqual([]);
    expect([...marks].filter((name) => !isInSchema('MARK_NAMES', name))).toEqual([]);
    const known = [...ATTRIBUTES].flatMap(([type, checks]) =>
      Object.keys(checks).map((name) => `${String(type)}.${name}`),
    );
    expect([...attributes].sort()).toEqual(known.sort());
    const missing = known.filter((name) => {
      const [type = '', attribute = ''] = name.split('.');
      return !hasAttribute(type, attribute);
    });
    expect(missing).toEqual([]);
  });

  it('notices a node, a mark and an attribute that the schema does not have', () => {
    expect(isInSchema('NODE_NAMES', 'linkPreview')).toBe(false);
    expect(isInSchema('MARK_NAMES', 'highlight')).toBe(false);
    expect(hasAttribute('image', 'width')).toBe(false);
    expect(hasAttribute('bookmark', 'name')).toBe(false);
    expect(hasAttribute('callout', 'color')).toBe(false);
  });
});

/** A small generator with a seed, so a failing list can be built again. */
function randomSource(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % limit;
  };
}

function randomBlocks(seed: number): MappedBlock[] {
  const next = randomSource(seed);
  const spans = (value: string): RichTextSpan[] => {
    const flags = { bold: next(3) === 0, italic: next(4) === 0, code: next(3) === 0 };
    const color = ['default', 'red', 'blue_background', 'mauve'][next(4)] ?? 'default';
    const link = next(4) === 0 ? URL : null;
    return next(5) === 0
      ? [span('')]
      : [span(value, { ...flags, color }, link), span(next(3) === 0 ? '\n' : '')];
  };
  const count = next(40);
  let last: BlockType = 'paragraph';
  return Array.from({ length: count }, (_, index) => {
    const parent = next(count + 2);
    const props: MappedBlockProps = {
      checked: next(2) === 0,
      cells: [spans(`<cell ${index}>`), ...Array.from({ length: next(3) }, () => [])],
      hasColumnHeader: next(2) === 0,
      hasRowHeader: next(2) === 0,
      title: next(2) === 0 ? '' : `<title ${index}>`,
      ...(next(2) === 0 ? { isToggleable: true } : {}),
      caption: spans(`<caption ${index}>`),
      expression: next(2) === 0 ? '' : `<expression ${index}>`,
      ...(next(2) === 0 ? { url: URL } : {}),
    };
    // Rows and columns would hardly ever be in a parent of their own.
    const inside = last === 'table' ? 'table_row' : last === 'columns' ? 'column' : undefined;
    const random = BLOCK_TYPES[next(BLOCK_TYPES.length)] ?? 'paragraph';
    last = next(2) === 0 ? (inside ?? random) : random;
    return {
      // Some IDs repeat, some parents are missing, come later or form a cycle.
      id: `b${next(10) === 0 ? 0 : index}`,
      parentId: next(3) === 0 ? null : `b${next(4) === 0 ? parent : Math.max(index - 1, 0)}`,
      position: next(3),
      type: last,
      text: spans(`<text ${index}>`),
      props,
    };
  });
}

const PROP_TEXT = new Map<BlockType, (props: MappedBlockProps) => readonly RichTextSpan[]>([
  ['table_row', ({ cells = [] }) => cells.flat()],
  ['equation', ({ expression = '' }) => [span(expression)]],
  ...(['child_page', 'child_database', 'link_to_page'] as const).map(
    (type) => [type, ({ title = '' }: MappedBlockProps) => [span(title)]] as const,
  ),
  ...(['image', 'video', 'audio', 'file', 'pdf', 'bookmark', 'embed', 'link_preview'] as const).map(
    (type) => [type, ({ caption = [] }: MappedBlockProps) => caption] as const,
  ),
]);

describe('blocksToEditorDocument limits', () => {
  it('follows the rules and loses no text and no block in 500 random lists', () => {
    const seen = new Set<SimplifiedReason>();
    for (let seed = 1; seed <= 500; seed += 1) {
      const blocks = randomBlocks(seed);
      const { document, simplified } = build(blocks);
      const all = inspect(document).text;
      const shown = blocks.flatMap(({ type, text: own, props }) =>
        [...own, ...(PROP_TEXT.get(type)?.(props) ?? [])].map((part) => part.text.trim()),
      );
      const wrong = shown.filter((part) => part !== '' && all.split(part).length !== 2);
      expect(wrong, `list ${seed}`).toEqual([]);
      // Whether a row or a column has its node depends on its parent.
      const isFixed = ({ type }: { type: BlockType }) => type !== 'table_row' && type !== 'column';
      const other = blocks.filter(
        ({ type, props }) =>
          CASES[type].isNative === undefined ||
          (['image', 'file', 'bookmark'].includes(type) && props.url === undefined),
      );
      const reported = simplified.filter(({ reason }) => reason === 'no_editor_node');
      const label = (list: readonly { id: string; type: BlockType }[]): string[] =>
        list
          .filter(isFixed)
          .map(({ id, type }) => `${id} ${type}`)
          .sort();
      expect(label(reported)).toEqual(label(other));
      simplified.forEach(({ reason }) => seen.add(reason));
    }
    expect([...seen].sort()).toEqual(
      ['formatting', 'missing_parent', 'nesting', 'no_editor_node', 'parent_cycle'].sort(),
    );
  }, 60_000);

  it('builds 100,000 blocks', () => {
    const blocks = Array.from({ length: 100_000 }, (_, index) =>
      block(
        `b${index}`,
        'bulleted_list_item',
        index % 10 === 0 ? null : `b${index - (index % 10)}`,
      ),
    );
    const { document, simplified } = blocksToEditorDocument(blocks);
    const { problems, text: all } = inspect(document);
    expect(problems).toEqual([]);
    expect(all).toHaveLength(blocks.reduce((sum, { id }) => sum + id.length, 0));
    expect(document.content).toHaveLength(1);
    expect(simplified).toEqual([]);
  }, 60_000);

  it('builds 100,000 blocks in tables and columns', () => {
    const TYPES = ['table', 'table_row', 'table_row', 'columns', 'column'] as const;
    const blocks = Array.from({ length: 100_000 }, (_, index) => {
      const place = index % 5;
      const parent = place === 0 || place === 3 ? null : `b${index - (place === 2 ? 2 : 1)}`;
      return block(`b${index}`, TYPES[place], parent);
    });
    const { document, simplified } = blocksToEditorDocument(blocks);
    const { problems, text: all } = inspect(document);
    expect(problems).toEqual([]);
    expect(all).toHaveLength(blocks.reduce((sum, { id }) => sum + id.length, 0));
    expect(simplified).toEqual([]);
  }, 60_000);

  it('builds 5,000 nested columns', () => {
    const blocks = Array.from({ length: 5000 }, (_, index) =>
      block(
        `<${index}>`,
        index % 2 === 0 ? 'columns' : 'column',
        index === 0 ? null : `<${index - 1}>`,
      ),
    );
    const { document, simplified } = blocksToEditorDocument(blocks);
    expect(inspect(document)).toEqual({ problems: [], text: blocks.map(({ id }) => id).join('') });
    expect(simplified).toEqual([]);
  }, 60_000);

  const NESTED = ['bulleted_list_item', 'task', 'toggle', 'callout', 'quote', 'table', 'paragraph'];
  it.each(BLOCK_TYPES.filter((type) => NESTED.includes(type)))(
    'builds 5,000 nested blocks of the type %s, also as a cycle',
    (type) => {
      const blocks = Array.from({ length: 5000 }, (_, index) =>
        block(`<${index}>`, type, index === 0 ? null : `<${index - 1}>`),
      );
      const { problems, text: all } = inspect(blocksToEditorDocument(blocks).document);
      expect(problems).toEqual([]);
      expect(all).toBe(blocks.map(({ id }) => id).join(''));

      const cycle = [block('<0>', type, '<4999>'), ...blocks.slice(1)];
      const { document, simplified } = blocksToEditorDocument(cycle);
      expect(inspect(document)).toEqual({ problems: [], text: all });
      expect(simplified).toHaveLength(5000);
    },
    60_000,
  );
});

describe('the checker of this test', () => {
  const color = (name: string) => ({ type: 'color', attrs: { color: name } });

  it.each<[string, unknown]>([
    ['an empty document', { type: 'doc', content: [] }],
    ['an empty text', { type: 'doc', content: [p(text(''))] }],
    ['a line break in a text', { type: 'doc', content: [p(text('a\nb'))] }],
    ['a list item without a paragraph', { type: 'doc', content: [bullets(item(quote(p())))] }],
    ['an empty quote', { type: 'doc', content: [quote()] }],
    ['an empty list', { type: 'doc', content: [bullets()] }],
    [
      'code with bold',
      { type: 'doc', content: [p(text('a', { type: 'code' }, { type: 'bold' }))] },
    ],
    [
      'marks in a code block',
      {
        type: 'doc',
        content: [
          { type: 'codeBlock', attrs: { language: null }, content: [text('a', { type: 'bold' })] },
        ],
      },
    ],
    ['text without a paragraph', { type: 'doc', content: [text('a')] }],
    ['an unknown node', { type: 'doc', content: [{ type: 'video' }] }],
    ['an unknown color', { type: 'doc', content: [p(text('a', color('mauve')))] }],
    ['a table without rows', { type: 'doc', content: [table()] }],
    ['a row without cells', { type: 'doc', content: [table([])] }],
    ['rows of different length', { type: 'doc', content: [table([cell()], [cell(), cell()])] }],
    [
      'a row outside of a table',
      { type: 'doc', content: [{ type: 'tableRow', content: [cell()] }] },
    ],
    ['a block in columns', { type: 'doc', content: [{ type: 'columns', content: [p()] }] }],
    ['an empty column', { type: 'doc', content: [columns([])] }],
    ['an empty toggle', { type: 'doc', content: [{ type: 'toggle', content: [] }] }],
    ['a callout without an icon', { type: 'doc', content: [{ type: 'callout', content: [p()] }] }],
    ['an extra attribute', { type: 'doc', content: [{ ...FILE, attrs: { url: URL, size: 1 } }] }],
    [
      'a task without its state',
      {
        type: 'doc',
        content: [{ type: 'taskList', content: [{ type: 'taskItem', content: [p()] }] }],
      },
    ],
  ])('rejects %s', (_label, document) => {
    expect(inspect(document).problems).not.toEqual([]);
  });
});
