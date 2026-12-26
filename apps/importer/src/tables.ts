import { findPages, openHtmlExport, reading } from './inspect.js';
import { folderOf, pageTitle } from './pages.js';

export interface TableCell {
  readonly text: string;
  readonly header: boolean;
  readonly colSpan: number;
  readonly rowSpan: number;
}

export interface ExportedTable {
  readonly id: string | null;
  readonly rows: readonly (readonly TableCell[])[];
}

export interface ExportedTablePage {
  readonly title: string;
  readonly id: string;
  readonly folder: string;
  readonly tables: readonly ExportedTable[];
}

export interface ExportTables {
  readonly pages: readonly ExportedTablePage[];
  readonly pagesRead: number;
}

interface MutableCell {
  text: string;
  header: boolean;
  colSpan: number;
  rowSpan: number;
}

interface MutableTable {
  id: string | null;
  rows: MutableCell[][];
}

interface ParsedTag {
  readonly name: string;
  readonly isStartTag: boolean;
  readonly selfClosing: boolean;
  readonly classValue: string | undefined;
  readonly idValue: string | undefined;
  readonly colSpanValue: string | undefined;
  readonly rowSpanValue: string | undefined;
  readonly end: number;
}

type ScanEvent =
  | { readonly kind: 'tag'; readonly start: number; readonly end: number; readonly tag: ParsedTag }
  | { readonly kind: 'skip'; readonly start: number; readonly end: number }
  | { readonly kind: 'end'; readonly start: number; readonly end: number };

interface CellState {
  readonly out: MutableCell;
  readonly parts: string[];
  done: boolean;
}

interface Frame {
  readonly name: string;
  readonly inPageBody: boolean;
  readonly excluded: boolean;
  readonly katexSkipped: boolean;
  readonly table: MutableTable | null;
  readonly row: MutableCell[] | null;
  readonly cell: CellState | null;
  readonly ownCell: CellState | null;
}

const TAG_START = /<\/?[a-z]/iy;
const TAG_NAME = /[^\t\n\f\r />]*/y;
const SPACES = /[\t\n\f\r ]*/y;
const ATTRIBUTE_GAP = /[\t\n\f\r /]*/y;
const ATTRIBUTE_NAME = /[^\t\n\f\r />][^\t\n\f\r />=]*/y;
const UNQUOTED_VALUE = /[^\t\n\f\r >]*/y;
const EMPTY_COMMENT = /<!---?>/y;
const COMMENT_END = /--!?>/g;
const DECLARATION_START = /<[!?]/y;
const CLASS_SEPARATOR = /[\t\n\f\r ]+/;
const SPAN_VALUE = /^\d+$/;
const LEADING_ASCII_SPACE = /^[\t\n\f\r ]+/;
const TRAILING_ASCII_SPACE = /[\t\n\f\r ]+$/;
const CRLF_OR_CR = /\r\n|\r/g;

const RAW_ENDS: ReadonlyMap<string, RegExp> = new Map(
  ['script', 'style', 'title', 'textarea'].map((name): [string, RegExp] => [
    name,
    new RegExp('</' + name + '(?=[\\t\\n\\f\\r />])', 'gi'),
  ]),
);

const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', '\u00a0'],
]);
const ENTITY = /&(?:#(\d+)|#[xX]([\da-fA-F]+)|(amp|lt|gt|quot|apos|nbsp));/g;
const REPLACEMENT = '\uFFFD';
const MAX_CODE_POINT = 0x10ffff;

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function matchAt(pattern: RegExp, text: string, index: number): string {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0] ?? '';
}

function decodeEntities(text: string): string {
  return text.replace(
    ENTITY,
    (entity: string, decimal?: string, hex?: string, name?: string): string => {
      if (name !== undefined) {
        return NAMED_ENTITIES.get(name) ?? entity;
      }
      const codePoint =
        decimal !== undefined ? Number.parseInt(decimal, 10) : Number.parseInt(hex ?? '', 16);
      if (
        codePoint === 0 ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
        codePoint > MAX_CODE_POINT
      ) {
        return REPLACEMENT;
      }
      return String.fromCodePoint(codePoint);
    },
  );
}

function classTokens(raw: string | undefined): string[] {
  return raw === undefined ? [] : decodeEntities(raw).split(CLASS_SEPARATOR);
}

function spanValue(raw: string | undefined): number {
  if (raw === undefined) {
    return 1;
  }
  const trimmed = decodeEntities(raw)
    .replace(LEADING_ASCII_SPACE, '')
    .replace(TRAILING_ASCII_SPACE, '');
  if (!SPAN_VALUE.test(trimmed)) {
    return 1;
  }
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 1 ? value : 1;
}

function textRun(raw: string): string {
  return decodeEntities(raw.replace(CRLF_OR_CR, '\n'));
}

function finalizeCell(state: CellState): void {
  if (!state.done) {
    state.out.text = state.parts
      .join('')
      .replace(LEADING_ASCII_SPACE, '')
      .replace(TRAILING_ASCII_SPACE, '');
    state.done = true;
  }
}

function readTag(html: string, start: number): ParsedTag | undefined {
  const isStartTag = html.charAt(start + 1) !== '/';
  const nameStart = start + (isStartTag ? 1 : 2);
  const name = matchAt(TAG_NAME, html, nameStart);
  let classValue: string | undefined;
  let idValue: string | undefined;
  let colSpanValue: string | undefined;
  let rowSpanValue: string | undefined;
  let position = nameStart + name.length;

  for (;;) {
    position += matchAt(ATTRIBUTE_GAP, html, position).length;
    if (position >= html.length) {
      return undefined;
    }
    if (html.charAt(position) === '>') {
      return {
        name: asciiLower(name),
        isStartTag,
        selfClosing: html.charAt(position - 1) === '/',
        classValue,
        idValue,
        colSpanValue,
        rowSpanValue,
        end: position + 1,
      };
    }

    const attribute = matchAt(ATTRIBUTE_NAME, html, position);
    if (attribute === '') {
      position += 1;
      continue;
    }
    position += attribute.length;
    position += matchAt(SPACES, html, position).length;

    let value = '';
    if (html.charAt(position) === '=') {
      position += 1;
      position += matchAt(SPACES, html, position).length;
      const quote = html.charAt(position);
      if (quote === '"' || quote === "'") {
        const valueEnd = html.indexOf(quote, position + 1);
        if (valueEnd === -1) {
          return undefined;
        }
        value = html.slice(position + 1, valueEnd);
        position = valueEnd + 1;
      } else {
        value = matchAt(UNQUOTED_VALUE, html, position);
        position += value.length;
      }
    }

    const key = asciiLower(attribute);
    if (key === 'class' && classValue === undefined) {
      classValue = value;
    } else if (key === 'id' && idValue === undefined) {
      idValue = value;
    } else if (key === 'colspan' && colSpanValue === undefined) {
      colSpanValue = value;
    } else if (key === 'rowspan' && rowSpanValue === undefined) {
      rowSpanValue = value;
    }
  }
}

function nextEvent(html: string, from: number): ScanEvent {
  let start = html.indexOf('<', from);
  while (start !== -1) {
    if (html.startsWith('<!--', start)) {
      const empty = matchAt(EMPTY_COMMENT, html, start);
      let end: number;
      if (empty === '') {
        COMMENT_END.lastIndex = start + 4;
        const match = COMMENT_END.exec(html);
        end = match === null ? html.length : match.index + match[0].length;
      } else {
        end = start + empty.length;
      }
      return { kind: 'skip', start, end };
    }

    if (matchAt(TAG_START, html, start) !== '') {
      const tag = readTag(html, start);
      if (tag === undefined) {
        return { kind: 'end', start, end: html.length };
      }
      if (tag.isStartTag && !tag.selfClosing) {
        const raw = RAW_ENDS.get(tag.name);
        if (raw !== undefined) {
          raw.lastIndex = tag.end;
          const match = raw.exec(html);
          let end = html.length;
          if (match !== null) {
            const gt = html.indexOf('>', match.index);
            end = gt === -1 ? html.length : gt + 1;
          }
          return { kind: 'skip', start, end };
        }
      }
      return { kind: 'tag', start, end: tag.end, tag };
    }

    if (matchAt(DECLARATION_START, html, start) !== '') {
      const gt = html.indexOf('>', start + 2);
      return {
        kind: 'skip',
        start,
        end: gt === -1 ? html.length : gt + 1,
      };
    }

    start = html.indexOf('<', start + 1);
  }
  return { kind: 'end', start: html.length, end: html.length };
}

function activeCell(stack: readonly Frame[]): CellState | null {
  const top = stack.at(-1);
  return top !== undefined && top.cell !== null && !top.katexSkipped ? top.cell : null;
}

export function findTables(html: string): ExportedTable[] {
  const tables: MutableTable[] = [];
  const stack: Frame[] = [];
  const indices = new Map<string, number[]>();
  let textStart = 0;
  let cursor = 0;

  while (cursor < html.length) {
    const ev = nextEvent(html, cursor);
    const targetCell = activeCell(stack);
    if (ev.start > textStart && targetCell !== null) {
      targetCell.parts.push(textRun(html.slice(textStart, ev.start)));
    }
    textStart = ev.end;
    cursor = ev.end;

    if (ev.kind === 'end') {
      break;
    }
    if (ev.kind === 'skip') {
      continue;
    }

    const t = ev.tag;
    if (!t.isStartTag) {
      const target = indices.get(t.name)?.at(-1);
      if (target !== undefined) {
        while (stack.length > target) {
          const removed = stack.pop();
          if (removed === undefined) {
            break;
          }
          const list = indices.get(removed.name);
          if (list !== undefined) {
            list.pop();
            if (list.length === 0) {
              indices.delete(removed.name);
            }
          }
          if (removed.ownCell !== null) {
            finalizeCell(removed.ownCell);
          }
        }
      }
      continue;
    }

    if (t.name === 'br') {
      if (targetCell !== null) {
        targetCell.parts.push('\n');
      }
      continue;
    }
    if (t.selfClosing || VOID_ELEMENTS.has(t.name)) {
      continue;
    }

    const parent = stack.at(-1);
    const tokens = classTokens(t.classValue);
    const katexSkipped = (parent?.katexSkipped ?? false) || tokens.includes('katex-html');
    const inPageBody = (parent?.inPageBody ?? false) || tokens.includes('page-body');
    const excluded =
      (parent?.excluded ?? false) ||
      tokens.includes('properties') ||
      tokens.includes('collection-content');

    let table = parent?.table ?? null;
    let row = parent?.row ?? null;
    let cell: CellState | null = parent?.cell ?? null;
    let ownCell: CellState | null = null;

    if (t.name === 'table') {
      if ((parent?.inPageBody ?? false) && !excluded && !katexSkipped) {
        const decodedId = t.idValue === undefined ? null : decodeEntities(t.idValue);
        table = { id: decodedId === '' ? null : decodedId, rows: [] };
        tables.push(table);
      } else {
        table = null;
      }
      row = null;
      cell = null;
    } else if (t.name === 'tr') {
      if (table !== null && !katexSkipped) {
        row = [];
        table.rows.push(row);
      } else {
        row = null;
      }
      cell = null;
    } else if (t.name === 'td' || t.name === 'th') {
      if (row !== null && !katexSkipped) {
        const out: MutableCell = {
          text: '',
          header: t.name === 'th',
          colSpan: spanValue(t.colSpanValue),
          rowSpan: spanValue(t.rowSpanValue),
        };
        row.push(out);
        cell = { out, parts: [], done: false };
        ownCell = cell;
      } else {
        cell = null;
      }
    }

    const frame: Frame = {
      name: t.name,
      inPageBody,
      excluded,
      katexSkipped,
      table,
      row,
      cell,
      ownCell,
    };
    const index = stack.length;
    stack.push(frame);
    const list = indices.get(t.name);
    if (list === undefined) {
      indices.set(t.name, [index]);
    } else {
      list.push(index);
    }
  }

  for (const frame of stack) {
    if (frame.ownCell !== null) {
      finalizeCell(frame.ownCell);
    }
  }

  return tables;
}

export function listTables(path: string): ExportTables {
  const files = findPages(openHtmlExport(path).counted);
  const pages: ExportedTablePage[] = [];
  for (const { file, name, id } of files) {
    const html = reading(file.name, file.readText);
    const tables = findTables(html);
    if (tables.length === 0) {
      continue;
    }
    pages.push({
      title: pageTitle(html, name),
      id,
      folder: folderOf(file),
      tables,
    });
  }
  return { pages, pagesRead: files.length };
}
