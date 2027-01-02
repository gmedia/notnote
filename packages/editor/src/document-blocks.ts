import { NotNoteError } from '@notnote/shared';
import type { RichTextAnnotations, RichTextSpan } from '@notnote/shared';
import type { MarkdownBlock } from './blocks-markdown.js';
import { isInlineColor, isSafeLink, sameAnnotations } from './rich-text.js';

export interface DocumentBlocks {
  readonly blocks: readonly MarkdownBlock[];
  /**
   * How many nodes and marks of each type lost something: unknown ones, links and colors that are
   * not allowed, mentions, because only their label is kept, and every node in a table cell that is
   * not a paragraph, because a cell only has text. An uploaded image or file only leaves its name.
   */
  readonly unsupported: ReadonlyMap<string, number>;
}

export interface DocumentNode {
  readonly type: string;
  readonly text: string;
  readonly attrs: Readonly<Record<string, unknown>>;
  readonly marks: readonly unknown[];
  readonly content: readonly unknown[];
}

interface Format {
  readonly annotations: RichTextAnnotations;
  readonly link: string | null;
}

/** Nodes that are being read. A stack of these replaces recursion. */
interface Frame {
  readonly nodes: readonly unknown[];
  next: number;
  /** The marks of the nodes around these. */
  readonly format: Format;
  /** Unknown nodes are part of the text around them. */
  readonly inline: boolean;
}

interface BlockFrame extends Frame {
  /** Where the blocks go. */
  readonly out: MarkdownBlock[];
  /** Whether a `listItem` has a number. */
  readonly ordered: boolean;
}

interface TextFrame extends Frame {
  /** The text after these nodes starts on a new line. */
  readonly endsLine: boolean;
}

interface TextLines {
  readonly spans: { text: string; annotations: RichTextAnnotations; link: string | null }[];
  line: 'none' | 'open' | 'closed';
}

type Counts = Map<string, number>;

const PLAIN: Format = {
  annotations: {
    bold: false,
    italic: false,
    strikethrough: false,
    underline: false,
    code: false,
    color: 'default',
  },
  link: null,
};

const ANNOTATION_MARKS: ReadonlyMap<string, Partial<RichTextAnnotations>> = new Map([
  ['bold', { bold: true }],
  ['italic', { italic: true }],
  ['strike', { strikethrough: true }],
  ['underline', { underline: true }],
  ['code', { code: true }],
]);

export const TEXT_BLOCKS: ReadonlySet<string> = new Set(['paragraph', 'heading', 'codeBlock']);

/** Blocks without content. The attributes hold what a reader sees. */
const LEAF_BLOCKS: ReadonlySet<string> = new Set([
  'image',
  'bookmark',
  'file',
  'childPage',
  'video',
  'audio',
  'pdf',
  'equation',
  'tableOfContents',
  'breadcrumb',
]);

const KNOWN_BLOCKS: ReadonlySet<string> = new Set([
  ...TEXT_BLOCKS,
  ...LEAF_BLOCKS,
  'toggle',
  'callout',
  'columns',
  'column',
  'syncedBlock',
  'bulletList',
  'orderedList',
  'listItem',
  'taskList',
  'taskItem',
  'blockquote',
  'horizontalRule',
  'table',
  'tableRow',
  'tableHeader',
  'tableCell',
]);

/**
 * Reads the JSON of a TipTap document as blocks that `blocksToMarkdown` can write.
 *
 * No text is dropped: an unknown node leaves its content in its place and is counted in
 * `unsupported`. Throws `invalid_document` when the value is not a document.
 */
export function documentToBlocks(document: unknown): DocumentBlocks {
  const root = readDocument(document);
  const blocks: MarkdownBlock[] = [];
  const unsupported: Counts = new Map();
  const stack: BlockFrame[] = [];
  const open = (
    nodes: readonly unknown[],
    format: Format,
    out: MarkdownBlock[],
    ordered = false,
  ): void => {
    if (nodes.length > 0) {
      stack.push({ nodes, next: 0, format, inline: hasInlineNode(nodes), out, ordered });
    }
  };
  open(root.content, readFormat(root, PLAIN, unsupported), blocks);

  for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
    const { nodes, out } = frame;
    if (frame.next >= nodes.length) {
      stack.pop();
      continue;
    }

    const start = frame.next;
    while (frame.next < nodes.length && isInline(readNode(nodes[frame.next]), frame.inline)) {
      frame.next += 1;
    }
    if (frame.next > start) {
      const text = readText(nodes.slice(start, frame.next), frame.format, unsupported);
      if (text.length > 0) out.push({ type: 'paragraph', text });
      continue;
    }

    const node = readNode(nodes[start]);
    frame.next += 1;
    const { type, attrs, content } = node;
    const format = readFormat(node, frame.format, unsupported);
    switch (type) {
      case 'paragraph':
        out.push({ type, text: readText(content, format, unsupported) });
        break;
      case 'heading':
        out.push({ type: headingType(attrs.level), text: readText(content, format, unsupported) });
        break;
      case 'codeBlock': {
        const { language } = attrs;
        out.push({
          type: 'code',
          text: readText(content, format, unsupported),
          ...(typeof language === 'string' && language !== '' ? { language } : {}),
        });
        break;
      }
      case 'horizontalRule':
        out.push({ type: 'divider' });
        open(content, format, out);
        break;
      case 'bulletList':
      case 'orderedList':
      case 'taskList':
        open(content, format, out, type === 'orderedList');
        break;
      case 'image':
      case 'bookmark':
      case 'file':
      case 'childPage':
      case 'video':
      case 'audio':
      case 'pdf':
      case 'equation':
      case 'tableOfContents':
      case 'breadcrumb':
        if (isUploaded(node)) {
          count(unsupported, type);
          out.push({ type: 'paragraph', text: plainSpans(uploadedText(node)) });
        } else out.push(leafBlock(node));
        open(content, format, out);
        break;
      case 'columns':
      case 'column':
      case 'syncedBlock': {
        const children: MarkdownBlock[] = [];
        out.push({ type: type === 'syncedBlock' ? 'synced_block' : type, children });
        open(content, format, children);
        break;
      }
      case 'listItem':
      case 'taskItem':
      case 'toggle':
      case 'callout':
      case 'blockquote': {
        const { text, rest } = splitFirstParagraph(content, format, unsupported);
        const children: MarkdownBlock[] = [];
        if (type === 'taskItem') {
          out.push({ type: 'task', checked: attrs.checked === true, text, children });
        } else if (type === 'blockquote') {
          out.push({ type: 'quote', text, children });
        } else if (type === 'toggle') {
          out.push({ type, text, children });
        } else if (type === 'callout') {
          const icon = textOf(attrs.icon);
          out.push({ type, ...(icon === '' ? {} : { icon }), text, children });
        } else {
          const itemType = frame.ordered ? 'numbered_list_item' : 'bulleted_list_item';
          out.push({ type: itemType, text, children });
        }
        open(rest, format, children);
        break;
      }
      case 'table': {
        const children: MarkdownBlock[] = [];
        out.push({ type, children });
        open(content, format, children);
        break;
      }
      case 'tableRow':
        out.push({
          type: 'table_row',
          cells: content.map((cell) => readCell(cell, format, unsupported)),
        });
        break;
      default:
        count(unsupported, type);
        open(content, format, out, frame.ordered);
    }
  }

  return { blocks, unsupported };
}

function invalidDocument(message: string): NotNoteError {
  return new NotNoteError('invalid_document', message);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readDocument(value: unknown): DocumentNode {
  const root = readNode(value);
  if (root.type !== 'doc') throw invalidDocument('The type of a document must be "doc"');
  return root;
}

export function readNode(value: unknown): DocumentNode {
  if (!isRecord(value) || typeof value.type !== 'string') {
    throw invalidDocument('Every node must be an object with a type');
  }
  const { type, attrs, marks = [], content = [] } = value;
  // A mention has its label in an attribute, because the editor cannot change it.
  const label = type === 'mention' && isRecord(attrs) ? textOf(attrs.label) : '';
  const { text = label } = value;
  if (!Array.isArray(content)) throw invalidDocument('The content of a node must be a list');
  if (!Array.isArray(marks)) throw invalidDocument('The marks of a node must be a list');
  if (type === 'text' && typeof value.text !== 'string') {
    throw invalidDocument('A text node must have a text');
  }
  return {
    type,
    text: typeof text === 'string' ? text : '',
    attrs: isRecord(attrs) ? attrs : {},
    marks,
    content,
  };
}

export function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** An uploaded file has no address that works outside of the page. */
function isUploaded({ type, attrs }: DocumentNode): boolean {
  if (type !== 'image' && type !== 'file') return false;
  return textOf(attrs.fileId) !== '' || textOf(attrs.uploadId) !== '';
}

function uploadedText({ type, attrs }: DocumentNode): string {
  const name = textOf(attrs.name) || textOf(attrs.alt);
  return `[${type} that is not in this export${name === '' ? '' : `: ${name}`}]`;
}

/** The text and the address of a block without content. */
function readLeaf({ type, attrs }: DocumentNode): { readonly label: string; readonly url: string } {
  switch (type) {
    case 'image':
      return { label: textOf(attrs.alt), url: textOf(attrs.src) };
    case 'file':
      return { label: textOf(attrs.name), url: textOf(attrs.url) };
    case 'video':
    case 'audio':
      return { label: textOf(attrs.caption), url: textOf(attrs.src) };
    case 'pdf':
      return { label: textOf(attrs.name), url: textOf(attrs.src) };
    case 'equation':
      return { label: textOf(attrs.expression), url: '' };
    default:
      return { label: textOf(attrs.title), url: textOf(attrs.url) };
  }
}

function plainSpans(text: string): readonly RichTextSpan[] {
  return text === '' ? [] : [{ text, ...PLAIN }];
}

function leafBlock(node: DocumentNode): MarkdownBlock {
  const { label, url } = readLeaf(node);
  const text = plainSpans(label);
  switch (node.type) {
    case 'childPage':
      return { type: 'child_page', text };
    case 'image':
    case 'file':
    case 'video':
    case 'audio':
    case 'pdf':
      return { type: node.type, text, url };
    case 'equation':
      return { type: 'equation', expression: label };
    case 'tableOfContents':
      return { type: 'table_of_contents' };
    case 'breadcrumb':
      return { type: 'breadcrumb' };
  }
  const description = plainSpans(textOf(node.attrs.description));
  const children: MarkdownBlock[] =
    description.length === 0 ? [] : [{ type: 'paragraph', text: description }];
  return { type: 'bookmark', text, url, children };
}

function count(unsupported: Counts, type: string): void {
  unsupported.set(type, (unsupported.get(type) ?? 0) + 1);
}

function isInlineType(type: string): boolean {
  return type === 'text' || type === 'hardBreak';
}

export function hasInlineNode(nodes: readonly unknown[]): boolean {
  return nodes.some((node) => isInlineType(readNode(node).type));
}

/** An unknown node is inline when it has a text itself or stands next to text without blocks. */
export function isInline({ type, text, content }: DocumentNode, nextToText: boolean): boolean {
  if (isInlineType(type)) return true;
  if (KNOWN_BLOCKS.has(type)) return false;
  return text !== '' || (nextToText && !content.some((node) => isKnownBlock(readNode(node))));
}

export function isKnownBlock({ type }: DocumentNode): boolean {
  return KNOWN_BLOCKS.has(type);
}

function headingType(level: unknown): 'heading1' | 'heading2' | 'heading3' | 'heading4' {
  if (typeof level !== 'number' || !(level >= 2)) return 'heading1';
  if (level >= 4) return 'heading4';
  return level >= 3 ? 'heading3' : 'heading2';
}

export function readMark(value: unknown): {
  readonly type: string;
  readonly attrs?: unknown;
} {
  if (!isRecord(value) || typeof value.type !== 'string') {
    throw invalidDocument('Every mark must be an object with a type');
  }
  return { type: value.type, attrs: value.attrs };
}

function readFormat({ marks }: DocumentNode, outer: Format, unsupported: Counts): Format {
  let { annotations, link } = outer;
  for (const value of marks) {
    const mark = readMark(value);
    const annotation = ANNOTATION_MARKS.get(mark.type);
    const href = mark.type === 'link' && isRecord(mark.attrs) ? mark.attrs.href : undefined;
    if (annotation !== undefined) {
      annotations = { ...annotations, ...annotation };
    } else if (mark.type === 'color' && isRecord(mark.attrs) && isInlineColor(mark.attrs.color)) {
      annotations = { ...annotations, color: mark.attrs.color };
    } else if (typeof href === 'string' && isSafeLink(href)) {
      link = href;
    } else {
      count(unsupported, mark.type);
    }
  }
  return { annotations, link };
}

function splitFirstParagraph(
  content: readonly unknown[],
  format: Format,
  unsupported: Counts,
): { readonly text: readonly RichTextSpan[]; readonly rest: readonly unknown[] } {
  const first = content.length === 0 ? null : readNode(content[0]);
  if (first?.type !== 'paragraph') return { text: [], rest: content };
  const text = readText(first.content, readFormat(first, format, unsupported), unsupported);
  return { text, rest: content.slice(1) };
}

function readCell(value: unknown, format: Format, unsupported: Counts): readonly RichTextSpan[] {
  const cell = readNode(value);
  if (cell.type !== 'tableCell' && cell.type !== 'tableHeader') {
    return readLines([cell], format, false, unsupported);
  }
  const { content } = cell;
  const cellFormat = readFormat(cell, format, unsupported);
  return readLines(content, cellFormat, hasInlineNode(content), unsupported);
}

/** Reads the content of one paragraph. */
function readText(
  nodes: readonly unknown[],
  format: Format,
  unsupported: Counts,
): readonly RichTextSpan[] {
  return readLines(nodes, format, true, unsupported);
}

/** Reads all text in the nodes, with a line break between the blocks that have text. */
function readLines(
  nodes: readonly unknown[],
  format: Format,
  inline: boolean,
  unsupported: Counts,
): readonly RichTextSpan[] {
  const lines: TextLines = { spans: [], line: 'none' };
  const stack: TextFrame[] = [{ nodes, next: 0, format, inline, endsLine: false }];

  for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
    if (frame.next >= frame.nodes.length) {
      if (frame.endsLine) endLine(lines);
      stack.pop();
      continue;
    }
    const node = readNode(frame.nodes[frame.next]);
    frame.next += 1;

    const { type, content } = node;
    const nodeFormat = readFormat(node, frame.format, unsupported);
    if (type !== 'paragraph' && !isInlineType(type)) count(unsupported, type);

    const endsLine = !isInlineType(type) && (isKnownBlock(node) || !frame.inline);
    if (endsLine) endLine(lines);
    if (TEXT_BLOCKS.has(type)) startLine(lines);
    if (LEAF_BLOCKS.has(type)) {
      const { label, url } = isUploaded(node)
        ? { label: uploadedText(node), url: '' }
        : readLeaf(node);
      const link = isSafeLink(url) ? url : nodeFormat.link;
      appendText(lines, label === '' ? url : label, { ...nodeFormat, link });
    } else if (!isKnownBlock(node)) {
      appendText(lines, type === 'hardBreak' ? '\n' : node.text, nodeFormat);
    }

    const nestedInline = !endsLine || TEXT_BLOCKS.has(type) || hasInlineNode(content);
    stack.push({ nodes: content, next: 0, format: nodeFormat, inline: nestedInline, endsLine });
  }

  return lines.spans;
}

function endLine(lines: TextLines): void {
  if (lines.line === 'open') lines.line = 'closed';
}

function startLine(lines: TextLines): void {
  const isNext = lines.line === 'closed';
  lines.line = 'open';
  if (isNext) appendText(lines, '\n', PLAIN);
}

/** Neighboring text with the same format becomes one span. */
function appendText(lines: TextLines, text: string, { annotations, link }: Format): void {
  if (text === '') return;
  if (lines.line !== 'open') startLine(lines);
  const last = lines.spans.at(-1);
  if (last !== undefined && last.link === link && sameAnnotations(last.annotations, annotations)) {
    last.text += text;
  } else {
    lines.spans.push({ text, annotations: { ...annotations }, link });
  }
}
