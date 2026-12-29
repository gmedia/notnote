import { describe, expect, it } from 'vitest';
import {
  NOTION_BLOCK_MAP,
  NOTION_BLOCK_TYPES,
  buildFidelityReport,
  fetchBlockTree,
  isNativeMapping,
  mapNotionBlocks,
} from '../src/index.js';
import type {
  BlockLoss,
  BlockMapping,
  BlockTreeNode,
  NotionBlock,
  NotionBlockType,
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
const EXPIRY = '2026-12-29T12:00:00.000Z';

function rich(text: string, href: string | null = null, type = 'text') {
  return { type, plain_text: text, href, annotations: PLAIN };
}

function span(text: string, link: string | null = null) {
  return { text, annotations: PLAIN, link };
}

function node(type: string, content: unknown, id = 'b1'): BlockTreeNode {
  const block: NotionBlock = { object: 'block', id, type, has_children: false, [type]: content };
  return { id, parentId: null, position: 0, depth: 1, block };
}

function mapOne(type: string, content: unknown): BlockMapping {
  return mapNotionBlocks({ nodes: [node(type, content)] });
}

function expectPlaceholder(result: BlockMapping, type: string, reason: string): void {
  expect(result).toEqual({
    blocks: [{ id: 'b1', parentId: null, position: 0, type: 'unsupported', text: [], props: {} }],
    placeholders: [{ id: 'b1', type, reason: expect.stringContaining(reason) }],
    lossy: [],
    links: { linksTotal: 0, linksResolved: 0 },
    files: [],
  });
}

function deepFreeze(value: unknown): void {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
}

const TEXT = { rich_text: [rich('Hi')], color: 'default' };
const EXTERNAL = { type: 'external', external: { url: URL }, caption: [rich('Cap')] };
const MEDIA = { props: { url: URL, caption: [span('Cap')] } };
const HI = { text: [span('Hi')] };

interface Expected {
  readonly text?: unknown;
  readonly props?: unknown;
}

/** One normal block for every Notion type that has a native form. */
const CASES: Record<Exclude<NotionBlockType, 'unsupported'>, readonly [unknown, Expected]> = {
  paragraph: [{ ...TEXT, icon: null }, HI],
  heading_1: [
    { ...TEXT, is_toggleable: true },
    { ...HI, props: { isToggleable: true } },
  ],
  heading_2: [
    { ...TEXT, is_toggleable: true },
    { ...HI, props: { isToggleable: true } },
  ],
  heading_3: [{ ...TEXT, is_toggleable: false }, HI],
  heading_4: [TEXT, HI],
  bulleted_list_item: [TEXT, HI],
  numbered_list_item: [{ ...TEXT, list_start_index: 1, list_format: 'numbers' }, HI],
  to_do: [
    { ...TEXT, checked: true },
    { ...HI, props: { checked: true } },
  ],
  toggle: [TEXT, HI],
  quote: [TEXT, HI],
  callout: [
    { ...TEXT, icon: { type: 'emoji', emoji: '💡' } },
    { ...HI, props: { icon: '💡' } },
  ],
  code: [
    { rich_text: [rich('Hi')], language: 'c++', caption: [] },
    { ...HI, props: { language: 'c++' } },
  ],
  equation: [{ expression: 'e=mc^2' }, { props: { expression: 'e=mc^2' } }],
  divider: [{}, {}],
  image: [EXTERNAL, MEDIA],
  video: [EXTERNAL, MEDIA],
  audio: [EXTERNAL, MEDIA],
  file: [EXTERNAL, MEDIA],
  pdf: [EXTERNAL, MEDIA],
  bookmark: [{ url: URL, caption: [rich('Cap')] }, MEDIA],
  embed: [{ url: URL, caption: [rich('Cap')] }, MEDIA],
  link_preview: [{ url: URL }, { props: { url: URL, caption: [] } }],
  table: [
    { table_width: 2, has_column_header: true, has_row_header: false, merged_cells: [] },
    { props: { hasColumnHeader: true, hasRowHeader: false } },
  ],
  table_row: [
    { cells: [[rich('a'), rich('b')], []] },
    { props: { cells: [[span('a'), span('b')], []] } },
  ],
  column_list: [{}, {}],
  column: [{}, {}],
  child_page: [{ title: 'Sub' }, { props: { targetId: 'b1', title: 'Sub' } }],
  child_database: [{ title: '' }, { props: { targetId: 'b1', title: '' } }],
  synced_block: [
    { synced_from: { type: 'block_id', block_id: 'original' } },
    { props: { targetId: 'original' } },
  ],
  template: [{ rich_text: [rich('Hi')] }, HI],
  table_of_contents: [{ color: 'default' }, {}],
  breadcrumb: [{}, {}],
  tab: [{}, {}],
  link_to_page: [{ type: 'page_id', page_id: 'p2' }, { props: { targetId: 'p2' } }],
  meeting_notes: [{ title: [rich('Hi')], is_full_page: false }, HI],
  transcription: [{}, {}],
};
const NATIVE_TYPES = NOTION_BLOCK_TYPES.filter((type) => type !== 'unsupported');

describe('mapNotionBlocks content', () => {
  it.each(NATIVE_TYPES)('maps a normal %s without a loss', (type) => {
    const [content, { text = [], props = {} }] = CASES[type];
    expect(mapOne(type, content)).toEqual({
      blocks: [
        { id: 'b1', parentId: null, position: 0, type: NOTION_BLOCK_MAP[type], text, props },
      ],
      placeholders: [],
      lossy: [],
      links: { linksTotal: 0, linksResolved: 0 },
      files: [],
    });
  });

  it.each<[string, string, unknown, unknown]>([
    ['an unchecked task', 'to_do', { ...TEXT, checked: false }, { checked: false }],
    ['a task without the optional flag', 'to_do', TEXT, { checked: false }],
    ['a callout without an icon', 'callout', { ...TEXT, icon: null }, {}],
    ['an original synced block', 'synced_block', { synced_from: null }, {}],
    [
      'a link to a database',
      'link_to_page',
      { type: 'database_id', database_id: 'd1' },
      { targetId: 'd1' },
    ],
  ])('maps %s', (_label, type, content, props) => {
    const result = mapOne(type, content);
    expect(result.blocks[0]?.props).toEqual(props);
    expect(result.placeholders).toEqual([]);
    expect(result.lossy).toEqual([]);
  });

  it('keeps every annotation of a span', () => {
    const annotations = {
      bold: true,
      italic: true,
      strikethrough: true,
      underline: true,
      code: true,
      color: 'red',
    };
    const result = mapOne('quote', { rich_text: [{ ...rich('x'), annotations }] });
    expect(result.blocks[0]?.text).toEqual([{ text: 'x', annotations, link: null }]);
  });
});

describe('mapNotionBlocks placeholders', () => {
  it.each(['ai_block', 'custom_block', 'toString', ''])('reports the unknown type "%s"', (type) => {
    expectPlaceholder(mapOne(type, TEXT), type, 'unknown');
  });

  it('reports the type that the Notion API does not support', () => {
    expectPlaceholder(mapOne('unsupported', { block_type: 'form' }), 'unsupported', ': form');
    expectPlaceholder(mapOne('unsupported', undefined), 'unsupported', 'does not support');
  });

  it('reports a block without a type', () => {
    const block: NotionBlock = { id: 'b1' };
    const result = mapNotionBlocks({ nodes: [{ ...node('x', {}), block }] });
    expectPlaceholder(result, 'unknown', 'unknown');
  });

  it.each(
    NATIVE_TYPES.flatMap((type) => [undefined, null, 'x', []].map((c) => [type, c] as const)),
  )('reports a %s with the content %j', (type, content) => {
    expectPlaceholder(mapOne(type, content), type, `${type} must be an object`);
  });

  it.each<[string, unknown]>([
    ['must be an array', undefined],
    ['must be an array', 'text'],
    ['must contain only rich text objects', [null]],
    ['plain_text must be a string', [{ ...rich('a'), plain_text: 1 }]],
    ['string or null href', [{ ...rich('a'), href: 1 }]],
    ['must have annotations', [{ ...rich('a'), annotations: null }]],
    ['annotation bold must be a boolean', [{ ...rich('a'), annotations: { color: 'red' } }]],
    ['annotation color must be a string', [{ ...rich('a'), annotations: { ...PLAIN, color: 1 } }]],
  ])('reports rich text that %s: %j', (reason, value) => {
    expectPlaceholder(mapOne('paragraph', { rich_text: value }), 'paragraph', reason);
    if (value !== undefined) {
      const bookmark = mapOne('bookmark', { url: URL, caption: value });
      expectPlaceholder(bookmark, 'bookmark', reason);
    }
    expectPlaceholder(mapOne('table_row', { cells: [[], value] }), 'table_row', reason);
  });

  it.each<[string, string, unknown]>([
    ['quote', 'color', { ...TEXT, color: 1 }],
    ['heading_1', 'is_toggleable', { ...TEXT, is_toggleable: 'yes' }],
    ['to_do', 'checked', { ...TEXT, checked: 'yes' }],
    ['code', 'language', { rich_text: [] }],
    ['code', 'caption', { rich_text: [], language: 'c', caption: 'x' }],
    ['equation', 'expression', {}],
    ['callout', 'icon', { ...TEXT, icon: '💡' }],
    ['callout', 'icon.emoji', { ...TEXT, icon: { type: 'emoji' } }],
    ['bookmark', 'url', { caption: [] }],
    ['image', 'type', { type: 'file_upload', file_upload: { id: 'f' } }],
    ['image', 'external', { type: 'external' }],
    ['pdf', 'external.url', { type: 'external', external: {} }],
    ['video', 'file.url', { type: 'file', file: { expiry_time: EXPIRY } }],
    ['audio', 'file.expiry_time', { type: 'file', file: { url: URL } }],
    ['table', 'has_column_header', { has_row_header: true }],
    ['table', 'has_row_header', { has_column_header: true }],
    ['table_row', 'cells', { cells: {} }],
    ['child_page', 'title', {}],
    ['child_database', 'title', { title: [rich('x')] }],
    ['synced_block', 'synced_from', {}],
    ['synced_block', 'synced_from.block_id', { synced_from: { block_id: 1 } }],
    ['link_to_page', 'type', { type: 'comment_id', comment_id: 'c1' }],
    ['link_to_page', 'page_id', { type: 'page_id' }],
    ['meeting_notes', 'title', { title: 'x' }],
  ])('reports a %s with a wrong %s', (type, key, content) => {
    expectPlaceholder(mapOne(type, content), type, `${type}.${key} must`);
  });

  it('keeps nothing of a block that fails after links and losses were read', () => {
    const content = {
      rich_text: [rich('a', URL, 'mention')],
      color: 'red',
      icon: { type: 'emoji', emoji: 1 },
    };
    expectPlaceholder(mapOne('callout', content), 'callout', 'callout.icon.emoji');
  });
});

describe('mapNotionBlocks losses, links and files', () => {
  const uploaded = { type: 'file', file: { url: URL, expiry_time: EXPIRY } };
  it.each<[BlockLoss, string, unknown]>([
    ['block_color', 'paragraph', { ...TEXT, color: 'blue_background' }],
    ['block_color', 'table_of_contents', { color: 'gray' }],
    ['icon', 'callout', { ...TEXT, icon: uploaded }],
    ['icon', 'callout', { ...TEXT, icon: { type: 'external', external: { url: URL } } }],
    ['icon', 'callout', { ...TEXT, icon: { type: 'custom_emoji', custom_emoji: { id: 'e' } } }],
    ['icon', 'paragraph', { ...TEXT, icon: { type: 'emoji', emoji: '📋' } }],
    ['unsafe_url', 'bookmark', { url: 'javascript:alert(1)' }],
    ['unsafe_url', 'image', { type: 'external', external: { url: 'data:image/png,x' } }],
    ['code_caption', 'code', { rich_text: [], language: 'c', caption: [rich('x')] }],
    ['file_name', 'file', { ...EXTERNAL, name: 'doc.txt' }],
    ['list_numbering', 'numbered_list_item', { ...TEXT, list_start_index: 3 }],
    ['list_numbering', 'numbered_list_item', { ...TEXT, list_format: 'roman' }],
    ['column_width', 'column', { width_ratio: 0.25 }],
    [
      'merged_cells',
      'table',
      { has_column_header: false, has_row_header: false, merged_cells: [{ row_index: 0 }] },
    ],
    ['meeting_details', 'transcription', { recording: { start_time: EXPIRY } }],
    [
      'mention',
      'paragraph',
      { rich_text: [rich('a', null, 'mention'), rich('b', null, 'mention')] },
    ],
    ['inline_equation', 'table_row', { cells: [[rich('x^2', null, 'equation')]] }],
  ])('reports %s once for a %s and keeps the block native', (loss, type, content) => {
    const result = mapOne(type, content);
    expect(result.lossy).toEqual([{ id: 'b1', loss }]);
    expect(result.placeholders).toEqual([]);
    expect(result.files).toEqual([]);
    expect(result.blocks[0]?.props).not.toHaveProperty('icon');
    if (loss === 'unsafe_url') {
      expect(result.blocks[0]?.props).toEqual({ caption: [] });
    }
  });

  it('adds up the links of text, captions and cells', () => {
    const bad = 'javascript:alert(1)';
    const result = mapNotionBlocks({
      nodes: [
        node('paragraph', { rich_text: [rich('a', URL), rich('b', bad), rich('c')] }),
        node('image', { ...EXTERNAL, caption: [rich('d', URL)] }),
        node('table_row', { cells: [[rich('e', URL)], [rich('f', bad)]] }),
      ],
    });
    expect(result.links).toEqual({ linksTotal: 5, linksResolved: 3 });
    expect(result.blocks[0]?.text).toEqual([span('a', URL), span('b'), span('c')]);
  });

  it('does not count a link in a lost code caption as resolved', () => {
    const content = { rich_text: [rich('a', URL)], language: 'c', caption: [rich('b', URL)] };
    expect(mapOne('code', content).links).toEqual({ linksTotal: 2, linksResolved: 1 });
  });

  it('lists only the files that Notion hosts, also when the URL is too long for props', () => {
    const longUrl = `${URL}?signature=${'x'.repeat(3000)}`;
    const hosted = (url: string) => ({ type: 'file', file: { url, expiry_time: EXPIRY } });
    const result = mapNotionBlocks({
      nodes: [
        node('image', hosted(URL), 'i1'),
        node('pdf', EXTERNAL, 'p1'),
        node('video', hosted(longUrl), 'v1'),
      ],
    });
    expect(result.files).toEqual([
      { blockId: 'i1', url: URL, expiresAt: EXPIRY },
      { blockId: 'v1', url: longUrl, expiresAt: EXPIRY },
    ]);
    expect(result.blocks[0]?.props.url).toBe(URL);
    expect(result.lossy).toEqual([{ id: 'v1', loss: 'unsafe_url' }]);
  });
});

describe('mapNotionBlocks tree', () => {
  it('returns empty lists for an empty tree', () => {
    expect(mapNotionBlocks({ nodes: [] })).toEqual({
      blocks: [],
      placeholders: [],
      lossy: [],
      links: { linksTotal: 0, linksResolved: 0 },
      files: [],
    });
  });

  it('keeps the places of a fetched tree, does not change it, and adds up for the report', async () => {
    const child = (id: string, type: string, content: unknown, hasChildren = false) => ({
      ...node(type, content, id).block,
      has_children: hasChildren,
    });
    const children = new Map<string, NotionBlock[]>([
      ['page', [child('a', 'toggle', TEXT, true), child('b', 'ai_block', {}, true)]],
      ['a', [child('a1', 'to_do', { ...TEXT, checked: 1 }), child('a2', 'divider', {})]],
      ['b', [child('a2', 'divider', {})]],
    ]);
    const tree = await fetchBlockTree(
      { listBlockChildren: async (id) => children.get(id) ?? [] },
      'page',
    );
    const before = structuredClone(tree);
    deepFreeze(tree);

    const result = mapNotionBlocks(tree);

    const places = result.blocks.map(({ id, parentId, position }) => ({ id, parentId, position }));
    expect(places).toEqual(
      tree.nodes.map(({ id, parentId, position }) => ({ id, parentId, position })),
    );
    expect(places.map(({ id }) => id)).toEqual(['a', 'a1', 'a2', 'b', 'a2']);
    expect(tree).toEqual(before);
    expect(mapNotionBlocks(tree)).toEqual(result);

    expect(result.placeholders.map(({ id, type }) => [id, type])).toEqual([
      ['a1', 'to_do'],
      ['b', 'ai_block'],
    ]);
    const blocksNative = result.blocks.filter(({ type }) => type !== 'unsupported').length;
    const report = buildFidelityReport({
      pagesTotal: 1,
      pagesImported: 1,
      blocksTotal: result.blocks.length,
      blocksNative,
      ...result.links,
      relationsTotal: 0,
      relationsValid: 0,
      unsupported: result.placeholders.map(({ type }) => type),
      generatedAt: EXPIRY,
    });
    expect(blocksNative).toBe(3);
    expect(report.blocksPlaceholder).toBe(result.placeholders.length);
  });

  it('counts one placeholder for every type without a native form', () => {
    const nodes = NOTION_BLOCK_TYPES.map((type) =>
      node(type, type === 'unsupported' ? {} : CASES[type][0], type),
    );
    const { blocks, placeholders } = mapNotionBlocks({ nodes });
    const native = blocks.filter(({ type }) => type !== 'unsupported').length;
    expect(native).toBe(NOTION_BLOCK_TYPES.filter(isNativeMapping).length);
    expect(native + placeholders.length).toBe(NOTION_BLOCK_TYPES.length);
  });

  it('maps 100,000 blocks with a nesting of 5,000', () => {
    const nodes = Array.from({ length: 100_000 }, (_, index): BlockTreeNode => {
      const isNested = index > 0 && index < 5000;
      return {
        ...node(index % 2 === 0 ? 'paragraph' : 'ai_block', TEXT, `n${index}`),
        parentId: isNested ? `n${index - 1}` : null,
        position: isNested ? 0 : index,
        depth: isNested ? index + 1 : 1,
      };
    });
    const { blocks, placeholders } = mapNotionBlocks({ nodes });
    expect(blocks).toHaveLength(100_000);
    expect(placeholders).toHaveLength(50_000);
    expect(blocks[4999]?.parentId).toBe('n4998');
  }, 30_000);
});
