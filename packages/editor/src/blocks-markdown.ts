import type { BlockType, RichTextSpan } from '@notnote/shared';
import { richTextToMarkdown } from './index.js';

export interface MarkdownBlock {
  readonly type: BlockType;
  /** The caption for media, `bookmark`, `embed` and `link_preview`. */
  readonly text?: readonly RichTextSpan[];
  /** `task` */
  readonly checked?: boolean;
  /** `code` */
  readonly language?: string;
  /** `callout`: an emoji. It is written in front of the text. */
  readonly icon?: string;
  /** `equation` */
  readonly expression?: string;
  /** Media, `bookmark`, `embed` and `link_preview` */
  readonly url?: string;
  /** `table_row` */
  readonly cells?: readonly (readonly RichTextSpan[])[];
  readonly children?: readonly MarkdownBlock[];
}

export interface BlocksMarkdown {
  readonly markdown: string;
  /** How many blocks of each type are only a comment in `markdown`. */
  readonly unsupported: ReadonlyMap<string, number>;
}

/** The place that blocks are written to: the page, a list item or a quote. */
interface Container {
  readonly indent: string;
  readonly blankIndent: string;
  /** What the next block follows. A `marker` is a list item or a quote without text. */
  previous: 'nothing' | 'marker' | 'item_text' | 'block';
  /** The marker of the list that was written last, or empty after another block. */
  listMarker: string;
}

interface ListRun {
  readonly type: BlockType;
  readonly marker: string;
  count: number;
}

/** Blocks that are being written. A stack of these replaces recursion. */
interface Frame {
  readonly blocks: readonly MarkdownBlock[];
  readonly container: Container;
  next: number;
  list: ListRun | null;
}

const PLAIN: RichTextSpan['annotations'] = {
  bold: false,
  italic: false,
  strikethrough: false,
  underline: false,
  code: false,
  color: 'default',
};

const HEADING_MARKERS = { heading1: '#', heading2: '##', heading3: '###', heading4: '####' };

const ESCAPED_LINE_BREAK = '&#10;';

/**
 * Writes blocks as CommonMark with the tables and task lists of GitHub.
 *
 * The only raw HTML in the result is one comment for each block that Markdown cannot show, so
 * underline and color are left out. Children of a block that cannot contain others follow it.
 */
export function blocksToMarkdown(blocks: readonly MarkdownBlock[]): BlocksMarkdown {
  const unsupported = new Map<string, number>();
  if (blocks.length === 0) return { markdown: '', unsupported };

  const out: string[] = [];
  const page: Container = { indent: '', blankIndent: '', previous: 'nothing', listMarker: '' };
  const stack: Frame[] = [{ blocks, container: page, next: 0, list: null }];

  for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
    const block = frame.blocks[frame.next];
    if (block === undefined) {
      stack.pop();
      continue;
    }
    frame.next += 1;

    let { container } = frame;
    let children = block.children ?? [];
    if (isListItem(block.type)) {
      container = writeListItem(out, frame, block);
    } else {
      frame.list = null;
      if (block.type === 'quote' || block.type === 'callout') {
        container = writeQuote(out, container, block);
      } else {
        const isTable = block.type === 'table' || block.type === 'table_row';
        const table = isTable ? splitTable(block) : null;
        const lines = table === null ? leafLines(block) : tableLines(table.rows);
        if (table !== null) children = table.rest;
        if (lines === null) {
          unsupported.set(block.type, (unsupported.get(block.type) ?? 0) + 1);
          writeBlock(out, container, [`<!-- ${commentName(block.type)} -->`]);
        } else if (lines.length > 0) {
          writeBlock(out, container, lines);
        }
      }
    }
    if (children.length > 0) stack.push({ blocks: children, container, next: 0, list: null });
  }

  return { markdown: `${out.join('\n')}\n`, unsupported };
}

function isListItem(type: BlockType): boolean {
  return (
    type === 'bulleted_list_item' ||
    type === 'numbered_list_item' ||
    type === 'task' ||
    type === 'toggle'
  );
}

function writeLines(
  out: string[],
  container: Container,
  lines: readonly string[],
  tight: boolean,
): void {
  if (!tight && (container.previous === 'block' || container.previous === 'item_text')) {
    out.push(container.blankIndent);
  }
  for (const line of lines) {
    out.push(line === '' ? container.blankIndent : container.indent + line);
  }
  container.previous = 'block';
}

function writeBlock(out: string[], container: Container, lines: readonly string[]): void {
  writeLines(out, container, lines, false);
  container.listMarker = '';
}

/** Returns the container for the children. */
function writeListItem(out: string[], frame: Frame, block: MarkdownBlock): Container {
  const { container } = frame;
  const ordered = block.type === 'numbered_list_item';
  const startsList = frame.list?.type !== block.type;
  if (frame.list === null || startsList) {
    // Markdown joins neighboring lists that have the same marker.
    const [marker, other] = ordered ? ['.', ')'] : ['-', '*'];
    container.listMarker = container.listMarker === marker ? other : marker;
    frame.list = { type: block.type, marker: container.listMarker, count: 0 };
  }
  frame.list.count += 1;

  const bullet = ordered ? `${frame.list.count}${frame.list.marker}` : frame.list.marker;
  const [firstLine = '', ...otherLines] = textLines(block.text);
  const parts = block.type === 'task' ? [block.checked === true ? '[x]' : '[ ]'] : [];
  if (firstLine !== '') parts.push(firstLine);
  const isEmpty = parts.length === 0;

  const padding = ' '.repeat(bullet.length + 1);
  const lines = [[bullet, ...parts].join(' '), ...otherLines.map((line) => padding + line)];
  // An empty item directly below text would not start a list, and `-` would make it a heading.
  const tight = startsList ? container.previous === 'item_text' && !isEmpty : true;
  writeLines(out, container, lines, tight);

  return {
    indent: container.indent + padding,
    blankIndent: container.blankIndent,
    previous: isEmpty ? 'marker' : 'item_text',
    listMarker: '',
  };
}

/** Returns the container for the children. */
function writeQuote(out: string[], container: Container, block: MarkdownBlock): Container {
  const lines = textLines(calloutText(block));
  const isEmpty = lines.length === 0;
  writeBlock(out, container, isEmpty ? ['>'] : lines.map((line) => `> ${line}`));
  return {
    indent: `${container.indent}> `,
    blankIndent: `${container.indent}>`,
    previous: isEmpty ? 'marker' : 'block',
    listMarker: '',
  };
}

/** Returns null when Markdown has nothing to show for the block. */
function leafLines(block: MarkdownBlock): readonly string[] | null {
  switch (block.type) {
    case 'paragraph':
      return textLines(block.text);
    case 'heading1':
    case 'heading2':
    case 'heading3':
    case 'heading4':
      return [headingLine(HEADING_MARKERS[block.type], block.text)];
    case 'code':
      return codeLines(plainText(block.text), block.language ?? '');
    case 'equation':
      return equationLines(block.expression ?? plainText(block.text));
    case 'divider':
      return ['---'];
    case 'image':
    case 'bookmark':
    case 'embed':
    case 'link_preview':
    case 'video':
    case 'audio':
    case 'file':
    case 'pdf':
      return linkLines(block);
    default:
      return null;
  }
}

export function plainSpan(text: string, link: string | null = null): RichTextSpan {
  return { text, annotations: PLAIN, link };
}

export function plainText(spans: readonly RichTextSpan[] = []): string {
  return spans.map((span) => span.text).join('');
}

/** The text of a callout or quote with the icon in front, as Notion exports it. */
export function calloutText({ icon = '', text = [] }: MarkdownBlock): readonly RichTextSpan[] {
  if (icon === '') return text;
  return [plainSpan(text.length === 0 ? icon : `${icon} `), ...text];
}

function toLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

/** Splits at line breaks and removes the formatting that Markdown only has as HTML. */
function splitSpans(spans: readonly RichTextSpan[]): RichTextSpan[][] {
  let line: RichTextSpan[] = [];
  const lines = [line];
  let afterCarriageReturn = false;
  for (const { text, annotations, link } of spans) {
    if (text === '') continue;
    const isSplitBreak = afterCarriageReturn && text.startsWith('\n');
    afterCarriageReturn = text.endsWith('\r');
    const format = {
      annotations: { ...annotations, underline: false, color: 'default' },
      link: link === null ? null : encodeUrl(link),
    };
    for (const [index, part] of toLines(isSplitBreak ? text.slice(1) : text).entries()) {
      if (index > 0) {
        line = [];
        lines.push(line);
      }
      if (part !== '') line.push({ text: part, ...format });
    }
  }
  return lines;
}

/** A `!` directly before a link would turn the link into an image. */
function renderSpans(spans: readonly RichTextSpan[]): string {
  const groups: RichTextSpan[][] = [];
  for (const span of spans) {
    const group = groups.at(-1);
    if (group === undefined || (span.link !== null && group.at(-1)?.text.endsWith('!'))) {
      groups.push([span]);
    } else {
      group.push(span);
    }
  }
  const parts: string[] = [];
  for (const group of groups) {
    const part = richTextToMarkdown(group);
    const previous = parts.at(-1);
    if (previous?.endsWith('!') && part.startsWith('[')) {
      parts[parts.length - 1] = `${previous.slice(0, -1)}\\!`;
    }
    parts.push(part);
  }
  return parts.join('');
}

/** Escapes what `richTextToMarkdown` leaves at the start of a line. */
function renderLine(spans: readonly RichTextSpan[]): string {
  const line = trimBlankEnd(renderSpans(spans));
  if (line.startsWith(' ')) return `&#32;${line.slice(1)}`;
  if (line.startsWith('\t')) return `&#9;${line.slice(1)}`;
  return line.startsWith(':-') || line.startsWith('$$') ? `\\${line}` : line;
}

function trimBlankEnd(line: string): string {
  let end = line.length;
  while (end > 0 && isBlank(line.charAt(end - 1))) end -= 1;
  return line.slice(0, end);
}

function isBlank(char: string): boolean {
  return char === ' ' || char === '\t';
}

/** Returns no lines for text that is empty. */
function textLines(spans: readonly RichTextSpan[] = []): string[] {
  const lines = splitSpans(spans).map(renderLine);
  let end = lines.length;
  while (end > 0 && lines[end - 1] === '') end -= 1;
  // A backslash at the end of a block is not a line break.
  const breaksAtEnd = ESCAPED_LINE_BREAK.repeat(lines.length - Math.max(end, 1));
  if (end === 0) return breaksAtEnd === '' ? [] : [breaksAtEnd];
  return lines
    .slice(0, end)
    .map((line, index) => (index < end - 1 ? `${line}\\` : line + breaksAtEnd));
}

function singleLine(spans: readonly RichTextSpan[] = []): string {
  return splitSpans(spans).map(renderLine).join(ESCAPED_LINE_BREAK);
}

function headingLine(marker: string, spans: readonly RichTextSpan[] | undefined): string {
  const text = singleLine(spans);
  if (text === '') return marker;
  let end = text.length;
  while (end > 0 && text.charAt(end - 1) === '#') end -= 1;
  const hasClosingMarker = end < text.length && isBlank(text.charAt(end - 1));
  return `${marker} ${hasClosingMarker ? `${text.slice(0, end)}\\${text.slice(end)}` : text}`;
}

function codeLines(code: string, language: string): string[] {
  let longestRun = 0;
  let run = 0;
  for (let index = 0; index < code.length; index += 1) {
    run = code.charAt(index) === '`' ? run + 1 : 0;
    longestRun = Math.max(longestRun, run);
  }
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  const info = toLines(language)
    .join(' ')
    .replaceAll('`', '')
    .replaceAll('\\', '\\\\')
    .replaceAll('&', '\\&')
    .trim();
  return [fence + info, ...(code === '' ? [] : toLines(code)), fence];
}

/** Keeps the formula the same in LaTeX, but without a line that Markdown reads as another block. */
function equationLines(expression: string): string[] {
  const lines = toLines(expression)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const safe = line.replace(/<(?=[a-z/!?])/gi, '\\lt ').replace(/\$(?=\$)/g, '$ ');
      return /^(?:[-+*_#>=~`:]|\d+[.)]|\|[-:|\s]*$)/.test(safe) ? `{}${safe}` : safe;
    });
  return ['$$', ...lines, '$$'];
}

/** Browsers ignore these characters in a URL. */
function trimUrl(url: string): string {
  return url.replace(/[\t\r\n]/g, '').trim();
}

function encodeUrl(url: string): string {
  return trimUrl(url).replace(/[\s()<>|`"\u0000-\u001f\u007f]/g, (char) => {
    const code = char.charCodeAt(0);
    return code > 0x7f
      ? encodeURIComponent(char)
      : `%${code.toString(16).toUpperCase().padStart(2, '0')}`;
  });
}

function linkLines({ type, text = [], url = '' }: MarkdownBlock): string[] | null {
  const address = trimUrl(url);
  const link = richTextToMarkdown([plainSpan('x', encodeUrl(url))]);
  if (link !== 'x') {
    // A link cannot contain another link.
    const caption = singleLine(text.map((span) => ({ ...span, link: null })));
    const target = link.slice('[x]'.length);
    if (type === 'image') return [`![${caption}]${target}`];
    return [`[${caption === '' ? singleLine([plainSpan(address)]) : caption}]${target}`];
  }
  const caption = textLines(text);
  if (address === '') return caption.length === 0 ? null : caption;
  return textLines(
    caption.length === 0 ? [plainSpan(address)] : [...text, plainSpan(` (${address})`)],
  );
}

export interface TableParts {
  readonly rows: readonly MarkdownBlock[];
  /** Blocks that cannot be in a Markdown table. They follow it. */
  readonly rest: readonly MarkdownBlock[];
}

export function splitTable(block: MarkdownBlock): TableParts {
  if (block.type === 'table_row') return { rows: [block], rest: block.children ?? [] };
  const rows: MarkdownBlock[] = [];
  const rest: MarkdownBlock[] = [];
  for (const child of block.children ?? []) {
    if (child.type !== 'table_row') {
      rest.push(child);
      continue;
    }
    rows.push(child);
    for (const nested of child.children ?? []) rest.push(nested);
  }
  return { rows, rest };
}

/** The first row is the header, because a Markdown table must have one. */
function tableLines(rows: readonly MarkdownBlock[]): string[] | null {
  const [header, ...body] = rows.map((row) => (row.cells ?? []).map(cellText));
  if (header === undefined) return null;
  let width = header.length;
  for (const cells of body) width = Math.max(width, cells.length);
  if (width === 0) return null;
  while (header.length < width) header.push('');
  return [tableLine(header), tableLine(header.map(() => '---')), ...body.map(tableLine)];
}

function tableLine(cells: readonly string[]): string {
  return `| ${cells.join(' | ')} |`;
}

function cellText(spans: readonly RichTextSpan[]): string {
  const lines = splitSpans(spans).map((line) => {
    const code = line.map((span) => (span.annotations.code ? span.text : ' ')).join('');
    if (!code.includes('\\|')) return renderLine(line);
    // Parsers disagree about a backslash before `|` in code, so this text is not code in a table.
    return renderLine(
      line.map((span) => ({ ...span, annotations: { ...span.annotations, code: false } })),
    );
  });
  // A pair of a backslash and a character is already escaped.
  return lines
    .join(ESCAPED_LINE_BREAK)
    .replace(/\\[^]|\|/g, (match) => (match === '|' ? '\\|' : match));
}

/** Without `-` and `>` in the name, nothing can close the comment early. */
function commentName(type: string): string {
  return type.replace(/[^a-z0-9_]/gi, '_');
}
