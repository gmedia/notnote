import type { JSONContent } from '@tiptap/core';
import { readLanguage } from './code-languages.js';
import { imageUrl } from './links.js';
import { splitIcon } from './emoji.js';
import { parseInlineMarkdown } from './markdown-inline.js';
import {
  FENCE,
  HEADING,
  IMAGE,
  INDENTED,
  ITEM,
  QUOTE,
  RULE,
  TABLE_RULE,
  TASK,
} from './markdown-syntax.js';

const MAX_DEPTH = 20;

type Lines = readonly string[];
interface Read {
  readonly nodes: readonly JSONContent[];
  /** The first line after what was read. */
  readonly next: number;
}
type Reader = (lines: Lines, start: number, depth: number) => Read | null;

const isBlank = (line: string | undefined): boolean => line === undefined || line.trim() === '';
const indentOf = (line: string): number => line.length - line.trimStart().length;

function paragraph(text: string): JSONContent {
  return { type: 'paragraph', content: parseInlineMarkdown(text) };
}

const readFence: Reader = (lines, start) => {
  const [, indent = '', fence, info = ''] = FENCE.exec(lines[start] ?? '') ?? [];
  if (fence === undefined) return null;
  const code: string[] = [];
  let next = start + 1;
  for (; next < lines.length; next += 1) {
    const line = lines[next] ?? '';
    const closing = FENCE.exec(line);
    if (closing?.[2]?.startsWith(fence) === true && closing[3] === '') break;
    code.push(line.slice(Math.min(indentOf(line), indent.length)));
  }
  return { nodes: [codeBlock(code, info.split(/\s/)[0])], next: next + 1 };
};

function codeBlock(lines: Lines, language?: string): JSONContent {
  const text = lines.join('\n');
  const content = text === '' ? [] : [{ type: 'text', text }];
  return { type: 'codeBlock', attrs: { language: readLanguage(language) }, content };
}

const readIndentedCode: Reader = (lines, start) => {
  let next = start;
  while (next < lines.length && (INDENTED.test(lines[next] ?? '') || isBlank(lines[next])))
    next += 1;
  while (isBlank(lines[next - 1]) && next > start) next -= 1;
  if (next === start) return null;
  return { nodes: [codeBlock(lines.slice(start, next).map((line) => line.slice(4)))], next };
};

const readHeading: Reader = (lines, start) => {
  const [, marker, text = ''] = HEADING.exec(lines[start] ?? '') ?? [];
  if (marker === undefined) return null;
  const node = { ...paragraph(text), type: 'heading', attrs: { level: marker.length } };
  return { nodes: [node], next: start + 1 };
};

const readRule: Reader = (lines, start) =>
  RULE.test(lines[start] ?? '') ? { nodes: [{ type: 'horizontalRule' }], next: start + 1 } : null;

const readQuote: Reader = (lines, start, depth) => {
  const inner: string[] = [];
  let next = start;
  for (let match = QUOTE.exec(lines[next] ?? ''); match !== null;) {
    inner.push(match[1] ?? '');
    next += 1;
    match = QUOTE.exec(lines[next] ?? '');
  }
  if (next === start) return null;
  return { nodes: [{ type: 'blockquote', content: orEmpty(readBlocks(inner, depth + 1)) }], next };
};

/** Notion writes a callout as an `aside` with the icon in front of the text. */
const readCallout: Reader = (lines, start, depth) => {
  if (lines[start]?.trim() !== '<aside>') return null;
  const end = lines.findIndex((line, index) => index > start && line.trim() === '</aside>');
  if (end === -1) return null;
  const { icon, rest } = splitIcon(lines.slice(start + 1, end).join('\n'));
  const attrs = icon === null ? {} : { icon };
  const content = orEmpty(readBlocks(rest.split('\n'), depth + 1));
  return { nodes: [{ type: 'callout', attrs, content }], next: end + 1 };
};

const readImage: Reader = (lines, start) => {
  const [, alt = '', address] = IMAGE.exec(lines[start] ?? '') ?? [];
  const src = imageUrl(address);
  if (src === null) return null;
  const attrs = { src, alt: alt === '' ? null : alt };
  return { nodes: [{ type: 'image', attrs }], next: start + 1 };
};

function splitRow(line: string): string[] {
  const cells =
    line
      .trim()
      .replace(/^\|/, '')
      .match(/(?:\\[^]|[^|\\])+|\|/g) ?? [];
  const row = [''];
  for (const part of cells) {
    if (part === '|') row.push('');
    else row[row.length - 1] = part;
  }
  if (row.length > 1 && row.at(-1)?.trim() === '') row.pop();
  return row.map((cell) => cell.trim().replaceAll('\\|', '|'));
}

const readTable: Reader = (lines, start) => {
  const header = lines[start] ?? '';
  const rule = lines[start + 1] ?? '';
  if (!header.includes('|') || !rule.includes('|') || !TABLE_RULE.test(rule)) return null;
  const rows = [splitRow(header)];
  let next = start + 2;
  for (; !isBlank(lines[next]) && lines[next]?.includes('|') === true; next += 1) {
    rows.push(splitRow(lines[next] ?? ''));
  }
  // A row with more cells than the header makes the table wider, so that no text is lost.
  const width = Math.max(...rows.map((row) => row.length));
  const content = rows.map((row, index) => ({
    type: 'tableRow',
    content: Array.from({ length: width }, (_, column) => ({
      type: index === 0 ? 'tableHeader' : 'tableCell',
      content: [paragraph(row[column] ?? '')],
    })),
  }));
  return { nodes: [{ type: 'table', content }], next };
};

interface Item {
  readonly list: 'bulletList' | 'orderedList' | 'taskList';
  readonly indent: number;
  /** Lines with at least this indent belong to the item. */
  readonly contentIndent: number;
  readonly start: number;
  readonly checked: boolean;
  readonly text: string;
}

function readItemStart(line: string | undefined): Item | null {
  if (line === undefined || RULE.test(line)) return null;
  const [, before, marker, gap = ' ', text = ''] = ITEM.exec(line) ?? [];
  if (before === undefined || marker === undefined) return null;
  const indent = before.length;
  const contentIndent = indent + marker.length + (gap.length > 4 ? 1 : gap.length);
  const position = { indent, contentIndent };
  if (/\d/.test(marker)) {
    return { ...position, list: 'orderedList', start: parseInt(marker, 10), checked: false, text };
  }
  const task = TASK.exec(text);
  if (task === null) return { ...position, list: 'bulletList', start: 1, checked: false, text };
  const checked = task[1] !== ' ';
  return { ...position, list: 'taskList', start: 1, checked, text: task[2] ?? '' };
}

/** Reads the lines below the start of an item that belong to it, without their indent. */
function readItemLines(lines: Lines, start: number, item: Item): { inner: string[]; next: number } {
  const inner = [item.text];
  let next = start + 1;
  for (; next < lines.length; next += 1) {
    const line = lines[next] ?? '';
    if (isBlank(line)) {
      const following = lines.slice(next).find((other) => !isBlank(other));
      if (following === undefined || indentOf(following) <= item.indent) break;
      inner.push('');
      continue;
    }
    const indent = indentOf(line);
    // Many editors indent a nested list by two spaces, also below a number.
    if (indent <= item.indent) break;
    inner.push(line.slice(Math.min(indent, item.contentIndent)));
  }
  return { inner, next };
}

const readList: Reader = (lines, start, depth) => {
  const first = readItemStart(lines[start]);
  if (first === null) return null;
  const items: JSONContent[] = [];
  let next = start;
  for (let item: Item | null = first; item !== null && item.list === first.list;) {
    const { inner, next: end } = readItemLines(lines, next, item);
    const blocks = readBlocks(inner, depth + 1);
    const content = blocks[0]?.type === 'paragraph' ? blocks : [{ type: 'paragraph' }, ...blocks];
    const isTask = item.list === 'taskList';
    items.push({
      type: isTask ? 'taskItem' : 'listItem',
      ...(isTask ? { attrs: { checked: item.checked } } : {}),
      content,
    });
    next = end;
    let following = end;
    while (following < lines.length && isBlank(lines[following])) following += 1;
    item = readItemStart(lines[following]);
    if (item !== null && item.list === first.list) next = following;
  }
  const attrs = first.list === 'orderedList' ? { attrs: { start: first.start } } : {};
  return { nodes: [{ type: first.list, ...attrs, content: items }], next };
};

const READERS: readonly Reader[] = [
  readFence,
  readHeading,
  readRule,
  readQuote,
  readCallout,
  readImage,
  readTable,
  readList,
];

const readParagraph = (lines: Lines, start: number): Read => {
  let text = '';
  let next = start;
  for (; !isBlank(lines[next]); next += 1) {
    const line = lines[next] ?? '';
    if (next > start) {
      const underline = /^ {0,3}(=+|-{2,})[ \t]*$/.exec(line)?.[1];
      if (underline !== undefined) {
        const level = underline.startsWith('=') ? 1 : 2;
        return {
          nodes: [{ ...paragraph(text), type: 'heading', attrs: { level } }],
          next: next + 1,
        };
      }
      if (READERS.some((read) => read(lines, next, MAX_DEPTH) !== null)) break;
      text += /( {2}|\\)$/.test(lines[next - 1] ?? '') ? '<br>' : ' ';
    }
    text += line.trim().replace(/\\$/, '');
  }
  return { nodes: [paragraph(text)], next };
};

function readBlocks(lines: Lines, depth: number): JSONContent[] {
  // Deeper than any real text. The rest stays as text instead of exhausting the stack.
  if (depth >= MAX_DEPTH) {
    return lines.filter((line) => !isBlank(line)).map((line) => paragraph(line.trim()));
  }
  const nodes: JSONContent[] = [];
  let index = 0;
  while (index < lines.length) {
    if (isBlank(lines[index])) {
      index += 1;
      continue;
    }
    let result: Read | null = null;
    const readers = INDENTED.test(lines[index] ?? '') ? [readIndentedCode] : READERS;
    for (const read of readers) {
      result = read(lines, index, depth);
      if (result !== null) break;
    }
    result ??= readParagraph(lines, index);
    nodes.push(...result.nodes);
    index = result.next;
  }
  return nodes;
}

function orEmpty(nodes: JSONContent[]): JSONContent[] {
  return nodes.length === 0 ? [{ type: 'paragraph' }] : nodes;
}

/** Reads Markdown as blocks of the editor. What it does not know stays as text. */
export function parseMarkdown(markdown: string): JSONContent[] {
  const lines = markdown.replace(/\r\n?/g, '\n').replaceAll('\t', '    ').split('\n');
  return readBlocks(lines, 0);
}
