import { describe, expect, it } from 'vitest';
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

const BREAK = { type: 'hardBreak' };
const LINK = { type: 'link', attrs: { href: URL } };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const NODES = 'paragraph heading codeBlock horizontalRule blockquote bulletList orderedList';
const BLOCK_NODES: ReadonlySet<unknown> = new Set(NODES.split(' '));
const INLINE: ReadonlySet<unknown> = new Set(['text', 'hardBreak']);
const TEXT: ReadonlySet<unknown> = new Set(['text']);
const LIST_ITEM: ReadonlySet<unknown> = new Set(['listItem']);

/** The allowed children of each node, and whether it may be empty. */
const RULES = new Map<unknown, readonly [ReadonlySet<unknown>, boolean]>([
  ['doc', [BLOCK_NODES, false]],
  ['blockquote', [BLOCK_NODES, false]],
  ['listItem', [BLOCK_NODES, false]],
  ['bulletList', [LIST_ITEM, false]],
  ['orderedList', [LIST_ITEM, false]],
  ['paragraph', [INLINE, true]],
  ['heading', [INLINE, true]],
  ['codeBlock', [TEXT, true]],
]);
const SIMPLE_MARKS: ReadonlySet<unknown> = new Set('bold italic strike underline code'.split(' '));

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
  const areKnown = marks.every(({ type, attrs }) =>
    type === 'link' ? isObject(attrs) && typeof attrs['href'] === 'string' : SIMPLE_MARKS.has(type),
  );
  return areKnown ? null : 'unknown mark';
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
    if (type === 'hardBreak' || type === 'horizontalRule') {
      if (Object.keys(node).length !== 1) {
        problems.push(`${type} has more than a type`);
      }
      continue;
    }
    const rule = RULES.get(type);
    if (rule === undefined) {
      problems.push(`unknown node ${String(type)}`);
      continue;
    }
    const level = isObject(attrs) ? attrs['level'] : undefined;
    if (type === 'heading' && ![1, 2, 3, 4].some((known) => known === level)) {
      problems.push('a heading has no level');
    }
    if (type === 'codeBlock' && !(isObject(attrs) && 'language' in attrs)) {
      problems.push('a codeBlock has no language');
    }
    const [allowed, mayBeEmpty] = rule;
    const children: readonly unknown[] = Array.isArray(content) ? content : [];
    if (children.length === 0 && (!mayBeEmpty || content !== undefined)) {
      problems.push(`${String(type)} is empty`);
    }
    if (type === 'listItem' && !(isObject(children[0]) && children[0]['type'] === 'paragraph')) {
      problems.push('a listItem does not start with a paragraph');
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
  return result;
}

function contentOf(blocks: readonly MappedBlock[]): unknown {
  return build(blocks).document.content;
}

function reasonsOf(blocks: readonly MappedBlock[]): string[] {
  return build(blocks).simplified.map(({ id, reason }) => `${id}: ${reason}`);
}

const HI = [span('Hi')];
const CAPTION = [span('Cap', { bold: true })];
const MEDIA: MappedBlockProps = { url: URL, caption: CAPTION };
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

function media(type: BlockType): Case {
  return { props: MEDIA, content: [p(text(`[${type}]`, LINK), ...CAP)] };
}

function address(): Case {
  return { props: MEDIA, content: [p(text(URL, LINK), ...CAP)] };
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
    content: [bullets(item(p(text('[x] '), text('Hi'))))],
  },
  toggle: { text: HI, content: [bullets(item(p(text('Hi'))))] },
  callout: { text: HI, props: { icon: '💡' }, content: [quote(p(text('💡 '), text('Hi')))] },
  equation: {
    props: { expression: 'e=mc^2' },
    content: [{ type: 'codeBlock', attrs: { language: null }, content: [text('e=mc^2')] }],
  },
  table_row: {
    props: { cells: [[span('a')], [], [span('b', { italic: true })]] },
    content: [p(text('a'), text(' | '), text(' | '), text('b', { type: 'italic' }))],
  },
  image: media('image'),
  video: media('video'),
  audio: media('audio'),
  file: media('file'),
  pdf: media('pdf'),
  bookmark: address(),
  embed: address(),
  link_preview: address(),
  child_page: titled(),
  child_database: titled(),
  link_to_page: { props: { targetId: 'x' }, content: [p(text('[link_to_page]'))] },
  table: named('table'),
  columns: named('columns'),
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
    ['an open task', 'task', { checked: false }, bullets(item(p(text('[ ] '))))],
    ['a callout without an icon', 'callout', {}, quote(p())],
    ['an image without a URL', 'image', { caption: CAPTION }, p(text('[image]'), ...CAP)],
    ['a bookmark without a caption', 'bookmark', { url: URL }, p(text(URL, LINK))],
    ['a page without a title', 'child_page', { title: '' }, p(text('[child_page]'))],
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

  it('reports a color', () => {
    const spans = [span('a', { color: 'red' }), span('b', { color: 'blue_background' })];
    expect(reasonsOf([block('b1', 'paragraph', null, { text: spans })])).toEqual([
      'b1: formatting',
    ]);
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
      bullets(li('c')),
      bullets(li('d')),
      p(text('x')),
      bullets(li('e')),
      bullets(li('f')),
      { type: 'horizontalRule' },
      bullets(li('g')),
    ]);
  });

  it.each(['bulleted_list_item', 'numbered_list_item', 'task', 'toggle'] as const)(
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
      expect(list).toMatchObject({
        content: [
          item(
            { type: 'paragraph' },
            { type: 'heading' },
            bullets(item(p(text('a2')), quote(p(text('a21'))))),
          ),
          item({ type: 'paragraph' }),
        ],
      });
    },
  );

  it.each(['quote', 'callout'] as const)('puts children inside a %s', (type) => {
    const blocks = [block('a', type), block('b', 'paragraph', 'a'), block('c')];
    expect(contentOf(blocks)).toEqual([quote(p(text('a')), p(text('b'))), p(text('c'))]);
  });

  it('puts the children of any other block after it and reports lost nesting', () => {
    const toggle = { props: { isToggleable: true } } as const;
    const blocks = [
      block('a'),
      block('b', 'paragraph', 'a'),
      block('c', 'paragraph', 'b'),
      block('h', 'heading1', null, toggle),
      block('d', 'paragraph', 'h'),
      block('t', 'table', null, { text: [] }),
      block('r', 'table_row', 't'),
    ];
    const { document, simplified } = build(blocks);
    const h = { type: 'heading', attrs: { level: 1 }, content: [text('h')] };
    const before = [p(text('a')), p(text('b')), p(text('c')), h, p(text('d'))];
    expect(document.content).toEqual([...before, p(text('[table]')), p(text('r'))]);
    expect(simplified).toEqual([
      { id: 'a', type: 'paragraph', reason: 'nesting' },
      { id: 'b', type: 'paragraph', reason: 'nesting' },
      { id: 'h', type: 'heading1', reason: 'toggle_heading' },
      { id: 't', type: 'table', reason: 'no_editor_node' },
      { id: 'r', type: 'table_row', reason: 'no_editor_node' },
    ]);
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
          bullets(item(p(text('[x] '), text('Ship')), p(text('Soon')))),
          p(text('[Sub]')),
          p(text('[unsupported]')),
        ],
      },
      simplified: [
        { id: 't', type: 'task', reason: 'no_editor_node' },
        { id: 'c', type: 'child_page', reason: 'no_editor_node' },
        { id: 'u', type: 'unsupported', reason: 'no_editor_node' },
      ],
    });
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
    const link = next(4) === 0 ? URL : null;
    return next(5) === 0 ? [span('')] : [span(value, flags, link), span(next(3) === 0 ? '\n' : '')];
  };
  const count = next(40);
  return Array.from({ length: count }, (_, index) => {
    const parent = next(count + 2);
    const props: MappedBlockProps = {
      checked: next(2) === 0,
      cells: [spans(`<cell ${index}>`), []],
      caption: spans(`<caption ${index}>`),
      expression: next(2) === 0 ? '' : `<expression ${index}>`,
      ...(next(2) === 0 ? { url: URL } : {}),
    };
    return {
      // Some IDs repeat, some parents are missing, come later or form a cycle.
      id: `b${next(10) === 0 ? 0 : index}`,
      parentId: next(3) === 0 ? null : `b${next(4) === 0 ? parent : Math.max(index - 1, 0)}`,
      position: next(3),
      type: BLOCK_TYPES[next(BLOCK_TYPES.length)] ?? 'paragraph',
      text: spans(`<text ${index}>`),
      props,
    };
  });
}

const PROP_TEXT = new Map<BlockType, (props: MappedBlockProps) => readonly RichTextSpan[]>([
  ['table_row', ({ cells = [] }) => cells.flat()],
  ['equation', ({ expression = '' }) => [span(expression)]],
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
      const other = blocks.filter(({ type }) => CASES[type].isNative === undefined);
      const reported = simplified.filter(({ reason }) => reason === 'no_editor_node');
      const names = (list: readonly { id: string; type: string }[]): string[] =>
        list.map(({ id, type }) => `${id} ${type}`).sort();
      expect(names(reported)).toEqual(names(other));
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

  it.each(['bulleted_list_item', 'quote', 'paragraph'] as const)(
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
  ])('rejects %s', (_label, document) => {
    expect(inspect(document).problems).not.toEqual([]);
  });
});
