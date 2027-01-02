import { describe, expect, it } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import type { RichTextAnnotations, RichTextSpan } from '@notnote/shared';
import { blocksToHtml, blocksToMarkdown, documentToBlocks } from '../src/index';
import type { DocumentBlocks, MarkdownBlock } from '../src/index';

const MAX_LARGE_CPU_MS = 6_000;
const MAX_SCALING_RATIO = 40;
const URL = 'https://example.com/a';
const PLAIN: RichTextAnnotations = {
  bold: false,
  italic: false,
  strikethrough: false,
  underline: false,
  code: false,
  color: 'default',
};

interface JsonNode {
  readonly type: string;
  readonly text?: string;
  readonly attrs?: Readonly<Record<string, unknown>>;
  readonly marks?: readonly unknown[];
  readonly content?: readonly unknown[];
}

function span(
  text: string,
  annotations: Partial<RichTextAnnotations> = {},
  link: string | null = null,
): RichTextSpan {
  return { text, annotations: { ...PLAIN, ...annotations }, link };
}

const node = (type: string, ...content: readonly unknown[]): JsonNode => ({ type, content });
const withAttrs = (value: JsonNode, attrs: Readonly<Record<string, unknown>>): JsonNode => ({
  ...value,
  attrs,
});
const text = (value: string, ...marks: readonly unknown[]): JsonNode =>
  marks.length === 0 ? { type: 'text', text: value } : { type: 'text', text: value, marks };
const mark = (type: string): JsonNode => ({ type });
const link = (href: unknown): JsonNode => ({ type: 'link', attrs: { href } });
const color = (value: unknown): JsonNode => ({ type: 'color', attrs: { color: value } });
const p = (value = ''): JsonNode =>
  value === '' ? { type: 'paragraph' } : node('paragraph', text(value));
const item = (...content: readonly unknown[]): JsonNode => node('listItem', ...content);
const hardBreak: JsonNode = { type: 'hardBreak' };

const paragraph = (value = ''): MarkdownBlock => ({
  type: 'paragraph',
  text: value === '' ? [] : [span(value)],
});
const parent = (
  type: 'bulleted_list_item' | 'numbered_list_item' | 'quote',
  value: string,
  ...children: readonly MarkdownBlock[]
): MarkdownBlock => ({ type, text: value === '' ? [] : [span(value)], children });

const read = (...content: readonly unknown[]): DocumentBlocks =>
  documentToBlocks({ type: 'doc', content });

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

/** The CPU time of the fastest of three runs, after one run to warm up. */
function cpuMsOf(document: unknown, check: (result: DocumentBlocks) => void): number {
  const timedRun = (): number => {
    const started = process.threadCpuUsage();
    const result = documentToBlocks(document);
    const cpu = process.threadCpuUsage(started);
    check(result);
    return (cpu.user + cpu.system) / 1_000;
  };
  timedRun();
  return Math.min(timedRun(), timedRun(), timedRun());
}

type Case = readonly [
  name: string,
  input: JsonNode,
  expected: readonly MarkdownBlock[],
  unsupported?: readonly (readonly [string, number])[],
];

const heading = (level: number, type: MarkdownBlock['type']): Case => [
  `heading ${level}`,
  withAttrs(node('heading', text('a')), { level }),
  [{ type, text: [span('a')] }],
];

const marked = (type: string, annotations: Partial<RichTextAnnotations>): Case => [
  type,
  node('paragraph', text('a', mark(type)), text('b')),
  [{ type: 'paragraph', text: [span('a', annotations), span('b')] }],
];

const row = (...cells: readonly (readonly RichTextSpan[])[]): MarkdownBlock => ({
  type: 'table_row',
  cells,
});

const CASES: readonly Case[] = [
  ['paragraph', p('a'), [paragraph('a')]],
  ['empty paragraph', p(), [paragraph()]],
  heading(1, 'heading1'),
  heading(2, 'heading2'),
  heading(3, 'heading3'),
  heading(4, 'heading4'),
  heading(5, 'heading4'),
  heading(6, 'heading4'),
  [
    'bulletList and listItem',
    node('bulletList', item(p('a')), item(p('b'))),
    [parent('bulleted_list_item', 'a'), parent('bulleted_list_item', 'b')],
  ],
  [
    'orderedList',
    withAttrs(node('orderedList', item(p('a'), p('b'))), { start: 3 }),
    [parent('numbered_list_item', 'a', paragraph('b'))],
  ],
  [
    'taskList and taskItem',
    node(
      'taskList',
      withAttrs(node('taskItem', p('a'), p('b')), { checked: true }),
      withAttrs(node('taskItem', p('c')), { checked: false }),
    ),
    [
      { type: 'task', checked: true, text: [span('a')], children: [paragraph('b')] },
      { type: 'task', checked: false, text: [span('c')], children: [] },
    ],
  ],
  [
    'blockquote',
    node('blockquote', p('a'), p('b'), node('bulletList', item(p('c')))),
    [parent('quote', 'a', paragraph('b'), parent('bulleted_list_item', 'c'))],
  ],
  [
    'codeBlock',
    withAttrs(node('codeBlock', text('a\n  b')), { language: 'ts' }),
    [{ type: 'code', text: [span('a\n  b')], language: 'ts' }],
  ],
  [
    'codeBlock without a language',
    withAttrs(node('codeBlock'), { language: null }),
    [{ type: 'code', text: [] }],
  ],
  ['horizontalRule', { type: 'horizontalRule' }, [{ type: 'divider' }]],
  ['hardBreak', node('paragraph', text('a'), hardBreak, text('b')), [paragraph('a\nb')]],
  [
    'table, tableRow, tableHeader and tableCell',
    node(
      'table',
      node('tableRow', node('tableHeader', p('a')), node('tableHeader', p())),
      node('tableRow', node('tableCell', p('b'), p(), p('c')), node('tableCell')),
    ),
    [{ type: 'table', children: [row([span('a')], []), row([span('b\n\nc')], [])] }],
  ],
  marked('bold', { bold: true }),
  marked('italic', { italic: true }),
  marked('strike', { strikethrough: true }),
  marked('underline', { underline: true }),
  marked('code', { code: true }),
  [
    'link',
    node('paragraph', text('a', link(URL), mark('bold')), text('b')),
    [{ type: 'paragraph', text: [span('a', { bold: true }, URL), span('b')] }],
  ],
  [
    'unknown mark',
    node('paragraph', text('a', mark('highlight'), mark('bold')), text('b', mark('highlight'))),
    [{ type: 'paragraph', text: [span('a', { bold: true }), span('b')] }],
    [['highlight', 2]],
  ],
  ['unknown node with text', node('widget', text('a')), [paragraph('a')], [['widget', 1]]],
  [
    'unknown node with blocks',
    node('widget', p('a'), node('bulletList', item(p('b')))),
    [paragraph('a'), parent('bulleted_list_item', 'b')],
    [['widget', 1]],
  ],
  ['unknown node without text', { type: 'chart', attrs: { src: URL } }, [], [['chart', 1]]],
  [
    'toggle',
    node('toggle', p('a'), p('b'), node('bulletList', item(p('c')))),
    [
      {
        type: 'toggle',
        text: [span('a')],
        children: [paragraph('b'), parent('bulleted_list_item', 'c')],
      },
    ],
  ],
  [
    'callout',
    withAttrs(node('callout', p('a'), p('b')), { icon: '🔥' }),
    [{ type: 'callout', icon: '🔥', text: [span('a')], children: [paragraph('b')] }],
  ],
  [
    'callout without an icon',
    withAttrs(node('callout', p('a')), { icon: null }),
    [{ type: 'callout', text: [span('a')], children: [] }],
  ],
  [
    'image',
    { type: 'image', attrs: { src: URL, alt: 'A cat' } },
    [{ type: 'image', text: [span('A cat')], url: URL }],
  ],
  [
    'image without alt text',
    { type: 'image', attrs: { src: URL, alt: null } },
    [{ type: 'image', text: [], url: URL }],
  ],
  [
    'bookmark',
    { type: 'bookmark', attrs: { url: URL, title: 'a', description: 'b' } },
    [{ type: 'bookmark', text: [span('a')], url: URL, children: [paragraph('b')] }],
  ],
  [
    'file',
    { type: 'file', attrs: { url: URL, name: 'a.pdf' } },
    [{ type: 'file', text: [span('a.pdf')], url: URL }],
  ],
  [
    'childPage',
    { type: 'childPage', attrs: { pageId: 'x', title: 'Plan' } },
    [{ type: 'child_page', text: [span('Plan')] }],
  ],
  [
    'video',
    { type: 'video', attrs: { src: URL, caption: 'a' } },
    [{ type: 'video', text: [span('a')], url: URL }],
  ],
  [
    'audio without a caption',
    { type: 'audio', attrs: { src: URL, caption: null } },
    [{ type: 'audio', text: [], url: URL }],
  ],
  [
    'pdf',
    { type: 'pdf', attrs: { src: URL, name: 'a.pdf' } },
    [{ type: 'pdf', text: [span('a.pdf')], url: URL }],
  ],
  [
    'equation',
    { type: 'equation', attrs: { expression: 'x^2' } },
    [{ type: 'equation', expression: 'x^2' }],
  ],
  ['tableOfContents', { type: 'tableOfContents' }, [{ type: 'table_of_contents' }]],
  ['breadcrumb', { type: 'breadcrumb' }, [{ type: 'breadcrumb' }]],
  [
    'columns and column',
    node('columns', node('column', p('a')), node('column', p('b'))),
    [
      {
        type: 'columns',
        children: [
          { type: 'column', children: [paragraph('a')] },
          { type: 'column', children: [paragraph('b')] },
        ],
      },
    ],
  ],
  [
    'syncedBlock',
    node('syncedBlock', p('a')),
    [{ type: 'synced_block', children: [paragraph('a')] }],
  ],
  [
    'mention with a label',
    node('paragraph', text('a '), { type: 'mention', attrs: { id: 'x', label: '@Bob' } }),
    [paragraph('a @Bob')],
    [['mention', 1]],
  ],
  [
    'color',
    node(
      'paragraph',
      text('a', color('red'), mark('bold')),
      text('b', color('blue_background')),
      text('c', color('url(x)')),
    ),
    [
      {
        type: 'paragraph',
        text: [
          span('a', { color: 'red', bold: true }),
          span('b', { color: 'blue_background' }),
          span('c'),
        ],
      },
    ],
    [['color', 1]],
  ],
];

describe('uploaded images and files', () => {
  const image = { type: 'image', attrs: { src: null, alt: 'A cat', name: 'cat.png', fileId: 'f' } };
  const file = { type: 'file', attrs: { url: null, name: 'a.pdf', fileId: 'g', pageId: 'p' } };
  const waiting = { type: 'file', attrs: { name: 'b.zip', uploadId: 'u' } };

  it('leave their names and are counted, because their bytes are not in the document', () => {
    const { blocks, unsupported } = read(image, file, waiting, {
      type: 'image',
      attrs: { fileId: 'x' },
    });
    expect(blocks).toStrictEqual([
      { type: 'paragraph', text: [span('[image that is not in this export: cat.png]')] },
      { type: 'paragraph', text: [span('[file that is not in this export: a.pdf]')] },
      { type: 'paragraph', text: [span('[file that is not in this export: b.zip]')] },
      { type: 'paragraph', text: [span('[image that is not in this export]')] },
    ]);
    expect([...unsupported]).toEqual([
      ['image', 2],
      ['file', 2],
    ]);
    // The writers do not count them again.
    expect(blocksToHtml(blocks).unsupported.size).toBe(0);
    expect(blocksToMarkdown(blocks).unsupported.size).toBe(0);
  });

  it('do the same in a table', () => {
    const table = {
      type: 'table',
      content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [image] }] }],
    };
    const { blocks, unsupported } = read(table);
    expect(blocks[0]?.children?.[0]?.cells).toStrictEqual([
      [span('[image that is not in this export: cat.png]')],
    ]);
    expect([...unsupported]).toEqual([['image', 1]]);
  });
});

describe('the blocks with other content than text', () => {
  const blocks = [
    { type: 'tableOfContents' },
    { type: 'breadcrumb' },
    { type: 'equation', attrs: { expression: 'a < b' } },
    { type: 'video', attrs: { src: URL, caption: 'Tour' } },
    { type: 'audio', attrs: { src: 'javascript:alert(1)', caption: 'Song' } },
    { type: 'pdf', attrs: { src: URL, name: null } },
  ];

  it('are written as formulas and links, or named and counted', () => {
    const markdown = blocksToMarkdown(read(...blocks).blocks);
    expect(markdown.markdown).toBe(
      [
        ...['<!-- table_of_contents -->', '<!-- breadcrumb -->', '$$\na < b\n$$'],
        ...[`[Tour](${URL})`, 'Song (javascript:alert(1))', `[https://example.com/a](${URL})\n`],
      ].join('\n\n'),
    );
    expect([...markdown.unsupported]).toEqual([
      ['table_of_contents', 1],
      ['breadcrumb', 1],
    ]);
    const html = blocksToHtml(read(...blocks).blocks);
    expect(html.html).toBe(
      [
        '<p>[table_of_contents]</p><p>[breadcrumb]</p><p><code>a &lt; b</code></p>',
        `<p><a href="${URL}">Tour</a></p><p>Song</p><p><a href="${URL}">${URL}</a></p>`,
      ].join(''),
    );
    expect([...html.unsupported]).toEqual([
      ['table_of_contents', 1],
      ['breadcrumb', 1],
      ['audio', 1],
    ]);
  });

  it('leave their text and address in a table, and are counted', () => {
    const cell = { type: 'tableCell', content: blocks };
    const { blocks: read1, unsupported } = read(node('table', node('tableRow', cell)));
    const text = (read1[0]?.children?.[0]?.cells?.[0] ?? []).map((part) => part.text).join('');
    expect(text).toBe(`a < b\nTour\nSong\n${URL}`);
    expect([...unsupported.keys()].sort()).toEqual(blocks.map(({ type }) => type).sort());
  });
});

describe('documentToBlocks', () => {
  it.each(CASES)('reads %s', (_name, input, expected, unsupported = []) => {
    const result = read(input);
    expect(result.blocks).toStrictEqual(expected);
    expect([...result.unsupported]).toEqual(unsupported);
  });

  it('reads an empty document', () => {
    expect(documentToBlocks({ type: 'doc' })).toEqual({ blocks: [], unsupported: new Map() });
    expect(read()).toEqual({ blocks: [], unsupported: new Map() });
  });

  it('does not change its input', () => {
    const input = deepFreeze({ type: 'doc', content: CASES.map(([, value]) => value) });
    const before = structuredClone(input);
    expect(documentToBlocks(input)).toEqual(documentToBlocks(before));
    expect(input).toEqual(before);
  });

  describe('lists', () => {
    it('keeps three levels of mixed lists in order', () => {
      const task = withAttrs(node('taskItem', p('three')), { checked: true });
      const result = read(
        node(
          'orderedList',
          item(
            p('one'),
            node(
              'bulletList',
              item(p('two'), node('taskList', task), p('after three')),
              item(p('next')),
            ),
            p('after two'),
          ),
          item(p('last')),
        ),
      );
      expect(result.blocks).toStrictEqual([
        parent(
          'numbered_list_item',
          'one',
          parent(
            'bulleted_list_item',
            'two',
            { type: 'task', checked: true, text: [span('three')], children: [] },
            paragraph('after three'),
          ),
          parent('bulleted_list_item', 'next'),
          paragraph('after two'),
        ),
        parent('numbered_list_item', 'last'),
      ]);
      expect(result.unsupported.size).toBe(0);
    });

    it('keeps all children of an item or quote that does not start with a paragraph', () => {
      const code = node('codeBlock', text('a'));
      const children: readonly MarkdownBlock[] = [
        { type: 'code', text: [span('a')] },
        paragraph('b'),
      ];
      expect(
        read(
          node('bulletList', item(code, p('b')), item()),
          node('taskList', node('taskItem', code, p('b'))),
          node('blockquote', code, p('b')),
        ).blocks,
      ).toStrictEqual([
        parent('bulleted_list_item', '', ...children),
        parent('bulleted_list_item', ''),
        { type: 'task', checked: false, text: [], children },
        parent('quote', '', ...children),
      ]);
    });

    it('keeps the numbers of items inside an unknown node', () => {
      const result = read(node('orderedList', node('group', item(p('a')))));
      expect(result.blocks).toStrictEqual([parent('numbered_list_item', 'a')]);
      expect([...result.unsupported]).toEqual([['group', 1]]);
    });
  });

  describe('text', () => {
    it('joins neighboring text with equal marks and links', () => {
      const result = read(
        node(
          'paragraph',
          text('a', mark('bold'), mark('italic')),
          text('b', mark('italic'), mark('bold')),
          text('c', mark('bold')),
          text('d', link(URL)),
          text('e', link(URL)),
          text('f', link(`${URL}/b`)),
          text('g'),
          hardBreak,
          text('h'),
        ),
      );
      expect(result.blocks).toStrictEqual([
        {
          type: 'paragraph',
          text: [
            span('ab', { bold: true, italic: true }),
            span('c', { bold: true }),
            span('de', {}, URL),
            span('f', {}, `${URL}/b`),
            span('g\nh'),
          ],
        },
      ]);
    });

    it('uses the marks of a line break', () => {
      const bold = mark('bold');
      const lineBreak = { type: 'hardBreak', marks: [bold] };
      expect(
        read(node('paragraph', text('a', bold), lineBreak, text('b', bold))).blocks,
      ).toStrictEqual([{ type: 'paragraph', text: [span('a\nb', { bold: true })] }]);
    });

    it.each(['javascript:alert(1)', 'java\nscript:alert(1)', 'data:text/html,a', '', null, 1])(
      'keeps only the text of a link to %j',
      (href) => {
        const result = read(node('paragraph', text('a', link(href)), text('b')));
        expect(result.blocks).toStrictEqual([paragraph('ab')]);
        expect([...result.unsupported]).toEqual([['link', 1]]);
      },
    );

    it.each([URL, 'mailto:a@example.com', '/page', '#part'])('keeps a link to %j', (href) => {
      const result = read(node('paragraph', text('a', link(href))));
      expect(result.blocks).toStrictEqual([{ type: 'paragraph', text: [span('a', {}, href)] }]);
      expect(result.unsupported.size).toBe(0);
    });
  });

  describe('unknown nodes', () => {
    it('keeps inline nodes in the text around them', () => {
      const mention = { type: 'mention', text: '@b', marks: [mark('bold')] };
      const wrapper = node('comment', text('c'), node('mention', text('d')));
      const expected = [
        { type: 'paragraph', text: [span('a'), span('@b', { bold: true }), span('cde')] },
      ];
      const counts = [
        ['mention', 2],
        ['comment', 1],
      ];
      const inParagraph = read(node('paragraph', text('a'), mention, wrapper, text('e')));
      expect(inParagraph.blocks).toStrictEqual(expected);
      expect([...inParagraph.unsupported]).toEqual(counts);

      const inUnknown = read(node('widget', text('a'), mention, wrapper, text('e')));
      expect(inUnknown.blocks).toStrictEqual(expected);
      expect([...inUnknown.unsupported]).toEqual([['widget', 1], ...counts]);
    });

    it('puts blocks and text of nested nodes in their place', () => {
      const result = read(
        p('a'),
        node(
          'details',
          node('summary', text('b')),
          node('detailsContent', p('c'), node('details', text('d'), p('e'), text('f'))),
        ),
        p('g'),
      );
      expect(result.blocks).toStrictEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(paragraph));
      expect([...result.unsupported]).toEqual([
        ['details', 2],
        ['summary', 1],
        ['detailsContent', 1],
      ]);
    });

    it('keeps text where the editor does not allow it', () => {
      const result = read(
        text('a'),
        node('bulletList', p('b'), item(text('c'))),
        node('horizontalRule', text('d')),
        node('paragraph', text('e'), p('f'), text('g')),
        node('table', p('h'), node('tableRow', p('i'))),
        node('tableCell', p('j')),
      );
      expect(result.blocks).toStrictEqual([
        paragraph('a'),
        paragraph('b'),
        parent('bulleted_list_item', '', paragraph('c')),
        { type: 'divider' },
        paragraph('d'),
        paragraph('e\nf\ng'),
        { type: 'table', children: [paragraph('h'), row([span('i')])] },
        paragraph('j'),
      ]);
      expect([...result.unsupported]).toEqual([['tableCell', 1]]);
    });
  });

  it('keeps the text of every block in a table cell and counts what is not a paragraph', () => {
    const cell = node(
      'tableCell',
      p('a'),
      node('bulletList', item(p('b')), item(p('c'))),
      node('widget', text('d'), node('mention', text('e'))),
      node('codeBlock', text('f')),
      { type: 'horizontalRule' },
      p('g'),
    );
    const result = read(node('table', node('tableRow', cell)));
    expect(result.blocks).toStrictEqual([
      { type: 'table', children: [row([span('a\nb\nc\nde\nf\ng')])] },
    ]);
    expect([...result.unsupported]).toEqual([
      ['bulletList', 1],
      ['listItem', 2],
      ['widget', 1],
      ['mention', 1],
      ['codeBlock', 1],
      ['horizontalRule', 1],
    ]);
  });

  it('keeps the label and the address of blocks without text in a table cell', () => {
    const cell = node(
      'tableCell',
      p('a'),
      { type: 'image', attrs: { src: URL, alt: 'cat' } },
      { type: 'bookmark', attrs: { url: 'javascript:alert(1)', title: '' } },
      p('b'),
    );
    const result = read(node('table', node('tableRow', cell)));
    expect(result.blocks).toStrictEqual([
      {
        type: 'table',
        children: [row([span('a\n'), span('cat', {}, URL), span('\njavascript:alert(1)\nb')])],
      },
    ]);
    expect([...result.unsupported]).toEqual([
      ['image', 1],
      ['bookmark', 1],
    ]);
  });

  it('writes the new blocks as Markdown and HTML', () => {
    const { blocks } = read(
      node('toggle', p('More'), p('body')),
      withAttrs(node('callout', p('note')), { icon: '💡' }),
      { type: 'image', attrs: { src: URL, alt: 'cat' } },
      node('paragraph', text('red', color('red'))),
    );
    expect(blocksToMarkdown(blocks).markdown).toBe(
      ['- More', '', '  body', '', '> 💡 note', '', `![cat](${URL})`, '', 'red', ''].join('\n'),
    );
    expect(blocksToHtml(blocks).html).toBe(
      [
        '<details><summary>More</summary><p>body</p></details>',
        '<blockquote><p>💡 note</p></blockquote>',
        `<p><img src="${URL}" alt="cat"></p>`,
        '<p><span data-color="red">red</span></p>',
      ].join(''),
    );
  });

  describe('errors', () => {
    const inDocument = (value: unknown): unknown => ({ type: 'doc', content: [value] });
    const inCell = (value: unknown): unknown =>
      inDocument(node('table', node('tableRow', node('tableCell', value))));

    it.each([
      ['undefined', undefined],
      ['null', null],
      ['a string', 'doc'],
      ['a list', [{ type: 'doc' }]],
      ['no type', { content: [] }],
      ['another type', { type: 'paragraph' }],
      ['content that is not a list', { type: 'doc', content: {} }],
      ['content that is null', { type: 'doc', content: null }],
      ['a node that is null', inDocument(null)],
      ['a node without a type', inDocument({ content: [] })],
      ['a node with a type that is not a string', inDocument({ type: 1 })],
      ['a node with content that is a string', inDocument({ type: 'paragraph', content: 'a' })],
      ['inline content without a type', inDocument(node('paragraph', { text: 'a' }))],
      ['a list item without a type', inDocument(node('bulletList', {}))],
      ['the first node of an item without a type', inDocument(node('bulletList', item({})))],
      ['a table cell without a type', inDocument(node('table', node('tableRow', {})))],
      ['a node in a table cell without a type', inCell({})],
      ['a node in an unknown node without a type', inDocument(node('widget', {}))],
      ['a text node without text', inDocument(node('paragraph', { type: 'text' }))],
      ['marks that are not a list', inDocument({ type: 'paragraph', marks: 'bold' })],
      ['a mark without a type', inDocument(node('paragraph', text('a', {})))],
    ])('rejects %s', (_name, value) => {
      let error: unknown;
      try {
        documentToBlocks(value);
      } catch (thrown) {
        error = thrown;
      }
      expect(error).toBeInstanceOf(NotNoteError);
      expect(error).toHaveProperty('code', 'invalid_document');
    });
  });

  it('writes a whole document as Markdown', () => {
    const result = read(
      withAttrs(node('heading', text('Plan')), { level: 1 }),
      node(
        'paragraph',
        text('Read '),
        text('this', mark('bold')),
        text(' and '),
        text('that', link(URL)),
        hardBreak,
        text('or '),
        text('nothing', link('javascript:alert(1)')),
      ),
      node(
        'orderedList',
        item(p('one'), node('bulletList', item(p('two'), p('more')))),
        item(p('three')),
      ),
      node('taskList', withAttrs(node('taskItem', p('done')), { checked: true })),
      node('blockquote', p('quote'), p('second')),
      withAttrs(node('codeBlock', text('let a;\nlet b;')), { language: 'ts' }),
      { type: 'horizontalRule' },
      node(
        'table',
        node('tableRow', node('tableHeader', p('A')), node('tableHeader', p('B'))),
        node('tableRow', node('tableCell', p('1'), p('2')), node('tableCell', p('3'))),
      ),
      node('widget', text('note')),
      withAttrs(node('heading', text('End', mark('italic'))), { level: 6 }),
    );
    expect([...result.unsupported]).toEqual([
      ['link', 1],
      ['widget', 1],
    ]);
    const { markdown, unsupported } = blocksToMarkdown(result.blocks);
    expect(unsupported.size).toBe(0);
    expect(markdown).toBe(
      [
        '# Plan',
        '',
        `Read **this** and [that](${URL})\\`,
        'or nothing',
        '',
        '1. one',
        '   - two',
        '',
        '     more',
        '2. three',
        '',
        '- [x] done',
        '',
        '> quote',
        '>',
        '> second',
        '',
        '```ts',
        'let a;',
        'let b;',
        '```',
        '',
        '---',
        '',
        '| A | B |',
        '| --- | --- |',
        '| 1&#10;2 | 3 |',
        '',
        'note',
        '',
        '#### *End*',
        '',
      ].join('\n'),
    );
  });

  describe('large input', () => {
    it('reads 100,000 paragraphs within the scaling budget', () => {
      const measure = (size: number): number => {
        const content = Array.from({ length: size }, (_, index) => p(`a ${index}`));
        return cpuMsOf({ type: 'doc', content }, ({ blocks }) => {
          expect(blocks).toHaveLength(size);
          expect(blocks.at(-1)).toEqual(paragraph(`a ${size - 1}`));
        });
      };
      const small = measure(10_000);
      const large = measure(100_000);
      expect(large).toBeLessThan(MAX_LARGE_CPU_MS);
      expect(large / small).toBeLessThan(MAX_SCALING_RATIO);
    }, 60_000);

    it('reads 100,000 text nodes and unknown nodes in one paragraph', () => {
      const content = Array.from({ length: 50_000 }, () => [text('a'), node('mention', text('b'))]);
      const cpuMs = cpuMsOf(
        { type: 'doc', content: [node('paragraph', ...content.flat())] },
        ({ blocks, unsupported }) => {
          expect(blocks[0]?.text).toHaveLength(1);
          expect(blocks[0]?.text?.[0]?.text).toHaveLength(100_000);
          expect(unsupported.get('mention')).toBe(50_000);
        },
      );
      expect(cpuMs).toBeLessThan(MAX_LARGE_CPU_MS);
    }, 60_000);

    const nest = (wrap: (inner: JsonNode) => JsonNode): JsonNode => {
      let nested = p('end');
      for (let depth = 0; depth < 5_000; depth += 1) nested = wrap(nested);
      return nested;
    };

    it.each([
      ['lists', nest((inner) => node('bulletList', item(p('a'), inner))), 5_000],
      ['quotes', nest((inner) => node('blockquote', p('a'), inner)), 5_000],
      ['unknown nodes', nest((inner) => node('widget', inner)), 0],
      ['unknown nodes with text', nest((inner) => node('widget', text('a'), inner)), 0],
    ])(
      'reads 5,000 nested %s',
      (_name, nested, expectedDepth) => {
        const cpuMs = cpuMsOf({ type: 'doc', content: [nested] }, ({ blocks }) => {
          let depth = 0;
          let last = blocks.at(-1);
          for (let next = last?.children; next !== undefined; next = last?.children) {
            last = next.at(-1);
            depth += 1;
          }
          expect(depth).toBe(expectedDepth);
          expect(last?.text?.at(-1)?.text.endsWith('end')).toBe(true);
        });
        expect(cpuMs).toBeLessThan(MAX_LARGE_CPU_MS);
      },
      60_000,
    );

    it('reads 5,000 nested lists in a table cell', () => {
      const lists = nest((inner) => node('bulletList', item(p('a'), inner)));
      const document = {
        type: 'doc',
        content: [node('table', node('tableRow', node('tableCell', lists)))],
      };
      const cpuMs = cpuMsOf(document, ({ blocks }) => {
        const cell = blocks[0]?.children?.[0]?.cells?.[0];
        expect(cell).toEqual([span(`${'a\n'.repeat(5_000)}end`)]);
      });
      expect(cpuMs).toBeLessThan(MAX_LARGE_CPU_MS);
    }, 60_000);
  });
});
