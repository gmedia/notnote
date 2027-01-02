import type { BlockType, RichTextSpan } from '@notnote/shared';
import type { MappedBlock } from './block-mapping.js';
import { isSafeRichTextHref } from './rich-text.js';

export type EditorMark =
  | { readonly type: 'bold' | 'italic' | 'strike' | 'underline' | 'code' }
  | { readonly type: 'link'; readonly attrs: { readonly href: string } }
  /** The name of a color of Notion, for the text or with `_background` for what is behind it. */
  | { readonly type: 'color'; readonly attrs: { readonly color: string } };

export interface EditorText {
  readonly type: 'text';
  readonly text: string;
  readonly marks?: readonly EditorMark[];
}

export interface EditorMention {
  readonly type: 'mention';
  readonly attrs: {
    readonly id: string | null;
    readonly kind: string | null;
    readonly label: string | null;
  };
}

export type EditorInline = EditorText | EditorMention | { readonly type: 'hardBreak' };

export interface EditorParagraph {
  readonly type: 'paragraph';
  readonly content?: readonly EditorInline[];
}

export interface EditorHeading {
  readonly type: 'heading';
  readonly attrs: { readonly level: 1 | 2 | 3 | 4 };
  readonly content?: readonly EditorInline[];
}

export interface EditorCodeBlock {
  readonly type: 'codeBlock';
  readonly attrs: { readonly language: string | null };
  readonly content?: readonly EditorText[];
}

export interface EditorBlockquote {
  readonly type: 'blockquote';
  readonly content: readonly EditorNode[];
}

export interface EditorListItem {
  readonly type: 'listItem';
  /** Starts with a paragraph. */
  readonly content: readonly EditorNode[];
}

export interface EditorList {
  readonly type: 'bulletList' | 'orderedList';
  readonly content: readonly EditorListItem[];
}

export interface EditorTaskItem {
  readonly type: 'taskItem';
  readonly attrs: { readonly checked: boolean };
  /** Starts with a paragraph. */
  readonly content: readonly EditorNode[];
}

export interface EditorTaskList {
  readonly type: 'taskList';
  readonly content: readonly EditorTaskItem[];
}

export interface EditorToggle {
  readonly type: 'toggle';
  /** The first node is the title: a paragraph or a heading. */
  readonly content: readonly EditorNode[];
}

export interface EditorCallout {
  readonly type: 'callout';
  /** Empty if there is none. Without the attribute, the editor would store its own icon. */
  readonly attrs: { readonly icon: string };
  readonly content: readonly EditorNode[];
}

/** The sizes of a cell are left out, because all cells have the default. */
export interface EditorTableCell {
  readonly type: 'tableCell' | 'tableHeader';
  readonly content: readonly EditorNode[];
}

export interface EditorTableRow {
  readonly type: 'tableRow';
  readonly content: readonly EditorTableCell[];
}

export interface EditorTable {
  readonly type: 'table';
  /** All rows have the same number of cells. */
  readonly content: readonly EditorTableRow[];
}

export interface EditorColumn {
  readonly type: 'column';
  readonly content: readonly EditorNode[];
}

export interface EditorColumns {
  readonly type: 'columns';
  readonly content: readonly EditorColumn[];
}

export interface EditorImage {
  readonly type: 'image';
  readonly attrs: { readonly src: string; readonly alt: string | null };
}

export interface EditorFile {
  readonly type: 'file';
  readonly attrs: { readonly url: string; readonly name: string | null };
}

export interface EditorBookmark {
  readonly type: 'bookmark';
  readonly attrs: {
    readonly url: string;
    readonly title: string | null;
    readonly description: string | null;
  };
}

export interface EditorChildPage {
  readonly type: 'childPage';
  /** `pageId` is an ID of NotNote, never one of Notion, and `null` until the page is known. */
  readonly attrs: { readonly pageId: string | null; readonly title: string | null };
}

export interface EditorEquation {
  readonly type: 'equation';
  readonly attrs: { readonly expression: string | null };
}

export interface EditorSyncedBlock {
  readonly type: 'syncedBlock';
  readonly attrs: { readonly sourceId: string | null };
  readonly content: readonly EditorNode[];
}

/** A node that can stand at the top level and in every node that contains blocks. */
export type EditorNode =
  | EditorParagraph
  | EditorHeading
  | EditorCodeBlock
  | EditorBlockquote
  | EditorList
  | EditorTaskList
  | EditorToggle
  | EditorCallout
  | EditorTable
  | EditorColumns
  | EditorImage
  | EditorFile
  | EditorBookmark
  | EditorChildPage
  | EditorEquation
  | EditorSyncedBlock
  | { readonly type: 'horizontalRule' };

/** The JSON of a TipTap document that uses only nodes and marks of the schema of the web app. */
export interface EditorDocument {
  readonly type: 'doc';
  readonly content: readonly EditorNode[];
}

export type SimplifiedReason =
  /**
   * The editor has no node for this type, or not at this place or without an address, so another
   * node shows the content.
   */
  | 'no_editor_node'
  /** Not in use any more: a heading that can be folded is the title of a toggle. */
  | 'toggle_heading'
  /** Children that cannot be inside the block follow it. After a row, they follow the table. */
  | 'nesting'
  /**
   * An unknown color, a format next to `code`, or any format or link in a code block or in the
   * caption of an image, a file or a bookmark is lost.
   */
  | 'formatting'
  /** The text is there, but not as a link. */
  | 'unsafe_url'
  /** The parent is not in the list, so the block is at the top level. */
  | 'missing_parent'
  /** The block is its own ancestor, so it is at the top level. */
  | 'parent_cycle';

export interface SimplifiedBlock {
  readonly id: string;
  readonly type: BlockType;
  readonly reason: SimplifiedReason;
}

export interface EditorDocumentResult {
  readonly document: EditorDocument;
  /** In document order. A block has one entry for each reason. */
  readonly simplified: readonly SimplifiedBlock[];
}

interface PlacedBlock {
  readonly block: MappedBlock;
  /** `null` at the top level. */
  parent: PlacedBlock | null;
  /** Also has blocks that left because of a cycle. Their `parent` is a different one. */
  readonly children: PlacedBlock[];
  problem: 'missing_parent' | 'parent_cycle' | null;
}

type AnyListItem = EditorListItem | EditorTaskItem;

/** The content of the document or of a node with blocks while it is being filled. */
interface Level {
  readonly content: EditorNode[];
  /** The list at the end of `content`, with its last block. */
  list: { readonly items: AnyListItem[]; readonly last: PlacedBlock } | null;
}

interface OpenTable {
  readonly type: 'table';
  readonly rows: EditorTableRow[];
  readonly width: number;
  readonly hasColumnHeader: boolean;
  readonly hasRowHeader: boolean;
}

interface OpenColumns {
  readonly type: 'columns';
  readonly columns: EditorColumn[];
}

/** Where the children of a block go. */
interface Place {
  readonly level: Level;
  /** Takes only its own kind of children. All others go to `level`, which is after it. */
  readonly container: OpenTable | OpenColumns | null;
}

type InlinePart = string | RichTextSpan;
type Losses = Set<SimplifiedReason>;

const HEADING_LEVELS = { heading1: 1, heading2: 2, heading3: 3, heading4: 4 } as const;

const COLOR_NAMES = 'gray brown orange yellow green blue purple pink red'.split(' ');
const COLORS: ReadonlySet<string> = new Set(
  COLOR_NAMES.flatMap((name) => [name, `${name}_background`]),
);

const NO_ANNOTATIONS = {
  bold: false,
  italic: false,
  strikethrough: false,
  underline: false,
  code: false,
  color: 'default',
} as const;

/**
 * Builds the content that the editor opens from the blocks of `mapNotionBlocks`.
 *
 * Every block is in the document, and `simplified` has every block that lost something on the way.
 * The losses that `mapNotionBlocks` reports itself are not repeated.
 *
 * `code` excludes all other marks. A span with `code` and a link keeps the link, because its target
 * is not in the text. Any other span with `code` keeps only `code`.
 *
 * `documentToBlocks` of `@notnote/editor` reads the same blocks from the document, except that:
 * - a heading that is a toggle is the first child of a `toggle` without text,
 * - `embed` and `link_preview` are a `bookmark`, and `video`, `audio` and `pdf` are a `file`,
 * - a caption is plain text, and formats that `simplified` reports as lost are not there,
 * - rows are as long as the longest one, and an empty table, column or list of columns is filled,
 * - neighboring spans with one format are one span, and every line break is `\n` without a format,
 * - blocks that cannot be at their place or have no address, and the types without a node, are
 *   text: `equation`, `table_of_contents`, `breadcrumb`, `child_database`, `link_to_page`,
 *   `template`, `tabs`, `tab`, `meeting_notes`, `unsupported`, and also `synced_block`, because the
 *   ID of its source in Notion means nothing in the editor.
 */
export function blocksToEditorDocument(blocks: readonly MappedBlock[]): EditorDocumentResult {
  const simplified: SimplifiedBlock[] = [];
  const top = inside([]);

  // An own stack, because deeply nested blocks would overflow the call stack.
  const stack = placeBlocks(blocks)
    .filter((placed) => placed.parent === null)
    .toReversed()
    .map((placed) => ({ placed, place: top }));
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const { placed, place } = entry;
    const { id, type } = placed.block;
    const losses: Losses = new Set();
    if (placed.problem !== null) {
      losses.add(placed.problem);
    }
    const childPlace = addBlock(placed, place, losses);
    for (const reason of losses) {
      simplified.push({ id, type, reason });
    }
    for (const child of childrenOf(placed).toReversed()) {
      stack.push({ placed: child, place: childPlace });
    }
  }

  const { content } = top.level;
  if (content.length === 0) {
    content.push({ type: 'paragraph' });
  }
  return { document: { type: 'doc', content }, simplified };
}

/**
 * Finds the parent of every block. An ID can repeat, because a synced copy has the blocks of its
 * original, so the parent is looked up among the blocks that are still open at this point of the
 * document. If a block is inside another one with the same ID, `position` tells which is meant.
 */
function placeBlocks(blocks: readonly MappedBlock[]): PlacedBlock[] {
  const all = blocks.map((block): PlacedBlock => ({
    block,
    parent: null,
    children: [],
    problem: null,
  }));
  const firstById = new Map<string, PlacedBlock>();
  for (const placed of all) {
    if (!firstById.has(placed.block.id)) {
      firstById.set(placed.block.id, placed);
    }
  }

  const open: PlacedBlock[] = [];
  const openById = new Map<string, PlacedBlock[]>();
  for (const placed of all) {
    const { id, parentId, position } = placed.block;
    const candidates = parentId === null ? [] : (openById.get(parentId) ?? []);
    const openParent =
      candidates.findLast((candidate) => candidate.children.length === position) ??
      candidates.at(-1) ??
      null;
    // The fallback is for a list that is not in document order.
    const parent = openParent ?? (parentId === null ? null : (firstById.get(parentId) ?? null));
    if (parent !== null) {
      placed.parent = parent;
      parent.children.push(placed);
    } else if (parentId !== null) {
      placed.problem = 'missing_parent';
    }
    if (parent !== openParent) {
      continue;
    }
    for (let last = open.at(-1); last !== undefined && last !== parent; last = open.at(-1)) {
      open.pop();
      openById.get(last.block.id)?.pop();
    }
    open.push(placed);
    const sameId = openById.get(id);
    if (sameId === undefined) {
      openById.set(id, [placed]);
    } else {
      sameId.push(placed);
    }
  }

  breakCycles(all);
  return all;
}

/** Moves the blocks of each cycle to the top level. Blocks below them keep their parent. */
function breakCycles(all: readonly PlacedBlock[]): void {
  const checked = new Set<PlacedBlock>();
  for (const start of all) {
    const chain = new Set<PlacedBlock>();
    let current: PlacedBlock | null = start;
    while (current !== null && !checked.has(current)) {
      checked.add(current);
      chain.add(current);
      current = current.parent;
    }
    if (current === null || !chain.has(current)) {
      continue;
    }
    while (current !== null) {
      const next: PlacedBlock | null = current.parent;
      current.parent = null;
      current.problem = 'parent_cycle';
      current = next;
    }
  }
}

function childrenOf(placed: PlacedBlock): readonly PlacedBlock[] {
  return placed.children.filter((child) => child.parent === placed);
}

/** Adds one block without its children and returns the place where the children belong. */
function addBlock(placed: PlacedBlock, { level, container }: Place, losses: Losses): Place {
  const { type, text, props } = placed.block;
  const children = childrenOf(placed);
  switch (type) {
    case 'paragraph':
      addNode(level, paragraph(text, losses));
      break;
    case 'heading1':
    case 'heading2':
    case 'heading3':
    case 'heading4': {
      const attrs = { level: HEADING_LEVELS[type] };
      const heading: EditorHeading = { type: 'heading', attrs, ...inlineContent(text, losses) };
      if (props.isToggleable === true) {
        return addParent(level, heading, (content) => ({ type: 'toggle', content }));
      }
      addNode(level, heading);
      break;
    }
    case 'code':
      addNode(level, codeBlock(props.language ?? null, plainText(text, losses)));
      break;
    case 'divider':
      addNode(level, { type: 'horizontalRule' });
      addOwnText(level, text, losses);
      break;
    case 'bulleted_list_item':
    case 'numbered_list_item': {
      const listType = type === 'numbered_list_item' ? 'orderedList' : 'bulletList';
      const content: EditorNode[] = [paragraph(text, losses)];
      const item: EditorListItem = { type: 'listItem', content };
      addListItem(placed, level, item, (items) => ({ type: listType, content: items }));
      return inside(content);
    }
    case 'task': {
      const content: EditorNode[] = [paragraph(text, losses)];
      const attrs = { checked: props.checked === true };
      const item: EditorTaskItem = { type: 'taskItem', attrs, content };
      addListItem(placed, level, item, (items) => ({ type: 'taskList', content: items }));
      return inside(content);
    }
    case 'quote': {
      const first = paragraph(text, losses);
      return addParent(level, first, (content) => ({ type: 'blockquote', content }));
    }
    case 'toggle':
      return addParent(level, paragraph(text, losses), (content) => ({ type, content }));
    case 'callout': {
      const attrs = { icon: props.icon ?? '' };
      return addParent(level, paragraph(text, losses), (content) => ({ type, attrs, content }));
    }
    case 'table': {
      const rows = children.filter((child) => child.block.type === 'table_row');
      const table: OpenTable = {
        type,
        rows: [],
        width: rows.reduce((width, row) => Math.max(width, cellsOf(row.block).length), 1),
        hasColumnHeader: props.hasColumnHeader === true,
        hasRowHeader: props.hasRowHeader === true,
      };
      if (rows.length === 0) {
        addRow(table, [], losses);
      }
      if (rows.length < children.length) {
        losses.add('nesting');
      }
      addOwnText(level, text, losses);
      addNode(level, { type, content: table.rows });
      return { level, container: table };
    }
    case 'table_row':
      if (container?.type !== 'table') {
        return addSimplified(placed, level, losses);
      }
      addRow(container, cellsOf(placed.block), losses);
      break;
    case 'columns': {
      const own = children.filter((child) => child.block.type === 'column');
      const columns: EditorColumn[] =
        own.length > 0 ? [] : [{ type: 'column', content: [{ type: 'paragraph' }] }];
      if (own.length < children.length) {
        losses.add('nesting');
      }
      addOwnText(level, text, losses);
      addNode(level, { type, content: columns });
      return { level, container: { type, columns } };
    }
    case 'column': {
      if (container?.type !== 'columns') {
        return addSimplified(placed, level, losses);
      }
      const needsText = children.length === 0 || hasText(text);
      const content: EditorNode[] = needsText ? [paragraph(text, losses)] : [];
      container.columns.push({ type, content });
      return inside(content);
    }
    case 'child_page': {
      const title = [props.title ?? '', attributeText(text, losses)].filter((part) => part !== '');
      const attrs = { pageId: props.pageId ?? null, title: title.join(' ') || null };
      addNode(level, { type: 'childPage', attrs });
      break;
    }
    case 'image':
    case 'bookmark':
    case 'embed':
    case 'link_preview':
    case 'video':
    case 'audio':
    case 'file':
    case 'pdf': {
      const { url } = props;
      if (url === undefined || !isSafeRichTextHref(url)) {
        return addSimplified(placed, level, losses);
      }
      const label = attributeText([...(props.caption ?? []), ...text], losses) || null;
      const node = addressNode(type, url, label);
      if (node.type !== type) {
        losses.add('no_editor_node');
      }
      addNode(level, node);
      break;
    }
    default:
      return addSimplified(placed, level, losses);
  }
  if (children.length > 0) {
    losses.add('nesting');
  }
  return { level, container: null };
}

/** Adds a block that cannot have its own node as text. Its children follow it. */
function addSimplified({ block }: PlacedBlock, level: Level, losses: Losses): Place {
  const { type, text, props } = block;
  losses.add('no_editor_node');
  switch (type) {
    case 'equation': {
      const lines = [props.expression ?? '', plainText(text, losses)];
      addNode(level, codeBlock(null, lines.filter((line) => line !== '').join('\n')));
      break;
    }
    case 'table_row': {
      const parts = cellsOf(block).flatMap((cell, index): InlinePart[] =>
        index === 0 ? [...cell] : [' | ', ...cell],
      );
      addNode(level, paragraph(parts, losses));
      break;
    }
    case 'image':
    case 'video':
    case 'audio':
    case 'file':
    case 'pdf':
    case 'bookmark':
    case 'embed':
    case 'link_preview': {
      // The address is missing or not safe. `marksOf` reports the second.
      const label = linked(props.url ?? `[${type}]`, props.url);
      addNode(level, paragraph(labelled(label, [...(props.caption ?? []), ...text]), losses));
      break;
    }
    case 'child_database':
    case 'link_to_page': {
      const label = linked(`[${props.title || type}]`, props.url);
      addNode(level, paragraph(labelled(label, text), losses));
      break;
    }
    default:
      addNode(level, paragraph(labelled(`[${type}]`, text), losses));
  }
  return { level, container: null };
}

/** The node for a block with an address. Its type is another one if the editor has no own node. */
function addressNode(
  type: BlockType,
  url: string,
  label: string | null,
): EditorImage | EditorBookmark | EditorFile {
  switch (type) {
    case 'image':
      return { type, attrs: { src: url, alt: label } };
    case 'bookmark':
    case 'embed':
    case 'link_preview':
      return { type: 'bookmark', attrs: { url, title: label, description: null } };
    default:
      return { type: 'file', attrs: { url, name: label } };
  }
}

function addNode(level: Level, node: EditorNode): void {
  level.content.push(node);
  level.list = null;
}

function inside(content: EditorNode[]): Place {
  return { level: { content, list: null }, container: null };
}

/** Adds a node that contains blocks. Its own text is the first of them. */
function addParent(
  level: Level,
  first: EditorNode,
  build: (content: EditorNode[]) => EditorNode,
): Place {
  const content = [first];
  addNode(level, build(content));
  return inside(content);
}

/** For blocks that have no text in Notion, and whose node has no place for it. */
function addOwnText(level: Level, text: readonly RichTextSpan[], losses: Losses): void {
  if (hasText(text)) {
    addNode(level, paragraph(text, losses));
  }
}

function cellsOf({ text, props }: MappedBlock): readonly (readonly RichTextSpan[])[] {
  return [...(props.cells ?? []), ...(hasText(text) ? [text] : [])];
}

/** Adds empty cells to a row that is too short. */
function addRow(
  { rows, width, hasColumnHeader, hasRowHeader }: OpenTable,
  cells: readonly (readonly RichTextSpan[])[],
  losses: Losses,
): void {
  const isHeaderRow = hasColumnHeader && rows.length === 0;
  const content = Array.from({ length: width }, (_, index): EditorTableCell => {
    const isHeader = isHeaderRow || (hasRowHeader && index === 0);
    return {
      type: isHeader ? 'tableHeader' : 'tableCell',
      content: [paragraph(cells[index] ?? [], losses)],
    };
  });
  rows.push({ type: 'tableRow', content });
}

/** Continues the list before it or starts a new one. */
function addListItem<Item extends AnyListItem>(
  placed: PlacedBlock,
  level: Level,
  item: Item,
  build: (items: Item[]) => EditorNode,
): void {
  if (level.list !== null && belongTogether(level.list.last, placed)) {
    level.list.items.push(item);
    level.list = { items: level.list.items, last: placed };
    return;
  }
  const items = [item];
  addNode(level, build(items));
  level.list = { items, last: placed };
}

/** Blocks at the top level can still have different parents that are missing or in a cycle. */
function belongTogether(a: PlacedBlock, b: PlacedBlock): boolean {
  return (
    a.block.type === b.block.type &&
    a.parent === b.parent &&
    (a.parent !== null || a.block.parentId === b.block.parentId)
  );
}

function paragraph(parts: readonly InlinePart[], losses: Losses): EditorParagraph {
  return { type: 'paragraph', ...inlineContent(parts, losses) };
}

function codeBlock(language: string | null, text: string): EditorCodeBlock {
  const attrs = { language };
  return text === ''
    ? { type: 'codeBlock', attrs }
    : { type: 'codeBlock', attrs, content: [{ type: 'text', text }] };
}

function labelled(label: InlinePart, spans: readonly RichTextSpan[]): InlinePart[] {
  return hasText(spans) ? [label, ' ', ...spans] : [label];
}

function linked(text: string, link: string | undefined): InlinePart {
  return link === undefined ? text : { text, annotations: NO_ANNOTATIONS, link };
}

function hasText(spans: readonly RichTextSpan[]): boolean {
  return spans.some((span) => span.text !== '');
}

function plainText(spans: readonly RichTextSpan[], losses: Losses): string {
  for (const span of spans) {
    if (span.text !== '' && marksOf(span, losses).some((mark) => mark.type !== 'code')) {
      losses.add('formatting');
    }
  }
  return spans.map((span) => span.text).join('');
}

/** The text of an attribute, which has no formats at all. */
function attributeText(spans: readonly RichTextSpan[], losses: Losses): string {
  if (spans.some((span) => span.text !== '' && span.annotations.code)) {
    losses.add('formatting');
  }
  return plainText(spans, losses);
}

/** Has no `content` when there is no text, because a text node may not be empty. */
function inlineContent(
  parts: readonly InlinePart[],
  losses: Losses,
): { readonly content?: readonly EditorInline[] } {
  const content: EditorInline[] = [];
  for (const part of parts) {
    const text = typeof part === 'string' ? part : part.text;
    if (text === '') {
      continue;
    }
    const marks = typeof part === 'string' ? [] : marksOf(part, losses);
    for (const [index, line] of text.split(/\r\n|\r|\n/).entries()) {
      if (index > 0) {
        content.push({ type: 'hardBreak' });
      }
      if (line !== '') {
        content.push({ type: 'text', text: line, ...(marks.length > 0 ? { marks } : {}) });
      }
    }
  }
  return content.length > 0 ? { content } : {};
}

function marksOf({ annotations, link }: RichTextSpan, losses: Losses): EditorMark[] {
  const marks: EditorMark[] = [];
  const hasLink = link !== null && isSafeRichTextHref(link);
  if (hasLink) {
    marks.push({ type: 'link', attrs: { href: link } });
  } else if (link !== null) {
    losses.add('unsafe_url');
  }
  if (annotations.bold) {
    marks.push({ type: 'bold' });
  }
  if (annotations.italic) {
    marks.push({ type: 'italic' });
  }
  if (annotations.strikethrough) {
    marks.push({ type: 'strike' });
  }
  if (annotations.underline) {
    marks.push({ type: 'underline' });
  }
  if (COLORS.has(annotations.color)) {
    marks.push({ type: 'color', attrs: { color: annotations.color } });
  } else if (annotations.color !== 'default') {
    losses.add('formatting');
  }
  if (!annotations.code) {
    return marks;
  }
  if (marks.length > 0) {
    losses.add('formatting');
  }
  return hasLink ? marks : [{ type: 'code' }];
}
