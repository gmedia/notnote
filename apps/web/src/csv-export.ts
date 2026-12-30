import { renderCellValue } from './database-client.js';
import type { DatabaseRowDto } from './database-client.js';

/** Without this mark, spreadsheet programs guess the encoding and show broken accents and emoji. */
export const CSV_BYTE_ORDER_MARK = '\uFEFF';

const LINE_END = '\r\n';
const FORMULA_STARTS: ReadonlySet<string> = new Set(['=', '+', '-', '@', '\t', '\r']);
const QUOTED_CHARACTERS = [',', '"', '\r', '\n'] as const;
const MAX_FILE_NAME_LENGTH = 100;
const DEFAULT_FILE_NAME = 'database';
const UNSAFE_FILE_NAME_CHARACTERS = /[<>:"/\\|?*\p{Cc}\p{Bidi_Control}]/gu;

/**
 * Spreadsheet programs run a cell that starts with one of these characters as a formula, so text
 * that somebody typed into a row could read other cells or open links on the computer of whoever
 * opens the file. A leading apostrophe makes the cell plain text. Quotes do not help, because they
 * are removed before the cell is read.
 */
function guardFormula(text: string): string {
  return FORMULA_STARTS.has(text.charAt(0)) ? `'${text}` : text;
}

function csvField(text: string): string {
  if (!QUOTED_CHARACTERS.some((character) => text.includes(character))) return text;
  return `"${text.replaceAll('"', '""')}"`;
}

function csvCell(value: unknown): string {
  const text = renderCellValue(value);
  return csvField(typeof value === 'number' ? text : guardFormula(text));
}

/** The content of a CSV file (RFC 4180): a header with the column names, then one line per row. */
export function buildCsv(
  columns: readonly string[],
  rows: readonly Pick<DatabaseRowDto, 'values'>[],
): string {
  const lines = [columns, ...rows.map((row) => columns.map((name) => row.values[name]))];
  return CSV_BYTE_ORDER_MARK + lines.map((line) => line.map(csvCell).join(',') + LINE_END).join('');
}

/** Windows drops dots and spaces at the end of a name, and a leading dot hides a file elsewhere. */
function trimDotsAndSpaces(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && ' .'.includes(text.charAt(start))) start += 1;
  while (end > start && ' .'.includes(text.charAt(end - 1))) end -= 1;
  return text.slice(start, end);
}

/** Makes a title safe as a file name. `fallback` replaces a title of which nothing is left. */
export function downloadFileName(title: string, fallback: string, extension: string): string {
  const safe = trimDotsAndSpaces(title.replace(UNSAFE_FILE_NAME_CHARACTERS, '_'));
  let name = '';
  for (const character of safe) {
    if (name.length + character.length > MAX_FILE_NAME_LENGTH) break;
    name += character;
  }
  name = trimDotsAndSpaces(name);
  return `${name === '' ? fallback : name}.${extension}`;
}

export function csvFileName(title: string): string {
  return downloadFileName(title, DEFAULT_FILE_NAME, 'csv');
}
