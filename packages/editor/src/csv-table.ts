import { NotNoteError } from '@notnote/shared';

export const CSV_SEPARATORS = [',', ';', '\t'] as const;
export type CsvSeparator = (typeof CSV_SEPARATORS)[number];

/** The column types of the API whose values a CSV file can hold. */
export const CSV_COLUMN_TYPES = [
  'title',
  'text',
  'number',
  'checkbox',
  'select',
  'multi_select',
  'status',
  'date',
  'url',
  'email',
  'phone',
] as const;
export type CsvColumnType = (typeof CSV_COLUMN_TYPES)[number];

export interface CsvParseOptions {
  /** Found from the first lines if it is not given. */
  readonly separator?: CsvSeparator;
}

export interface CsvRow {
  /** The line of the file where the row starts, from 1. A line break in quotes counts too. */
  readonly line: number;
  readonly cells: readonly string[];
}

export type CsvValue = string | number | boolean | readonly string[];

export interface CsvColumn {
  /** Unique, not blank, and at most 100 characters. */
  readonly name: string;
  /** The name as it is in the file. */
  readonly header: string;
  readonly type: CsvColumnType;
  /** Why the column has this type, as a sentence. */
  readonly reason: string;
}

export interface CsvTableRow {
  readonly line: number;
  /** The values by column name, as the API accepts them. An empty value has no key. */
  readonly values: Readonly<Record<string, CsvValue>>;
}

/** A value that is not in its row as it is in the file. */
export interface CsvProblem {
  /**
   * `left_out`: the value does not fit the type of its column and is missing in its row.
   * `apostrophe_removed`: the row has the value without the apostrophe that the export puts in front
   * of a text that a spreadsheet would run. Written to a spreadsheet as it is, it could run again.
   */
  readonly kind: 'left_out' | 'apostrophe_removed';
  /** The line where the row starts. */
  readonly line: number;
  /** The name of the column in the plan. */
  readonly column: string;
  /** The value as it is in the file. */
  readonly value: string;
}

export interface CsvTablePlan {
  readonly columns: readonly CsvColumn[];
  readonly rows: readonly CsvTableRow[];
  readonly problems: readonly CsvProblem[];
}

export interface CsvPlanOptions {
  /**
   * The types that the caller chose. The others are guessed. The keys are `CsvColumn.name` and not
   * `CsvColumn.header`: the header `'=Total` is the column `=Total`, and a second `Total` is `Total 2`.
   */
  readonly types?: ReadonlyMap<string, CsvColumnType>;
}

const MAX_BYTES = 10_000_000;
const MAX_LINES = 50_000;
const MAX_COLUMNS = 30;
const MAX_NAME_LENGTH = 100;
const SAMPLE_ROWS = 20;
const MAX_SELECT_OPTIONS = 20;
/** The API stores at most this many options in the settings of a column. */
const MAX_LIST_OPTIONS = 200;
const MAX_LIST_ITEMS = 20;
const MAX_SHORT_LENGTH = 50;
const LIST_SEPARATOR = ', ';

const QUOTE = 34;
const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;

function checkSize(rowCount: number, columnCount: number, line: number): void {
  if (rowCount > MAX_LINES)
    throw new NotNoteError('csv_too_many_lines', 'The file has more than 50,000 lines');
  if (columnCount > MAX_COLUMNS)
    throw new NotNoteError('csv_too_many_columns', `Line ${line} has more than 30 columns`);
}

interface ReadRows {
  readonly rows: CsvRow[];
  /** The line of a quote that never ends. */
  readonly openQuote?: number;
  /** Whether a quote is inside a cell that does not start with one. Only a sample looks for it. */
  readonly hasStrayQuote?: boolean;
}

function readRows(text: string, separator: CsvSeparator, isSample: boolean): ReadRows {
  const separatorCode = separator.charCodeAt(0);
  const rows: CsvRow[] = [];
  let pos = text.startsWith('\uFEFF') ? 1 : 0;
  let line = 1;
  let hasStrayQuote = false;

  while (pos < text.length && !(isSample && rows.length === SAMPLE_ROWS)) {
    const cells: string[] = [];
    const firstLine = line;
    let isOpen = true;
    while (isOpen) {
      let quoted = '';
      if (text.charCodeAt(pos) === QUOTE) {
        const start = pos + 1;
        const openLine = line;
        let hasQuotes = false;
        for (pos = start; ; pos += 1) {
          if (pos >= text.length) return { rows, openQuote: openLine };
          const code = text.charCodeAt(pos);
          const next = text.charCodeAt(pos + 1);
          if (code === QUOTE) {
            if (next !== QUOTE) break;
            hasQuotes = true;
            pos += 1;
          } else if (code === LINE_FEED || (code === CARRIAGE_RETURN && next !== LINE_FEED)) {
            line += 1;
          }
        }
        quoted = text.slice(start, pos);
        // Much faster than `replaceAll` for a cell that is full of quotes. A sample needs no texts.
        if (hasQuotes && !isSample) quoted = quoted.split('""').join('"');
        pos += 1;
      }

      const start = pos;
      let code = text.charCodeAt(pos);
      while (
        pos < text.length &&
        code !== separatorCode &&
        code !== LINE_FEED &&
        code !== CARRIAGE_RETURN
      ) {
        pos += 1;
        code = text.charCodeAt(pos);
      }
      // Text after the closing quote is not in RFC 4180, but it must not get lost.
      const plain = text.slice(start, pos);
      cells.push(quoted + plain);
      if (isSample && plain.includes('"')) hasStrayQuote = true;

      isOpen = pos < text.length && code === separatorCode;
      if (code === CARRIAGE_RETURN && text.charCodeAt(pos + 1) === LINE_FEED) pos += 1;
      pos += 1;
      if (!isSample) checkSize(rows.length + 1, cells.length, firstLine);
    }
    line += 1;
    rows.push({ line: firstLine, cells });
  }
  return { rows, hasStrayQuote };
}

const isBlankRow = ({ cells }: CsvRow): boolean => cells.length === 1 && cells[0] === '';

/**
 * Prefers a separator that gives every line the same number of cells, best without quotes inside of
 * them, because a wrong separator cuts quoted cells. Then the one with the most cells wins.
 */
function findSeparator(text: string): CsvSeparator {
  const candidates = CSV_SEPARATORS.map((separator) => {
    const { rows, openQuote, hasStrayQuote } = readRows(text, separator, true);
    const widths = rows.filter((row) => !isBlankRow(row)).map(({ cells }) => cells.length);
    const width = widths[0] ?? 1;
    const isEven = openQuote === undefined && width > 1 && widths.every((other) => other === width);
    return { separator, width, rank: !isEven ? 0 : hasStrayQuote === true ? 1 : 2 };
  });
  // The sort is stable, so the comma wins a tie.
  candidates.sort((left, right) => right.rank - left.rank || right.width - left.width);
  return candidates[0]?.separator ?? ',';
}

/** A UTF-16 unit is 1 to 3 bytes of UTF-8, so only a length in between needs the exact size. */
function isTooLarge(text: string): boolean {
  if (text.length > MAX_BYTES) return true;
  return text.length * 3 > MAX_BYTES && new TextEncoder().encode(text).length > MAX_BYTES;
}

/**
 * Reads CSV as in RFC 4180. Lines end with CRLF, LF or CR, and a byte order mark is left out.
 * Only a quote at the start of a cell opens a quoted cell. Any other quote, as in `5" pipe`, is text.
 *
 * Throws a `NotNoteError` for a quote that never ends (`csv_open_quote`) and for more than 10 MB
 * (`csv_too_large`), 50,000 lines (`csv_too_many_lines`) or 30 columns (`csv_too_many_columns`).
 * The names are a line, and a row with line breaks in its quotes counts as one.
 */
export function parseCsv(text: string, options: CsvParseOptions = {}): readonly CsvRow[] {
  if (isTooLarge(text)) throw new NotNoteError('csv_too_large', 'The file is larger than 10 MB');
  const { rows, openQuote } = readRows(text, options.separator ?? findSeparator(text), false);
  if (openQuote !== undefined)
    throw new NotNoteError(
      'csv_open_quote',
      `The quote that starts in line ${openQuote} never ends`,
    );
  return rows;
}

const GUARDED_STARTS = '=+-@\t\r';

/** Whether the export put an apostrophe in front, so that no spreadsheet runs the text. */
function isGuarded(text: string): boolean {
  return text.length > 1 && text.startsWith("'") && GUARDED_STARTS.includes(text.charAt(1));
}

const withoutGuard = (text: string): string => (isGuarded(text) ? text.slice(1) : text);

const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** Cuts to at most `max` UTF-16 units, as the API counts, and never inside a character. */
function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const start = GRAPHEMES.segment(text.slice(0, max + 2)).containing(max)?.index ?? max;
  if (start > 0) return text.slice(0, start);
  // One character fills the whole space, so only its code points stay complete.
  const next = text.charCodeAt(max);
  return text.slice(0, next >= 0xdc00 && next <= 0xdfff ? max - 1 : max);
}

/** The API accepts neither NUL nor half of a surrogate pair. */
const BROKEN_CHARACTERS = /[\0\p{Surrogate}]/gu;
const BROKEN_CHARACTER = /[\0\p{Surrogate}]/u;

function columnNames(headers: readonly string[]): readonly string[] {
  const wanted = headers.map((header) => {
    const name = cutText(header.replace(BROKEN_CHARACTERS, '\uFFFD'), MAX_NAME_LENGTH);
    return name.trim() === '' ? '' : name;
  });
  // A name that is in the file stays with its column, so no number can take it.
  const used = new Set(wanted);
  const numbered = (name: string, first: number): string => {
    for (let number = first; ; number += 1) {
      const suffix = ` ${number}`;
      const candidate = cutText(name, MAX_NAME_LENGTH - suffix.length) + suffix;
      if (used.has(candidate)) continue;
      used.add(candidate);
      return candidate;
    }
  };
  return wanted.map((name, index) => {
    if (name === '') return numbered('Column', index + 1);
    return wanted.indexOf(name) === index ? name : numbered(name, 2);
  });
}

/** Reads a value of one type, or returns undefined if it does not fit. */
type ReadValue = (text: string) => CsvValue | undefined;

interface Reader {
  readonly read: ReadValue;
  /** The format that the values of the column show, for the reason of a guess. */
  readonly format?: () => string;
}

/** Most columns never need what only a look at all their values can tell. */
function lazy<T>(find: () => T): () => T {
  let found: { readonly value: T } | undefined;
  return () => (found ??= { value: find() }).value;
}

function isClean(text: string, max: number): boolean {
  return text !== '' && text.length <= max && !BROKEN_CHARACTER.test(text);
}

const plainText =
  (max: number): ReadValue =>
  (text) =>
    isClean(text, max) ? text : undefined;

const isLabel = (text: string): boolean => isClean(text, 200) && text.trim() !== '';
const readLabel: ReadValue = (text) => (isLabel(text) ? text : undefined);

const NUMBER = /^[+-]?(?:\d+(?:[.,]\d+)?|[.,]\d+)(?:[eE][+-]?\d+)?$/;
const MAYBE_THOUSANDS = /^[+-]?[1-9]\d{0,2},\d{3}$/;
/** Phone numbers, postal codes and codes such as `12E4` would lose characters as a number. */
const CODE_LIKE = /^\+|^-?0\d|[eE]\d/;

/** JavaScript holds every number with this many digits exactly. */
const SAFE_DIGITS = 15;

/** The digits that make up a number, without the zeros at both ends. */
function significantDigits(number: string): string {
  const mantissa = number.toLowerCase().split('e', 1)[0] ?? '';
  const digits = mantissa.replaceAll(/[^\d]/g, '');
  let start = 0;
  let end = digits.length;
  while (start < end && digits.charAt(start) === '0') start += 1;
  while (end > start && digits.charAt(end - 1) === '0') end -= 1;
  return digits.slice(start, end);
}

/**
 * `1,234` can be a thousand or a decimal number. A comma is a decimal separator only if the whole
 * column shows it: no number with a comma can be a thousand, and no number has a point.
 */
function hasDecimalComma(texts: readonly string[]): boolean {
  let hasComma = false;
  for (const text of texts) {
    const number = text.trim();
    if (!NUMBER.test(number)) continue;
    if (number.includes('.') || MAYBE_THOUSANDS.test(number)) return false;
    if (number.includes(',')) hasComma = true;
  }
  return hasComma;
}

const DECIMAL_COMMA = ' with a decimal comma, and none of the commas can separate thousands';

function numberReader(texts: readonly string[]): Reader {
  const hasComma = lazy(() => hasDecimalComma(texts));
  const read: ReadValue = (text) => {
    const trimmed = text.trim();
    if (!NUMBER.test(trimmed) || (trimmed.includes(',') && !hasComma())) return undefined;
    const value = Number(trimmed.replace(',', '.'));
    // A number with more digits than JavaScript can hold would become another number.
    const isExact =
      (trimmed.length <= SAFE_DIGITS && !/e/i.test(trimmed)) ||
      significantDigits(trimmed) === significantDigits(String(value));
    return Number.isFinite(value) && isExact ? value : undefined;
  };
  return { read, format: () => (hasComma() ? DECIMAL_COMMA : '') };
}

const CHECKBOX_VALUES: ReadonlyMap<string, boolean> = new Map([
  ['true', true],
  ['yes', true],
  ['false', false],
  ['no', false],
]);

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SLASH_DATE = /^(\d{2})\/(\d{2})\/(\d{4})$/;

function isoDate(year = '', month = '', day = ''): string | undefined {
  const monthNumber = Number(month);
  const dayNumber = Number(day);
  if (monthNumber < 1 || monthNumber > 12 || dayNumber < 1) return undefined;
  const isLeap = Number(year) % 4 === 0 && (!year.endsWith('00') || Number(year) % 400 === 0);
  const isShort = [4, 6, 9, 11].includes(monthNumber);
  const days = monthNumber === 2 ? (isLeap ? 29 : 28) : isShort ? 30 : 31;
  return dayNumber <= days ? `${year}-${month}-${day}` : undefined;
}

type DateOrder = 'DD/MM/YYYY' | 'MM/DD/YYYY';

/** The order that at least one date shows and no other date contradicts. */
function findDateOrder(texts: readonly string[]): DateOrder | undefined {
  let isDayFirst = false;
  let isMonthFirst = false;
  for (const text of texts) {
    const [, first, second, year] = SLASH_DATE.exec(text.trim()) ?? [];
    if (year === undefined) continue;
    const dayFirst = isoDate(year, second, first);
    const monthFirst = isoDate(year, first, second);
    if (monthFirst === undefined && dayFirst !== undefined) isDayFirst = true;
    if (dayFirst === undefined && monthFirst !== undefined) isMonthFirst = true;
  }
  if (isDayFirst === isMonthFirst) return undefined;
  return isDayFirst ? 'DD/MM/YYYY' : 'MM/DD/YYYY';
}

function dateReader(texts: readonly string[]): Reader {
  const order = lazy(() => findDateOrder(texts));
  const read: ReadValue = (text) => {
    const trimmed = text.trim();
    const iso = ISO_DATE.exec(trimmed);
    if (iso !== null) return isoDate(iso[1], iso[2], iso[3]);
    const [, first, second, year] = SLASH_DATE.exec(trimmed) ?? [];
    if (year === undefined || order() === undefined) return undefined;
    return order() === 'DD/MM/YYYY' ? isoDate(year, second, first) : isoDate(year, first, second);
  };
  return { read, format: () => (order() === undefined ? '' : ` as ${order()}`) };
}

const readUrl: ReadValue = (text) => {
  const url = text.trim();
  if (!/^https?:/i.test(url) || !isClean(url, 2_000) || !URL.canParse(url)) return undefined;
  return url;
};

const readEmail: ReadValue = (text) => {
  const email = text.trim();
  const at = email.indexOf('@');
  if (at < 1 || at > 64 || at !== email.lastIndexOf('@') || at === email.length - 1)
    return undefined;
  return isClean(email, 254) && !/[\s\p{Cc}]/u.test(email) ? email : undefined;
};

const readPhone: ReadValue = (text) => {
  const phone = text.trim();
  if (phone.length > 32 || !/^[\d+\-() ]+$/.test(phone)) return undefined;
  return phone.replaceAll(/[^\d]/g, '').length >= 5 ? phone : undefined;
};

const readList = (text: string): readonly string[] | undefined => {
  const items = text.split(LIST_SEPARATOR, MAX_LIST_ITEMS + 1);
  if (items.length > MAX_LIST_ITEMS || !items.every(isLabel)) return undefined;
  return new Set(items).size === items.length ? items : undefined;
};

/** `texts` are all values of the column, because some formats are only clear from all of them. */
function readerOf(type: CsvColumnType, texts: readonly string[]): Reader {
  switch (type) {
    case 'title':
      return { read: plainText(500) };
    case 'text':
      return { read: plainText(20_000) };
    case 'number':
      return numberReader(texts);
    case 'checkbox':
      return { read: (text) => CHECKBOX_VALUES.get(text.trim().toLowerCase()) };
    case 'select':
    case 'status':
      return { read: readLabel };
    case 'multi_select':
      return { read: readList };
    case 'date':
      return dateReader(texts);
    case 'url':
      return { read: readUrl };
    case 'email':
      return { read: readEmail };
    case 'phone':
      return { read: readPhone };
  }
}

interface Guess {
  readonly type: CsvColumnType;
  readonly reason: string;
  /** The values of the cells that are not empty, if the guess had to read them. */
  readonly values?: readonly CsvValue[];
}

/** Returns undefined as soon as one value does not fit. */
function readAll<T>(
  texts: readonly string[],
  read: (text: string) => T | undefined,
): readonly T[] | undefined {
  const values: T[] = [];
  for (const text of texts) {
    const value = read(text);
    if (value === undefined) return undefined;
    values.push(value);
  }
  return values;
}

/**
 * How many different options there are, or undefined if one is long, if there are more than `max`, or
 * if not more than half of them are there again. One pair of equal names makes no options.
 */
function countOptions(lists: Iterable<readonly string[]>, max: number): number | undefined {
  const counts = new Map<string, number>();
  for (const list of lists) {
    for (const option of list) {
      const count = counts.get(option) ?? 0;
      if (count === 0 && (option.length > MAX_SHORT_LENGTH || !isLabel(option))) return undefined;
      counts.set(option, count + 1);
      if (counts.size > max) return undefined;
    }
  }
  let total = 0;
  let repeated = 0;
  for (const count of counts.values()) {
    total += count;
    if (count > 1) repeated += count;
  }
  return repeated * 2 > total ? counts.size : undefined;
}

const GUESSED_TYPES = [
  ['number', 'a number'],
  ['checkbox', 'true, false, yes or no'],
  ['date', 'a date'],
  ['url', 'a web address'],
  ['email', 'an email address'],
] as const;

/** `texts` are the values that are not empty. `isText` is true if one of them had an apostrophe. */
function guessType(texts: readonly string[], isText: boolean): Guess {
  if (texts.length === 0) return { type: 'text', reason: 'The column has no values' };

  for (const [type, label] of GUESSED_TYPES) {
    // The export writes no number, checkbox or date with an apostrophe, so with one it was text. An
    // email address can start with `-` or `+` and then has one, so it says nothing about that type.
    if (isText && type !== 'url' && type !== 'email') continue;
    if (type === 'number' && texts.some((text) => CODE_LIKE.test(text.trim()))) continue;
    const { read, format } = readerOf(type, texts);
    const values = readAll(texts, read);
    if (values !== undefined)
      return { type, reason: `Every value is ${label}${format?.() ?? ''}`, values };
  }

  // Lists come first, because a list that is there again also looks like one option.
  if (texts.some((text) => text.includes(LIST_SEPARATOR))) {
    const values = readAll(texts, readList);
    const count = values && countOptions(values, MAX_LIST_OPTIONS);
    if (values !== undefined && count !== undefined) {
      const reason = `The values are lists of ${count} repeated options`;
      return { type: 'multi_select', reason, values };
    }
  }
  const labels = readAll(texts, (text) => (text.length > MAX_SHORT_LENGTH ? undefined : [text]));
  const count = labels && countOptions(labels, MAX_SELECT_OPTIONS);
  if (count !== undefined)
    return { type: 'select', reason: `The column repeats ${count} different short values` };
  const isUnclear =
    texts.some((text) => MAYBE_THOUSANDS.test(text.trim())) &&
    texts.every((text) => NUMBER.test(text.trim()));
  const reason = isUnclear
    ? 'The values are numbers, but a comma as in 1,234 can separate thousands or decimals'
    : 'The values fit no other type';
  return { type: 'text', reason };
}

function chosenTypes(
  names: readonly string[],
  types: ReadonlyMap<string, CsvColumnType>,
): ReadonlyMap<string, CsvColumnType> {
  for (const name of types.keys()) {
    if (!names.includes(name))
      throw new NotNoteError(
        'csv_unknown_column',
        `The table has no column ${JSON.stringify(name)}`,
      );
  }
  const titles = [...types.values()].filter((type) => type === 'title').length;
  if (titles > 1 || (titles === 0 && types.size === names.length))
    throw new NotNoteError(
      'csv_title_count',
      'A table needs exactly one title column: choose one, or leave a column without a type',
    );
  return types;
}

/**
 * Plans a table from the rows of `parseCsv`: names, column types and the values for the API.
 *
 * The first row has the names. A row with more cells adds columns, and blank lines are left out
 * unless the table has only one column. A value that does not fit its type is in `problems` and not
 * in its row. A value that lost the apostrophe of the export is in both. Spaces around a value count
 * only in text, options and titles.
 *
 * Throws a `NotNoteError` for no rows (`csv_empty`), for the limits of `parseCsv`, and for types of
 * columns that do not exist (`csv_unknown_column`) or that leave no or several titles
 * (`csv_title_count`), because the API accepts only tables with exactly one.
 */
export function planCsvTable(rows: readonly CsvRow[], options: CsvPlanOptions = {}): CsvTablePlan {
  let width = 0;
  for (const { line, cells } of rows) {
    checkSize(rows.length, cells.length, line);
    width = Math.max(width, cells.length);
  }
  const [first, ...body] = width > 1 ? rows.filter((row) => !isBlankRow(row)) : rows;
  if (first === undefined) throw new NotNoteError('csv_empty', 'The file is empty');

  const headers = Array.from({ length: width }, (_, index) => first.cells[index] ?? '');
  const names = columnNames(headers.map(withoutGuard));
  const chosen = chosenTypes(names, options.types ?? new Map());

  const textsOf = names.map((_, index) => {
    const cells = body.map((row) => row.cells[index] ?? '').filter((cell) => cell !== '');
    return { isText: cells.some(isGuarded), texts: cells.map(withoutGuard) };
  });
  const guesses = textsOf.map(({ texts, isText }, index): Guess => {
    const type = chosen.get(names[index] ?? '');
    return type === undefined ? guessType(texts, isText) : { type, reason: 'The type was chosen' };
  });

  if (!guesses.some(({ type }) => type === 'title')) {
    const isFree = (index: number): boolean => !chosen.has(names[index] ?? '');
    const complete = guesses.findIndex(
      ({ type }, index) =>
        isFree(index) && type === 'text' && textsOf[index]?.texts.length === body.length,
    );
    const title = complete === -1 ? names.findIndex((_, index) => isFree(index)) : complete;
    const reason =
      complete === -1
        ? 'No text column has a value in every row, so the first column is the title'
        : 'The first text column with a value in every row is the title';
    guesses[title] = { type: 'title', reason };
  }

  const problems: CsvProblem[] = [];
  const entries = body.map((): [string, CsvValue][] => []);
  guesses.forEach(({ type, values }, index) => {
    const column = names[index] ?? '';
    const { texts } = textsOf[index] ?? { texts: [] };
    const { read } = readerOf(type, texts);
    let next = 0;
    body.forEach(({ line, cells }, row) => {
      const cell = cells[index] ?? '';
      if (cell === '') return;
      const value = values === undefined ? read(texts[next] ?? '') : values[next];
      next += 1;
      if (value === undefined) {
        problems.push({ kind: 'left_out', line, column, value: cell });
        return;
      }
      entries[row]?.push([column, value]);
      if (isGuarded(cell)) problems.push({ kind: 'apostrophe_removed', line, column, value: cell });
    });
  });
  problems.sort((left, right) => left.line - right.line);

  const columns = guesses.map(({ type, reason }, index) => ({
    name: names[index] ?? '',
    header: headers[index] ?? '',
    type,
    reason,
  }));
  return {
    columns,
    rows: body.map(({ line }, row) => ({ line, values: Object.fromEntries(entries[row] ?? []) })),
    problems,
  };
}
