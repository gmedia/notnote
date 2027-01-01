import { NotNoteError } from '@notnote/shared';
import { CSV_ABSENT_MARKER, csvHeaderNames } from './csv-export.js';
import { NUMBER_QUERY_PATTERN, isIsoCalendarDate, validateRowValues } from './database-rows.js';
import type {
  CsvImportFailure,
  CsvImportOptions,
  CsvImportResult,
  DatabasePropertyDto,
  DatabasePropertyType,
  ValidatedRowValues,
} from './database-rows.js';

export const CSV_IMPORT_MAX_BYTES = 5 * 1024 * 1024;
export const CSV_IMPORT_MAX_ROWS = 10_000;
export const CSV_IMPORT_MAX_FIELDS = 10_000;
export const CSV_IMPORT_MAX_FAILURES = 100;

const WRITABLE_CSV_TYPES: ReadonlySet<string> = new Set([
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
]);

const DATE_TIME_SUFFIX =
  /^T[0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]+)?)?(?:Z|[+-][0-9]{2}:[0-9]{2})?$/i;

const FORMULA_STARTS: ReadonlySet<string> = new Set(['=', '+', '-', '@', '\t', '\r']);

/** Removes the apostrophe that default CSV export adds to formula-triggering or apostrophe-prefixed text. */
function unguardFormula(text: string): string {
  if (text.charAt(0) !== "'") return text;
  const second = text.charAt(1);
  return FORMULA_STARTS.has(second) || second === "'" ? text.slice(1) : text;
}

/** Decodes one export guard apostrophe and one absent-marker escape. */
function decodeCsvText(text: string): string {
  const unguarded = unguardFormula(text);
  return unguarded.startsWith(CSV_ABSENT_MARKER)
    ? unguarded.slice(CSV_ABSENT_MARKER.length)
    : unguarded;
}

/** Splits a `multi_select` cell, honoring double-quoted labels and trimming unquoted labels. */
function splitMultiSelectLabels(text: string): string[] {
  const labels: string[] = [];
  let current = '';
  let inQuotes = false;
  let quoted = false;
  let closed = false;
  const finish = (): void => {
    labels.push(quoted ? current : current.trim());
    current = '';
    inQuotes = false;
    quoted = false;
    closed = false;
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        if (text.charAt(i + 1) === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
          closed = true;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === ',') {
      finish();
      continue;
    }
    if (!quoted && !closed && current === '' && (ch === ' ' || ch === '\t')) continue;
    if (!quoted && !closed && current === '' && ch === '"') {
      inQuotes = true;
      quoted = true;
      continue;
    }
    if (closed && (ch === ' ' || ch === '\t')) continue;
    current += ch;
  }
  finish();
  return labels;
}

export class CsvParseError extends NotNoteError {
  readonly line: number;

  constructor(message: string, line: number) {
    super('invalid_csv', `${message} (line ${line})`);
    this.name = 'CsvParseError';
    this.line = line;
  }
}

type ParseState = 'start' | 'unquoted' | 'quoted' | 'afterQuote';

export type CsvImportCell = { readonly text: string; readonly quoted: boolean };

/**
 * RFC 4180 records from UTF-8 text (a leading byte-order mark is removed). `\r\n` or `\n` end records;
 * the final record needs no line break. Inside quotes commas, line breaks and `""` are kept; outside
 * quotes a bare `"` or bare `\r` is malformed, and after a closing quote only `,`, line break or EOF
 * may follow (spaces are rejected). Physically empty lines at the end of the file are ignored; an
 * interior physically empty line is a record with one unquoted empty field, and `""` is a quoted
 * one-field record. Throws `too_many_rows` as soon as more than `maxRecords` records are completed
 * and `too_many_fields` when a record would exceed `maxFields` fields. Single pass over the input.
 */
export function parseCsvCells(
  input: string,
  maxRecords = Number.POSITIVE_INFINITY,
  maxFields = CSV_IMPORT_MAX_FIELDS,
): CsvImportCell[][] {
  const text = input.startsWith('\uFEFF') ? input.slice(1) : input;

  const records: CsvImportCell[][] = [];
  let row: CsvImportCell[] = [];
  let field = '';
  let fieldQuoted = false;
  let pendingBlankLines = 0;
  let state: ParseState = 'start';
  let i = 0;
  let line = 1;
  let fieldLine = 1;

  const pushRecord = (record: CsvImportCell[]): void => {
    records.push(record);
    if (records.length > maxRecords) {
      throw new NotNoteError('too_many_rows', `CSV has more than ${CSV_IMPORT_MAX_ROWS} data rows`);
    }
  };

  const pushField = (record: CsvImportCell[], cell: CsvImportCell): void => {
    if (record.length >= maxFields) {
      throw new NotNoteError(
        'too_many_fields',
        `CSV record at line ${line} has more than ${maxFields} fields`,
      );
    }
    record.push(cell);
  };

  const endRecord = (): void => {
    if (state === 'start' && row.length === 0 && field === '') {
      pendingBlankLines += 1;
    } else {
      pushField(row, { text: field, quoted: fieldQuoted });
      while (pendingBlankLines > 0) {
        pushRecord([{ text: '', quoted: false }]);
        pendingBlankLines -= 1;
      }
      pushRecord(row);
    }
    row = [];
    field = '';
    fieldQuoted = false;
    state = 'start';
  };

  while (i < text.length) {
    const ch = text.charAt(i);
    if (state === 'quoted') {
      if (ch === '"') {
        if (text.charAt(i + 1) === '"') {
          field += '"';
          i += 2;
        } else {
          state = 'afterQuote';
          i += 1;
        }
      } else {
        const close = text.indexOf('"', i);
        const end = close === -1 ? text.length : close;
        const run = text.slice(i, end);
        field += run;
        if (run.includes('\n')) line += run.split('\n').length - 1;
        i = end;
      }
      continue;
    }
    if (state === 'afterQuote') {
      if (ch === ',') {
        pushField(row, { text: field, quoted: fieldQuoted });
        field = '';
        fieldQuoted = false;
        state = 'start';
        i += 1;
        continue;
      }
      if (ch === '\n') {
        endRecord();
        i += 1;
        line += 1;
        continue;
      }
      if (ch === '\r' && text.charAt(i + 1) === '\n') {
        endRecord();
        i += 2;
        line += 1;
        continue;
      }
      throw new CsvParseError(
        'Expected a comma, line break, or end of file after closing quote',
        line,
      );
    }
    if (ch === ',') {
      pushField(row, { text: field, quoted: fieldQuoted });
      field = '';
      fieldQuoted = false;
      state = 'start';
      i += 1;
      continue;
    }
    if (ch === '\n') {
      endRecord();
      i += 1;
      line += 1;
      continue;
    }
    if (ch === '\r') {
      if (text.charAt(i + 1) !== '\n')
        throw new CsvParseError('Bare carriage return outside a quoted field', line);
      endRecord();
      i += 2;
      line += 1;
      continue;
    }
    if (ch === '"') {
      if (state === 'unquoted')
        throw new CsvParseError('Unexpected quote inside an unquoted field', line);
      state = 'quoted';
      fieldQuoted = true;
      fieldLine = line;
      i += 1;
      continue;
    }
    let end = i;
    while (end < text.length) {
      const code = text.charCodeAt(end);
      if (code === 44 || code === 13 || code === 10 || code === 34) break;
      end += 1;
    }
    field += text.slice(i, end);
    state = 'unquoted';
    i = end;
  }

  if (state === 'quoted')
    throw new CsvParseError('Unclosed quoted field at end of file', fieldLine);
  if (state !== 'start' || row.length > 0 || field !== '') endRecord();
  return records;
}

export function parseCsvRecords(
  input: string,
  maxRecords = Number.POSITIVE_INFINITY,
  maxFields = CSV_IMPORT_MAX_FIELDS,
): string[][] {
  return parseCsvCells(input, maxRecords, maxFields).map((row) => row.map((cell) => cell.text));
}

function isUtf8CharsetParam(part: string): boolean {
  const eq = part.indexOf('=');
  if (eq < 0) return false;
  const name = part.slice(0, eq).trim().toLowerCase();
  let value = part.slice(eq + 1).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  return name === 'charset' && value.toLowerCase() === 'utf-8';
}

/** True for `text/csv` with no parameters or only a UTF-8 `charset` parameter, case-insensitive. */
export function isCsvContentType(header: string | undefined): boolean {
  if (header === undefined) return false;
  const parts = header.split(';');
  if ((parts[0] ?? '').trim().toLowerCase() !== 'text/csv') return false;
  return parts.slice(1).every((part) => isUtf8CharsetParam(part.trim()));
}

function isCalendarDay(text: string): boolean {
  return isIsoCalendarDate(text);
}

function isIsoDateTimeDay(text: string): string | undefined {
  if (isCalendarDay(text)) return text;
  const day = text.slice(0, 10);
  if (!isCalendarDay(day) || !DATE_TIME_SUFFIX.test(text.slice(10))) return undefined;
  return Number.isFinite(Date.parse(text)) ? day : undefined;
}

type CellConversion = { ok: true; value?: unknown } | { ok: false; reason: string };

function convertCell(type: DatabasePropertyType, cell: string, propName: string): CellConversion {
  if (type === 'number') {
    const trimmed = cell.trim();
    if (trimmed === '') return { ok: true };
    if (!NUMBER_QUERY_PATTERN.test(trimmed)) {
      return { ok: false, reason: `Invalid number in column "${propName}"` };
    }
    const value = Number(trimmed);
    if (!Number.isFinite(value))
      return { ok: false, reason: `Invalid number in column "${propName}"` };
    return { ok: true, value };
  }
  if (type === 'checkbox') {
    const trimmed = cell.trim().toLowerCase();
    if (trimmed === '') return { ok: true };
    if (trimmed === 'true' || trimmed === '1' || trimmed === 'yes')
      return { ok: true, value: true };
    if (trimmed === 'false' || trimmed === '0' || trimmed === 'no')
      return { ok: true, value: false };
    return { ok: false, reason: `Invalid checkbox in column "${propName}"` };
  }
  if (type === 'multi_select') {
    if (cell.trim() === '') return { ok: true, value: [] };
    return { ok: true, value: splitMultiSelectLabels(decodeCsvText(cell)) };
  }
  if (type === 'date') {
    const trimmed = cell.trim();
    if (trimmed === '') return { ok: true };
    const day = isIsoDateTimeDay(trimmed);
    if (day === undefined) return { ok: false, reason: `Invalid date in column "${propName}"` };
    return { ok: true, value: day };
  }
  if (type === 'text') return { ok: true, value: decodeCsvText(cell) };
  if (cell === '') return { ok: true };
  return { ok: true, value: decodeCsvText(cell) };
}

type MappedColumn = { readonly index: number; readonly prop: DatabasePropertyDto };
type CsvCellInput = string | CsvImportCell;

export type CsvImportPlan = Omit<CsvImportResult, 'created'> & {
  readonly validItems: readonly ValidatedRowValues[];
};

function cellText(cell: CsvCellInput): string {
  return typeof cell === 'string' ? cell : cell.text;
}

function isAbsentCell(cell: CsvCellInput): boolean {
  return cellText(cell) === CSV_ABSENT_MARKER;
}

/** Exact trimmed header name wins; otherwise the unique export guard header maps to its property. */
function matchHeader(
  trimmed: string,
  allByName: ReadonlyMap<string, DatabasePropertyDto>,
  byExportHeader: ReadonlyMap<string, DatabasePropertyDto>,
  titleProperty: DatabasePropertyDto | undefined,
): DatabasePropertyDto | undefined {
  const exact = allByName.get(trimmed);
  if (exact !== undefined) return WRITABLE_CSV_TYPES.has(exact.type) ? exact : undefined;
  const exported = byExportHeader.get(trimmed);
  if (exported !== undefined) return WRITABLE_CSV_TYPES.has(exported.type) ? exported : undefined;
  return (trimmed === 'title' || trimmed === 'Name') && titleProperty !== undefined
    ? titleProperty
    : undefined;
}

function reasonMessage(error: unknown): string {
  if (error instanceof NotNoteError) return error.message.slice(0, 200);
  throw error;
}

/**
 * Maps header cells (trimmed, case-sensitive) onto existing writable properties and converts every
 * data row with `validateRowValues`. Never creates columns. Returns at most
 * `CSV_IMPORT_MAX_FAILURES` failure entries while `failed` always counts every invalid data row.
 */
export function planCsvImport(
  properties: readonly DatabasePropertyDto[],
  records: readonly (readonly CsvCellInput[])[],
  options: CsvImportOptions,
): CsvImportPlan {
  const headerRow = records[0];
  if (headerRow === undefined) throw new CsvParseError('CSV must contain a header record', 1);
  const dataRows = records.slice(1);
  if (dataRows.length > CSV_IMPORT_MAX_ROWS) {
    throw new NotNoteError(
      'too_many_rows',
      `CSV has ${dataRows.length} data rows, above the limit of ${CSV_IMPORT_MAX_ROWS}`,
    );
  }

  const allByName = new Map<string, DatabasePropertyDto>();
  const types = new Map<string, string>();
  const titleProperty = properties.find((p) => p.type === 'title');
  for (const prop of properties) {
    if (!allByName.has(prop.name)) allByName.set(prop.name, prop);
    types.set(prop.name, prop.type);
  }
  const exportedHeaders = csvHeaderNames(properties);
  const byExportHeader = new Map<string, DatabasePropertyDto>();
  for (const prop of properties) {
    const header = exportedHeaders.get(prop.name);
    if (header !== undefined && !byExportHeader.has(header)) byExportHeader.set(header, prop);
  }

  const mappedColumns: MappedColumn[] = [];
  const titleMapped: number[] = [];
  const skippedColumns: string[] = [];
  const skippedSeen = new Set<string>();
  const takenProps = new Set<string>();

  headerRow.forEach((rawHeader, index) => {
    const trimmed = cellText(rawHeader).trim();
    const target = matchHeader(trimmed, allByName, byExportHeader, titleProperty);

    if (target === undefined) {
      if (!skippedSeen.has(trimmed)) {
        skippedSeen.add(trimmed);
        skippedColumns.push(trimmed);
      }
      return;
    }
    if (target.type === 'title') {
      titleMapped.push(index);
      return;
    }
    if (takenProps.has(target.name)) return;
    takenProps.add(target.name);
    mappedColumns.push({ index, prop: target });
  });

  const warnings: string[] = [];
  let explicitTitleIndex: number | undefined;
  if (titleProperty !== undefined && titleMapped.length > 0) {
    const title = titleProperty;
    const titleHeader = exportedHeaders.get(title.name);
    const exactTitle = titleMapped.find((index) => {
      const raw = headerRow[index];
      const trimmed = (raw === undefined ? '' : cellText(raw)).trim();
      return trimmed === title.name || (titleHeader !== undefined && trimmed === titleHeader);
    });
    const chosen = exactTitle ?? titleMapped[0];
    if (chosen !== undefined) mappedColumns.push({ index: chosen, prop: titleProperty });
  } else if (titleProperty !== undefined) {
    const requested = options.titleColumn?.trim();
    const findHeader = (name: string): number => {
      const exact = headerRow.findIndex((rawHeader) => cellText(rawHeader).trim() === name);
      if (exact >= 0) return exact;
      const exported = exportedHeaders.get(name);
      if (exported !== undefined) {
        const encoded = headerRow.findIndex((rawHeader) => cellText(rawHeader).trim() === exported);
        if (encoded >= 0) return encoded;
      }
      return -1;
    };
    const matchedIndex = requested !== undefined && requested !== '' ? findHeader(requested) : -1;
    if (matchedIndex >= 0) {
      explicitTitleIndex = matchedIndex;
      const consumedRaw = headerRow[matchedIndex];
      const consumed = (consumedRaw === undefined ? '' : cellText(consumedRaw)).trim();
      const skippedIndex = skippedColumns.indexOf(consumed);
      if (skippedIndex >= 0) skippedColumns.splice(skippedIndex, 1);
    } else {
      warnings.push(
        requested !== undefined && requested !== ''
          ? `titleColumn "${requested}" did not match a CSV header; titles filled as Row 1, Row 2, ...`
          : 'No CSV column mapped to the title property; titles filled as Row 1, Row 2, ...',
      );
    }
  }

  const validItems: ValidatedRowValues[] = [];
  const failures: CsvImportFailure[] = [];
  let failed = 0;

  for (const [rowIndex, cells] of dataRows.entries()) {
    const rowNumber = rowIndex + 1;
    const entries: [string, unknown][] = [];
    let reason: string | undefined;

    for (const { index, prop } of mappedColumns) {
      if (index >= cells.length) continue;
      const rawCell = cells[index];
      if (rawCell === undefined || isAbsentCell(rawCell)) continue;
      const converted = convertCell(prop.type, cellText(rawCell), prop.name);
      if (!converted.ok) {
        reason = converted.reason;
        break;
      }
      if (Object.hasOwn(converted, 'value')) entries.push([prop.name, converted.value]);
    }

    if (reason === undefined && explicitTitleIndex !== undefined && titleProperty !== undefined) {
      const rawCell = cells[explicitTitleIndex];
      if (rawCell !== undefined && !isAbsentCell(rawCell)) {
        const cell = cellText(rawCell);
        if (cell !== '') entries.push([titleProperty.name, decodeCsvText(cell)]);
      }
    } else if (
      reason === undefined &&
      titleProperty !== undefined &&
      titleMapped.length === 0 &&
      explicitTitleIndex === undefined
    ) {
      entries.push([titleProperty.name, `Row ${rowNumber}`]);
    }

    let validated: ValidatedRowValues | undefined;
    if (reason === undefined) {
      try {
        validated = validateRowValues(Object.fromEntries(entries), types);
      } catch (error) {
        reason = reasonMessage(error);
      }
    }

    if (validated !== undefined && reason === undefined) {
      validItems.push(validated);
      continue;
    }
    failed += 1;
    if (failures.length < CSV_IMPORT_MAX_FAILURES) {
      failures.push({ row: rowNumber, reason: reason ?? 'Invalid row' });
    }
  }

  return { validItems, failed, skippedColumns, failures, warnings };
}

/** Builds the store response from a plan once the caller knows whether rows were written. */
export function toCsvImportResult(plan: CsvImportPlan, atomic: boolean): CsvImportResult {
  const { skippedColumns, failures, warnings } = plan;
  return {
    created: atomic && plan.failed > 0 ? 0 : plan.validItems.length,
    failed: plan.failed,
    skippedColumns,
    failures,
    warnings,
  };
}
