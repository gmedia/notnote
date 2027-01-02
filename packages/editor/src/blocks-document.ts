import type { RichTextSpan } from '@notnote/shared';
import { plainSpan, plainText, splitTable } from './blocks-markdown.js';
import type { MarkdownBlock } from './blocks-markdown.js';
import { markdownToBlocks } from './markdown-blocks.js';
import { isInlineColor, isSafeLink } from './rich-text.js';

export interface EditorMark {
  readonly type: string;
  readonly attrs?: Record<string, unknown>;
}

/** A node in the JSON of TipTap. */
export interface EditorNode {
  readonly type: string;
  readonly text?: string;
  readonly attrs?: Record<string, unknown>;
  readonly marks?: EditorMark[];
  readonly content?: EditorNode[];
}

export interface EditorDocument {
  readonly type: 'doc';
  readonly content: EditorNode[];
}

export interface BlocksDocument {
  readonly document: EditorDocument;
  /**
   * How many blocks of each type are only text, because the editor has no node for them, and how
   * many marks of each type are lost: links and colors that are not allowed, marks next to `code`,
   * and marks in code blocks, formulas and captions.
   */
  readonly unsupported: ReadonlyMap<string, number>;
}

/** Blocks that are being written. A stack of these replaces recursion. */
interface Frame {
  readonly blocks: readonly MarkdownBlock[];
  next: number;
  /** Where the nodes go. */
  readonly out: EditorNode[];
  /** Whether `out` is the content of `columns`, which can only have a `column`. */
  readonly inColumns: boolean;
  /** The list that was written last, or null after another block. */
  list: { readonly type: string; readonly items: EditorNode[] } | null;
}

type Counts = Map<string, number>;
type Spans = readonly RichTextSpan[];

const HEADING_LEVELS = { heading1: 1, heading2: 2, heading3: 3, heading4: 4 } as const;

const LIST_TYPES = {
  bulleted_list_item: 'bulletList',
  numbered_list_item: 'orderedList',
  task: 'taskList',
} as const;

const DEFAULT_COLORS: ReadonlySet<string> = new Set(['default', 'default_background', '']);

/**
 * Writes blocks as the JSON of a TipTap document that fits the schema of the web app.
 *
 * No text is dropped: a type without a node leaves its text and its address in a paragraph and is
 * counted in `unsupported`. The first row of a table is its header, because blocks
 * do not say which cells are headers and Markdown always has one.
 *
 * `documentToBlocks(blocksToDocument(blocks).document).blocks` returns the same blocks, except:
 * - The types without a node become a `paragraph`, or nothing when they have no text: `embed`,
 *   `link_preview`, `child_database`, `template`, `tabs`, `tab`, `link_to_page`, `meeting_notes` and
 *   `unsupported`. So do a `video`, an `audio` and a `pdf` without an address.
 * - Children of a block that cannot contain others follow it. Those of a `table_row`, and children
 *   of a `table` that are not a `table_row`, follow the table. A `bookmark` only keeps the text of
 *   a paragraph that is its first child.
 * - A `table_row` or `column` alone gets a `table` or `columns` around it, and other blocks in
 *   `columns` get a `column`.
 * - What the schema does not allow to be empty is filled: a list of blocks, a `column` and a
 *   `synced_block` with a paragraph, `columns` with a `column`, and a `table` with a row.
 * - Text that a `divider`, `table`, `columns`, `column`, `synced_block`, `table_of_contents` or
 *   `breadcrumb` has itself becomes a paragraph, and text of a `table_row` becomes a cell. The text
 *   of an `equation` is its formula if it has no other one, and otherwise a paragraph below it.
 * - The schema allows no other mark on `code`. With a link only the `code` is lost, because the
 *   address is worth more than the font, and otherwise only the `code` is kept.
 * - The formatting of a code block and of a caption, colors that Notion does not have, and links
 *   that `isSafeLink` rejects.
 * - Empty spans disappear, and neighboring spans with the same format become one.
 * - Empty values are the same as missing ones. `text` and `url` are always there where the type has
 *   them, and so are `children` and `checked`.
 */
export function blocksToDocument(blocks: readonly MarkdownBlock[]): BlocksDocument {
  const unsupported: Counts = new Map();
  const containers: EditorNode[][] = [];
  const stack: Frame[] = [];
  const open = (nested: readonly MarkdownBlock[], out: EditorNode[], inColumns = false): void => {
    if (nested.length > 0) stack.push({ blocks: nested, next: 0, out, inColumns, list: null });
  };
  /** Returns the content of a new node, which the loop below fills. */
  const inside = (
    nested: readonly MarkdownBlock[],
    lead: EditorNode[] = [],
    inColumns = false,
  ): EditorNode[] => {
    containers.push(lead);
    open(nested, lead, inColumns);
    return lead;
  };
  /** Writes a block without a node as its text. Its children follow it. */
  const addAsText = (block: MarkdownBlock, out: EditorNode[]): void => {
    count(unsupported, block.type);
    out.push(...ownText(allText(block), unsupported));
    open(block.children ?? [], out);
  };
  const document: EditorDocument = { type: 'doc', content: inside(blocks) };

  for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
    const { out, inColumns } = frame;
    const block = frame.blocks[frame.next];
    if (block === undefined) {
      stack.pop();
      continue;
    }

    if (isColumn(block) !== inColumns) {
      frame.list = null;
      const run = takeRun(frame);
      out.push({ type: inColumns ? 'column' : 'columns', content: inside(run, [], !inColumns) });
      continue;
    }

    frame.next += 1;
    const { type, text = [], url = '', children = [] } = block;
    if (type === 'bulleted_list_item' || type === 'numbered_list_item' || type === 'task') {
      const listType = LIST_TYPES[type];
      if (frame.list?.type !== listType) {
        frame.list = { type: listType, items: [] };
        out.push({ type: listType, content: frame.list.items });
      }
      const content = inside(children, [paragraph(text, unsupported)]);
      frame.list.items.push(
        type === 'task'
          ? { type: 'taskItem', attrs: { checked: block.checked === true }, content }
          : { type: 'listItem', content },
      );
      continue;
    }

    frame.list = null;
    switch (type) {
      case 'paragraph':
        out.push(paragraph(text, unsupported));
        open(children, out);
        break;
      case 'heading1':
      case 'heading2':
      case 'heading3':
      case 'heading4': {
        const attrs = { level: HEADING_LEVELS[type] };
        out.push({ type: 'heading', attrs, ...inlineContent(text, unsupported) });
        open(children, out);
        break;
      }
      case 'code': {
        const code = unformatted(text, unsupported);
        const attrs = { language: block.language || null };
        out.push({
          type: 'codeBlock',
          attrs,
          ...(code === '' ? {} : { content: [{ type: 'text', text: code }] }),
        });
        open(children, out);
        break;
      }
      case 'toggle':
        out.push({ type, content: inside(children, [paragraph(text, unsupported)]) });
        break;
      case 'callout': {
        const content = inside(children, [paragraph(text, unsupported)]);
        // Without the attribute, the editor would add its own icon.
        out.push({ type, attrs: { icon: block.icon ?? '' }, content });
        break;
      }
      case 'quote': {
        const content = inside(children, [paragraph(text, unsupported)]);
        out.push({ type: 'blockquote', content });
        break;
      }
      case 'divider':
        out.push(...ownText(text, unsupported), { type: 'horizontalRule' });
        open(children, out);
        break;
      case 'image': {
        const attrs = { src: url || null, alt: unformatted(text, unsupported) || null };
        out.push({ type, attrs });
        open(children, out);
        break;
      }
      case 'file': {
        const attrs = { url: url || null, name: unformatted(text, unsupported) || null };
        out.push({ type, attrs });
        open(children, out);
        break;
      }
      case 'child_page': {
        // Blocks do not have the ID of the page.
        const attrs = { pageId: null, title: unformatted(text, unsupported) || null };
        out.push({ type: 'childPage', attrs });
        open(children, out);
        break;
      }
      case 'bookmark': {
        const { description, rest } = splitDescription(children);
        const attrs = {
          url: url || null,
          title: unformatted(text, unsupported) || null,
          description: unformatted(description, unsupported) || null,
        };
        out.push({ type, attrs });
        open(rest, out);
        break;
      }
      case 'video':
      case 'audio':
      case 'pdf': {
        if (url.trim() === '') {
          addAsText(block, out);
          break;
        }
        const label = unformatted(text, unsupported) || null;
        const attrs = type === 'pdf' ? { src: url, name: label } : { src: url, caption: label };
        out.push({ type, attrs });
        open(children, out);
        break;
      }
      case 'equation': {
        const { expression = '' } = block;
        const plain = plainText(text);
        const formula = expression === '' ? unformatted(text, unsupported) : expression;
        out.push({ type, attrs: { expression: formula || null } });
        if (plain !== formula) out.push(...ownText(text, unsupported));
        // With no expression, `formula` already counted the marks of the text.
        else if (expression !== '') unformatted(text, unsupported);
        open(children, out);
        break;
      }
      case 'table_of_contents':
      case 'breadcrumb':
        out.push(...ownText(text, unsupported));
        out.push({ type: type === 'breadcrumb' ? type : 'tableOfContents' });
        open(children, out);
        break;
      case 'table':
      case 'table_row': {
        const { rows, rest } = splitTable(block);
        if (type === 'table') out.push(...ownText(text, unsupported));
        const filled: readonly MarkdownBlock[] =
          rows.length > 0 ? rows : [{ type: 'table_row', cells: [[]] }];
        const content = filled.map((row, index) => tableRow(row, index === 0, unsupported));
        out.push({ type: 'table', content });
        open(rest, out);
        break;
      }
      case 'columns': {
        const columns: readonly MarkdownBlock[] =
          children.length > 0 ? children : [{ type: 'column' }];
        out.push(...ownText(text, unsupported), { type, content: inside(columns, [], true) });
        break;
      }
      case 'column':
        out.push({ type, content: inside(children, ownText(text, unsupported)) });
        break;
      case 'synced_block': {
        const content = inside(children, ownText(text, unsupported));
        out.push({ type: 'syncedBlock', content });
        break;
      }
      default:
        addAsText(block, out);
    }
  }

  for (const content of containers) {
    if (content.length === 0) content.push({ type: 'paragraph' });
  }
  return { document, unsupported };
}

/**
 * Reads Markdown as the JSON of a TipTap document. It never throws. See `markdownToBlocks` for what
 * it reads, and `blocksToDocument` for what the editor cannot show.
 */
export function markdownToDocument(markdown: string): BlocksDocument {
  return blocksToDocument(markdownToBlocks(markdown));
}

function count(unsupported: Counts, type: string): void {
  unsupported.set(type, (unsupported.get(type) ?? 0) + 1);
}

function isColumn({ type }: MarkdownBlock): boolean {
  return type === 'column';
}

/** Takes the next blocks that cannot be directly in the node of the frame. */
function takeRun(frame: Frame): readonly MarkdownBlock[] {
  const { blocks, next: start, inColumns } = frame;
  for (let block = blocks[start]; block !== undefined; block = blocks[frame.next]) {
    if (isColumn(block) === inColumns) break;
    frame.next += 1;
  }
  return blocks.slice(start, frame.next);
}

function hasText(spans: Spans): boolean {
  return spans.some((span) => span.text !== '');
}

function paragraph(spans: Spans, unsupported: Counts): EditorNode {
  return { type: 'paragraph', ...inlineContent(spans, unsupported) };
}

/** A paragraph for text that has no place in the node of its block. */
function ownText(spans: Spans, unsupported: Counts): EditorNode[] {
  return hasText(spans) ? [paragraph(spans, unsupported)] : [];
}

function tableRow(row: MarkdownBlock, isHeader: boolean, unsupported: Counts): EditorNode {
  const { cells = [], text = [] } = row;
  const type = isHeader ? 'tableHeader' : 'tableCell';
  const content = [...cells, ...(hasText(text) ? [text] : [])].map((cell) => ({
    type,
    content: [paragraph(cell, unsupported)],
  }));
  return { type: 'tableRow', ...(content.length === 0 ? {} : { content }) };
}

/** `documentToBlocks` reads the description of a bookmark as a paragraph in it. */
function splitDescription(children: readonly MarkdownBlock[]): {
  readonly description: Spans;
  readonly rest: readonly MarkdownBlock[];
} {
  const [first] = children;
  if (first?.type !== 'paragraph' || !hasText(first.text ?? [])) {
    return { description: [], rest: children };
  }
  return {
    description: first.text ?? [],
    rest: [...(first.children ?? []), ...children.slice(1)],
  };
}

/** Everything that a reader needs from a block without a node: its text and address. */
function allText({ text = [], url = '' }: MarkdownBlock): Spans {
  const plain = plainText(text);
  const spans = plain === '' ? [] : [...text];
  if (url.trim() === '') return spans;
  const link = isSafeLink(url) ? url : null;
  if (link !== null && plain.trim() !== '' && spans.every((span) => span.link === null)) {
    return spans.map((span) => ({ ...span, link }));
  }
  return spans.length === 0
    ? [plainSpan(url, link)]
    : [...spans, plainSpan(' ('), plainSpan(url, link), plainSpan(')')];
}

/** The text for a place without marks. */
function unformatted(spans: Spans, unsupported: Counts): string {
  for (const span of spans) {
    if (span.text === '') continue;
    for (const { type } of marksOf(span, unsupported)) count(unsupported, type);
  }
  return plainText(spans);
}

/** Has no `content` without text, because the schema does not allow an empty text node. */
function inlineContent(spans: Spans, unsupported: Counts): { readonly content?: EditorNode[] } {
  const content: EditorNode[] = [];
  let last: { type: 'text'; text: string; marks?: EditorMark[] } | null = null;
  for (const span of spans) {
    if (span.text === '') continue;
    const marks = marksOf(span, unsupported);
    for (const [index, line] of span.text.split('\n').entries()) {
      if (index > 0) {
        content.push({ type: 'hardBreak', ...copyMarks(marks) });
        last = null;
      }
      if (line === '') continue;
      if (last !== null && sameMarks(last.marks ?? [], marks)) {
        last.text += line;
      } else {
        last = { type: 'text', text: line, ...copyMarks(marks) };
        content.push(last);
      }
    }
  }
  return content.length === 0 ? {} : { content };
}

/** Every node gets its own marks, so that a caller can change one node. */
function copyMarks(marks: readonly EditorMark[]): { readonly marks?: EditorMark[] } {
  if (marks.length === 0) return {};
  return {
    marks: marks.map(({ type, attrs }) => ({
      type,
      ...(attrs === undefined ? {} : { attrs: { ...attrs } }),
    })),
  };
}

function sameMarks(left: readonly EditorMark[], right: readonly EditorMark[]): boolean {
  return left.length === right.length && JSON.stringify(left) === JSON.stringify(right);
}

function marksOf({ annotations, link }: RichTextSpan, unsupported: Counts): EditorMark[] {
  const marks: EditorMark[] = [];
  const isLink = link !== null && isSafeLink(link);
  if (isLink) marks.push({ type: 'link', attrs: { href: link } });
  else if (link !== null) count(unsupported, 'link');
  if (annotations.bold) marks.push({ type: 'bold' });
  if (annotations.italic) marks.push({ type: 'italic' });
  if (annotations.strikethrough) marks.push({ type: 'strike' });
  if (annotations.underline) marks.push({ type: 'underline' });
  if (isInlineColor(annotations.color)) {
    marks.push({ type: 'color', attrs: { color: annotations.color } });
  } else if (!DEFAULT_COLORS.has(annotations.color)) {
    count(unsupported, 'color');
  }
  if (!annotations.code) return marks;
  if (isLink) {
    count(unsupported, 'code');
    return marks;
  }
  for (const { type } of marks) count(unsupported, type);
  return [{ type: 'code' }];
}
