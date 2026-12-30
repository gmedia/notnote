import type { BlockType, RichTextSpan } from '@notnote/shared';
import type { MappedBlock } from './block-mapping.js';
import { isSafeRichTextHref } from './rich-text.js';

export type EditorMark =
  | { readonly type: 'bold' | 'italic' | 'strike' | 'underline' | 'code' }
  | { readonly type: 'link'; readonly attrs: { readonly href: string } };

export interface EditorText {
  readonly type: 'text';
  readonly text: string;
  readonly marks?: readonly EditorMark[];
}

export type EditorInline = EditorText | { readonly type: 'hardBreak' };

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

/** A node that can stand at the top level, in a quote and in a list item. */
export type EditorNode =
  | EditorParagraph
  | EditorHeading
  | EditorCodeBlock
  | EditorBlockquote
  | EditorList
  | { readonly type: 'horizontalRule' };

/** The JSON of a TipTap document that uses only nodes and marks of `StarterKit`. */
export interface EditorDocument {
  readonly type: 'doc';
  readonly content: readonly EditorNode[];
}

export type SimplifiedReason =
  /** The editor has no node for this type, so another node shows the content. */
  | 'no_editor_node'
  /** The heading is there, but it cannot be folded. */
  | 'toggle_heading'
  /** The children follow the block instead of being inside it. */
  | 'nesting'
  /** A color, a format next to `code`, or any format or link in a code block is lost. */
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

/** The content of the document, a quote or a list item while it is being filled. */
interface Level {
  readonly content: EditorNode[];
  /** The list at the end of `content`, with its last block. */
  list: { readonly items: EditorListItem[]; readonly last: PlacedBlock } | null;
}

type InlinePart = string | RichTextSpan;
type Losses = Set<SimplifiedReason>;

const HEADING_LEVELS = { heading1: 1, heading2: 2, heading3: 3, heading4: 4 } as const;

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
 */
export function blocksToEditorDocument(blocks: readonly MappedBlock[]): EditorDocumentResult {
  const simplified: SimplifiedBlock[] = [];
  const top: Level = { content: [], list: null };

  // An own stack, because deeply nested blocks would overflow the call stack.
  const stack = placeBlocks(blocks)
    .filter((placed) => placed.parent === null)
    .toReversed()
    .map((placed) => ({ placed, level: top }));
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const { placed, level } = entry;
    const { id, type } = placed.block;
    const losses: Losses = new Set();
    if (placed.problem !== null) {
      losses.add(placed.problem);
    }
    const childLevel = addBlock(placed, level, losses);
    for (const reason of losses) {
      simplified.push({ id, type, reason });
    }
    for (const child of placed.children.toReversed()) {
      if (child.parent === placed) {
        stack.push({ placed: child, level: childLevel });
      }
    }
  }

  if (top.content.length === 0) {
    top.content.push({ type: 'paragraph' });
  }
  return { document: { type: 'doc', content: top.content }, simplified };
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

/** Adds one block without its children and returns the level where the children belong. */
function addBlock(placed: PlacedBlock, level: Level, losses: Losses): Level {
  const { type, text, props } = placed.block;
  switch (type) {
    case 'paragraph':
      addNode(level, paragraph(text, losses));
      break;
    case 'heading1':
    case 'heading2':
    case 'heading3':
    case 'heading4': {
      const attrs = { level: HEADING_LEVELS[type] };
      addNode(level, { type: 'heading', attrs, ...inlineContent(text, losses) });
      if (props.isToggleable === true) {
        losses.add('toggle_heading');
        return level;
      }
      break;
    }
    case 'code':
      addNode(level, codeBlock(props.language ?? null, plainText(text, losses)));
      break;
    case 'divider':
      addNode(level, { type: 'horizontalRule' });
      if (hasText(text)) {
        addNode(level, paragraph(text, losses));
      }
      break;
    case 'bulleted_list_item':
      return addListItem(placed, level, 'bulletList', paragraph(text, losses));
    case 'numbered_list_item':
      return addListItem(placed, level, 'orderedList', paragraph(text, losses));
    case 'quote':
      return addQuote(level, paragraph(text, losses));
    default:
      losses.add('no_editor_node');
      return addSimplified(placed, level, losses);
  }
  if (placed.children.some((child) => child.parent === placed)) {
    losses.add('nesting');
  }
  return level;
}

/** Adds a block that has no node of its own. */
function addSimplified(placed: PlacedBlock, level: Level, losses: Losses): Level {
  const { type, text, props } = placed.block;
  switch (type) {
    case 'task': {
      const box = props.checked === true ? '[x] ' : '[ ] ';
      return addListItem(placed, level, 'bulletList', paragraph([box, ...text], losses));
    }
    case 'toggle':
      return addListItem(placed, level, 'bulletList', paragraph(text, losses));
    case 'callout': {
      const icon = props.icon === undefined ? [] : [props.icon + ' '];
      return addQuote(level, paragraph([...icon, ...text], losses));
    }
    case 'equation': {
      const lines = [props.expression ?? '', plainText(text, losses)];
      addNode(level, codeBlock(null, lines.filter((line) => line !== '').join('\n')));
      return level;
    }
    case 'table_row': {
      const cells = [...(props.cells ?? []), ...(hasText(text) ? [text] : [])];
      const parts = cells.flatMap((cell, index): InlinePart[] =>
        index === 0 ? [...cell] : [' | ', ...cell],
      );
      addNode(level, paragraph(parts, losses));
      return level;
    }
    case 'image':
    case 'video':
    case 'audio':
    case 'file':
    case 'pdf':
    case 'bookmark':
    case 'embed':
    case 'link_preview': {
      const label = urlLabel(type, props.url);
      addNode(level, paragraph(labelled(label, [...(props.caption ?? []), ...text]), losses));
      return level;
    }
    case 'child_page':
    case 'child_database':
    case 'link_to_page': {
      const title = `[${props.title || type}]`;
      const label =
        props.url === undefined
          ? title
          : { text: title, annotations: NO_ANNOTATIONS, link: props.url };
      addNode(level, paragraph(labelled(label, text), losses));
      return level;
    }
    default:
      addNode(level, paragraph(labelled(`[${type}]`, text), losses));
      return level;
  }
}

function addNode(level: Level, node: EditorNode): void {
  level.content.push(node);
  level.list = null;
}

function addQuote(level: Level, first: EditorParagraph): Level {
  const content: EditorNode[] = [first];
  addNode(level, { type: 'blockquote', content });
  return { content, list: null };
}

function addListItem(
  placed: PlacedBlock,
  level: Level,
  type: EditorList['type'],
  first: EditorParagraph,
): Level {
  const content: EditorNode[] = [first];
  const item: EditorListItem = { type: 'listItem', content };
  if (level.list !== null && belongTogether(level.list.last, placed)) {
    level.list.items.push(item);
    level.list = { items: level.list.items, last: placed };
  } else {
    const items = [item];
    addNode(level, { type, content: items });
    level.list = { items, last: placed };
  }
  return { content, list: null };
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

/** Media show their type, because the URL of a file in Notion is long and expires. */
function urlLabel(type: BlockType, url: string | undefined): InlinePart {
  if (url === undefined) {
    return `[${type}]`;
  }
  const isAddress = type === 'bookmark' || type === 'embed' || type === 'link_preview';
  const text = isAddress || !isSafeRichTextHref(url) ? url : `[${type}]`;
  return { text, annotations: NO_ANNOTATIONS, link: url };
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
  if (annotations.color !== 'default') {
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
