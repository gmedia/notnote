import type { MarkdownBlock } from './blocks-markdown.js';
import {
  isBlankChar,
  readInline,
  readParagraph,
  runLength,
  trimBlankEnd,
  unescapeMarkdown,
} from './markdown-inline.js';

type OpenBlock = { -readonly [Key in keyof MarkdownBlock]: MarkdownBlock[Key] };

/** A quote or a list item that the next line can continue. */
interface Container {
  readonly block: OpenBlock;
  readonly children: MarkdownBlock[];
  /** The columns before the content of a list item, or null for a quote. */
  readonly indent: number | null;
  /** The number of the line with the marker. */
  readonly line: number;
  isEmpty: boolean;
}

/** The block that takes the next lines as text. */
type Leaf =
  | { readonly kind: 'paragraph'; readonly lines: string[]; readonly line: number }
  | { readonly kind: 'indented'; readonly lines: string[] }
  | {
      readonly kind: 'fence';
      readonly lines: string[];
      readonly marker: string;
      readonly indent: number;
      readonly language: string;
    }
  | { readonly kind: 'equation'; readonly lines: string[] }
  | { readonly kind: 'table'; readonly rows: MarkdownBlock[] };

interface ListMarker {
  readonly length: number;
  readonly ordered: boolean;
  /** Whether a list can start with it directly below a paragraph. */
  readonly interrupts: boolean;
}

const MAX_DEPTH = 100;
const CODE_INDENT = 4;
const HEADINGS = ['heading1', 'heading2', 'heading3', 'heading4'] as const;
const DELIMITER_CELL = /^:?-+:?$/;
const TASK_MARKER = /^\[[ xX]\](?=[ \t\n]|$)/;

/**
 * Reads CommonMark with the tables and task lists of GitHub as blocks. It never throws.
 *
 * What it does not know stays as text: raw HTML, reference links, footnotes, headings that are
 * underlined, and quotes and lists deeper than 100 levels. An image between other text becomes a
 * link. A link that is not allowed leaves its text, and the title of a link is left out.
 *
 * `markdownToBlocks(blocksToMarkdown(blocks).markdown)` returns the same blocks, except for what
 * `blocksToMarkdown` cannot write or has to change:
 * - `toggle` becomes `bulleted_list_item`, `callout` becomes `quote`, and `bookmark`, `embed`,
 *   `link_preview`, `video`, `audio`, `file` and `pdf` become a paragraph with a link. A
 *   `table_row` alone becomes a `table`. The other types without Markdown become a comment.
 * - An empty paragraph disappears, and the children of a block that is not a list item or a quote
 *   follow it.
 * - Underline and color, formatting of spaces and of line breaks, formatting in `code`, and bold,
 *   italic and strikethrough that start or end with a space, or with punctuation next to a letter
 *   outside. The marks of `code` and of strikethrough inside bold or italic are punctuation too.
 * - Three texts in bold, italic or both directly after each other: `***a*b*c***` is ambiguous.
 * - Spaces at the end of a line, `\r`, neighboring spans with the same format, a URL that needs
 *   encoding, a link in the caption of an image, and an image without a safe URL.
 * - In a table, a header with fewer cells than another row, a row without cells, and code with `\|`.
 * - In an `equation`, empty lines, spaces around a line, `$$`, `<` before a letter, and a line that
 *   starts like another block. In a `language`, backticks, line breaks and spaces around it.
 * - Everything deeper than 100 levels.
 */
export function markdownToBlocks(markdown: string): MarkdownBlock[] {
  const reader = new BlockReader();
  for (const line of markdown.split(/\r\n|\r|\n/)) reader.readLine(line);
  return reader.finish();
}

/** A position in a line. A tab goes to the next multiple of four columns. */
class LineCursor {
  private offset = 0;
  private column = 0;
  /** The columns that are left of a tab that is only partly used. */
  private tabRest = 0;
  private contentOffset = 0;
  private contentColumn = 0;
  private breakFailures: Map<string, number> | null = null;

  constructor(private readonly text: string) {
    this.findContent();
  }

  /** The columns of white space before the content. */
  get indent(): number {
    return this.contentColumn - this.column;
  }

  get isBlank(): boolean {
    return this.contentOffset === this.text.length;
  }

  /** The line without its indentation. */
  get content(): string {
    return this.text.slice(this.contentOffset);
  }

  get rest(): string {
    if (this.tabRest === 0) return this.text.slice(this.offset);
    return ' '.repeat(this.tabRest) + this.text.slice(this.offset + 1);
  }

  /** Passes white space. */
  advance(columns: number): void {
    let left = Math.min(columns, this.indent);
    while (left > 0) {
      const isTab = this.text.charAt(this.offset) === '\t';
      const width = this.tabRest > 0 ? this.tabRest : isTab ? 4 - (this.column % 4) : 1;
      const used = Math.min(width, left);
      this.tabRest = width - used;
      this.column += used;
      left -= used;
      if (this.tabRest === 0) this.offset += 1;
    }
  }

  /** Passes the indentation and the marker after it. */
  passMarker(length: number): void {
    this.offset = this.contentOffset + length;
    this.column = this.contentColumn + length;
    this.tabRest = 0;
    this.findContent();
  }

  /** Whether the content is a thematic break. Remembers a failure, so a line is read once. */
  isBreak(): boolean {
    const marker = this.text.charAt(this.contentOffset);
    if (marker !== '-' && marker !== '*' && marker !== '_') return false;
    if (this.contentOffset < (this.breakFailures?.get(marker) ?? 0)) return false;
    let count = 0;
    for (let index = this.contentOffset; index < this.text.length; index += 1) {
      const char = this.text.charAt(index);
      if (char === marker) {
        count += 1;
      } else if (!isBlankChar(char)) {
        this.breakFailures ??= new Map();
        this.breakFailures.set(marker, index);
        return false;
      }
    }
    return count >= 3;
  }

  private findContent(): void {
    this.contentOffset = this.offset;
    this.contentColumn = this.column;
    for (;;) {
      const char = this.text.charAt(this.contentOffset);
      if (!isBlankChar(char)) return;
      this.contentColumn += char === '\t' ? 4 - (this.contentColumn % 4) : 1;
      this.contentOffset += 1;
    }
  }
}

class BlockReader {
  private readonly blocks: MarkdownBlock[] = [];
  private readonly containers: Container[] = [];
  /** The places of the quotes in `containers`. */
  private readonly quotes: number[] = [];
  private leaf: Leaf | null = null;
  private line = 0;

  finish(): MarkdownBlock[] {
    this.closeLeaf();
    return this.blocks;
  }

  readLine(text: string): void {
    this.line += 1;
    const cursor = new LineCursor(text);
    const depth = this.findDepth(cursor);
    const isInside = depth === this.containers.length;
    if (isInside && this.continueLeaf(cursor)) return;

    const paragraph = this.leaf?.kind === 'paragraph' ? this.leaf : null;
    let startsBlock = false;
    while (!cursor.isBlank && cursor.indent < CODE_INDENT) {
      const isBelowText = isInside && !startsBlock && paragraph !== null;
      const container = this.readContainer(cursor, isBelowText);
      if (container === null) break;
      if (!startsBlock) this.closeTo(depth);
      startsBlock = true;
      this.add(container.block);
      if (container.indent === null) this.quotes.push(this.containers.length);
      this.containers.push(container);
    }

    const leaf = cursor.isBlank || cursor.indent >= CODE_INDENT ? null : readLeafStart(cursor);
    if (leaf !== null) {
      if (!startsBlock) this.closeTo(depth);
      if ('type' in leaf) this.add(leaf);
      else this.open(leaf);
      return;
    }
    if (cursor.isBlank) {
      if (!startsBlock) this.closeTo(depth);
      return;
    }
    if (paragraph !== null && !startsBlock) {
      // A line without the markers of the quotes and lists around it still continues the text.
      if (!isInside || !this.startTable(paragraph, cursor.content)) {
        paragraph.lines.push(cursor.content);
      }
      return;
    }
    if (isInside && !startsBlock && this.leaf?.kind === 'table') {
      this.leaf.rows.push(readRow(splitRow(cursor.content)));
      return;
    }
    if (!startsBlock) this.closeTo(depth);
    if (cursor.indent >= CODE_INDENT) {
      cursor.advance(CODE_INDENT);
      this.open({ kind: 'indented', lines: [cursor.rest] });
    } else {
      this.open({ kind: 'paragraph', lines: [cursor.content], line: this.line });
    }
  }

  /** Returns how many of the open quotes and list items the line continues. */
  private findDepth(cursor: LineCursor): number {
    let depth = 0;
    let quotes = 0;
    while (depth < this.containers.length) {
      if (cursor.isBlank && cursor.indent === 0) {
        // Only a quote or an empty item ends at a blank line, so the other items need no check.
        const last = this.containers.length - 1;
        return this.quotes[quotes] ?? (this.containers[last]?.isEmpty === true ? last : last + 1);
      }
      if (!this.continues(depth, cursor)) break;
      if (this.quotes[quotes] === depth) quotes += 1;
      depth += 1;
    }
    return depth;
  }

  private continues(depth: number, cursor: LineCursor): boolean {
    const container = this.containers[depth];
    if (container === undefined) return false;
    if (container.indent === null) {
      if (cursor.indent >= CODE_INDENT || !cursor.content.startsWith('>')) return false;
      cursor.passMarker(1);
      cursor.advance(1);
      return true;
    }
    if (cursor.indent < container.indent && !cursor.isBlank) return false;
    if (cursor.isBlank && container.isEmpty) return false;
    cursor.advance(container.indent);
    return true;
  }

  /** Returns true when the line belongs to a block that has no Markdown in it. */
  private continueLeaf(cursor: LineCursor): boolean {
    const { leaf } = this;
    switch (leaf?.kind) {
      case 'fence':
        if (cursor.indent < CODE_INDENT && closesFence(cursor.content, leaf.marker)) {
          this.closeLeaf();
        } else {
          cursor.advance(leaf.indent);
          leaf.lines.push(cursor.rest);
        }
        return true;
      case 'equation': {
        const line = trimBlankEnd(cursor.rest);
        if (!line.endsWith('$$')) {
          leaf.lines.push(cursor.rest);
          return true;
        }
        const last = trimBlankEnd(line.slice(0, -2));
        if (last !== '') leaf.lines.push(last);
        this.closeLeaf();
        return true;
      }
      case 'indented':
        if (!cursor.isBlank && cursor.indent < CODE_INDENT) return false;
        cursor.advance(CODE_INDENT);
        leaf.lines.push(cursor.rest);
        return true;
      default:
        return false;
    }
  }

  private readContainer(cursor: LineCursor, isBelowText: boolean): Container | null {
    if (this.containers.length >= MAX_DEPTH) return null;
    const { content, indent } = cursor;
    const children: MarkdownBlock[] = [];
    const container = { children, line: this.line, isEmpty: true };
    if (content.startsWith('>')) {
      cursor.passMarker(1);
      cursor.advance(1);
      return { block: { type: 'quote', text: [], children }, indent: null, ...container };
    }

    const marker = cursor.isBreak() ? null : readListMarker(content);
    if (marker === null || (isBelowText && !marker.interrupts)) return null;
    cursor.passMarker(marker.length);
    const hasPadding = !cursor.isBlank && cursor.indent <= CODE_INDENT;
    const padding = hasPadding ? cursor.indent : 1;
    cursor.advance(padding);
    const type = marker.ordered ? 'numbered_list_item' : 'bulleted_list_item';
    const block: OpenBlock = { type, text: [], children };
    return { block, indent: indent + marker.length + padding, ...container };
  }

  /** The last line of the text is the header when this line has a delimiter for each cell. */
  private startTable(paragraph: Leaf & { kind: 'paragraph' }, line: string): boolean {
    if (!line.includes('|')) return false;
    const delimiters = splitRow(line);
    if (!delimiters.every((cell) => DELIMITER_CELL.test(cell))) return false;
    const header = splitRow(paragraph.lines.at(-1) ?? '');
    if (header.length !== delimiters.length) return false;
    paragraph.lines.pop();
    this.closeLeaf();
    const rows = [readRow(header)];
    this.add({ type: 'table', children: rows });
    this.leaf = { kind: 'table', rows };
    return true;
  }

  private add(block: MarkdownBlock): void {
    const container = this.containers.at(-1);
    if (container !== undefined) container.isEmpty = false;
    (container?.children ?? this.blocks).push(block);
  }

  private open(leaf: Leaf): void {
    const container = this.containers.at(-1);
    if (container !== undefined) container.isEmpty = false;
    this.leaf = leaf;
  }

  private closeTo(depth: number): void {
    this.closeLeaf();
    this.containers.length = depth;
    while ((this.quotes.at(-1) ?? -1) >= depth) this.quotes.pop();
  }

  private closeLeaf(): void {
    const { leaf } = this;
    this.leaf = null;
    switch (leaf?.kind) {
      case 'paragraph':
        this.addParagraph(trimBlankEnd(leaf.lines.join('\n')), leaf.line);
        break;
      case 'indented': {
        let end = leaf.lines.length;
        while (end > 0 && trimBlankEnd(leaf.lines[end - 1] ?? '') === '') end -= 1;
        this.add(codeBlock(leaf.lines.slice(0, end), ''));
        break;
      }
      case 'fence':
        this.add(codeBlock(leaf.lines, leaf.language));
        break;
      case 'equation':
        this.add({ type: 'equation', expression: leaf.lines.join('\n') });
    }
  }

  private addParagraph(source: string, line: number): void {
    const container = this.containers.at(-1);
    // Text below the line of the marker is a block of its own.
    const isFirst = container?.line === line && container.children.length === 0;
    let markdown = source;
    if (isFirst && container.indent !== null && TASK_MARKER.test(source)) {
      container.block.type = 'task';
      container.block.checked = source.charAt(1) !== ' ';
      markdown = source.slice(3).replace(/^[ \t\n]+/, '');
    }
    if (markdown === '') return;

    const text = readParagraph(markdown);
    if ('url' in text) this.add({ type: 'image', text: text.caption, url: text.url });
    else if (isFirst) container.block.text = text;
    else this.add({ type: 'paragraph', text });
  }
}

function codeBlock(lines: readonly string[], language: string): MarkdownBlock {
  const code = lines.join('\n');
  const text = code === '' ? [] : [{ text: code, annotations: PLAIN, link: null }];
  return { type: 'code', text, ...(language === '' ? {} : { language }) };
}

const PLAIN = {
  bold: false,
  italic: false,
  strikethrough: false,
  underline: false,
  code: false,
  color: 'default',
};

function readListMarker(content: string): ListMarker | null {
  let length = 0;
  while (length < 9 && content.charAt(length) >= '0' && content.charAt(length) <= '9') length += 1;
  const ordered = length > 0;
  const mark = content.charAt(length);
  if (ordered ? mark !== '.' && mark !== ')' : mark !== '-' && mark !== '*' && mark !== '+') {
    return null;
  }
  length += 1;
  const next = content.charAt(length);
  if (next !== '' && !isBlankChar(next)) return null;
  const isOne = !ordered || Number(content.slice(0, length - 1)) === 1;
  return { length, ordered, interrupts: isOne && trimBlankEnd(content).length > length };
}

/** Returns a whole block, or a leaf that the next lines belong to. */
function readLeafStart(cursor: LineCursor): MarkdownBlock | Leaf | null {
  const { content, indent } = cursor;
  const char = content.charAt(0);
  if (cursor.isBreak()) return { type: 'divider' };
  if (char === '#') return readHeading(content);
  if (char === '$') return readEquation(trimBlankEnd(content));
  if (char !== '`' && char !== '~') return null;
  const length = runLength(content, 0);
  const info = content.slice(length);
  if (length < 3 || (char === '`' && info.includes('`'))) return null;
  const language = unescapeMarkdown(info.trim());
  return { kind: 'fence', lines: [], marker: content.slice(0, length), indent, language };
}

function readHeading(content: string): MarkdownBlock | null {
  const level = runLength(content, 0);
  const next = content.charAt(level);
  if (level > 6 || (next !== '' && !isBlankChar(next))) return null;
  let text = trimBlankEnd(content.slice(level));
  let end = text.length;
  while (text.charAt(end - 1) === '#') end -= 1;
  if (isBlankChar(text.charAt(end - 1))) text = trimBlankEnd(text.slice(0, end));
  let start = 0;
  while (isBlankChar(text.charAt(start))) start += 1;
  return { type: HEADINGS[level - 1] ?? 'heading4', text: readInline(text.slice(start)) };
}

function readEquation(content: string): MarkdownBlock | Leaf | null {
  if (content === '$$') return { kind: 'equation', lines: [] };
  if (!content.startsWith('$$') || content.indexOf('$$', 2) !== content.length - 2) return null;
  const expression = content.slice(2, -2).trim();
  return expression === '' ? null : { type: 'equation', expression };
}

function closesFence(content: string, marker: string): boolean {
  if (!content.startsWith(marker)) return false;
  return trimBlankEnd(content).length === runLength(content, 0);
}

function trimBlank(text: string): string {
  let start = 0;
  while (isBlankChar(text.charAt(start))) start += 1;
  return trimBlankEnd(text.slice(start));
}

/** Splits at each `|` without a backslash. The backslash before a `|` belongs to the table. */
function splitRow(line: string): string[] {
  const row = trimBlank(line);
  const cells: string[] = [];
  let cell = '';
  let start = row.startsWith('|') ? 1 : 0;
  for (let index = start; index < row.length; index += 1) {
    const char = row.charAt(index);
    if (char === '\\') {
      if (row.charAt(index + 1) === '|') {
        cell += row.slice(start, index);
        start = index + 1;
      }
      index += 1;
    } else if (char === '|') {
      cells.push(trimBlank(cell + row.slice(start, index)));
      cell = '';
      start = index + 1;
    }
  }
  const last = trimBlank(cell + row.slice(start));
  if (last !== '' || cells.length === 0) cells.push(last);
  return cells;
}

function readRow(cells: readonly string[]): MarkdownBlock {
  return { type: 'table_row', cells: cells.map(readInline) };
}
