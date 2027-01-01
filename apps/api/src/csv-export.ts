import type { DatabasePropertyDto, DatabaseRowDto } from './database-rows.js';

export const CSV_MIME_TYPE = 'text/csv; charset=utf-8';

/** Cell text that marks a property absent from a row (escaped by doubling when text starts with it). */
export const CSV_ABSENT_MARKER = '__notnote_absent__';

const FORMULA_STARTS: ReadonlySet<string> = new Set(['=', '+', '-', '@', '\t', '\r']);
const TEXT_VALUE_TYPES: ReadonlySet<string> = new Set([
  'title',
  'text',
  'url',
  'email',
  'phone',
  'select',
  'status',
]);
const FALLBACK_FILE_STEM = 'database';
const MAX_FILE_STEM_LENGTH = 100;

function guardFormula(text: string): string {
  const first = text.charAt(0);
  const second = text.charAt(1);
  if (FORMULA_STARTS.has(first)) return `'${text}`;
  if (first === "'" && (FORMULA_STARTS.has(second) || second === "'")) return `'${text}`;
  return text;
}

function csvField(text: string): string {
  if (!text.includes('"') && !text.includes(',') && !text.includes('\r') && !text.includes('\n'))
    return text;
  return `"${text.replaceAll('"', '""')}"`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textList(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value.filter((item): item is string => typeof item === 'string').join(', ');
}

function encodeMultiSelectLabel(label: string): string {
  if (!label.includes(',') && !label.includes('"') && label === label.trim()) return label;
  return `"${label.replaceAll('"', '""')}"`;
}

/** Joins labels with `, `, quoting labels that contain a comma, a quote, or outer whitespace. */
function encodeMultiSelect(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value
    .filter((item): item is string => typeof item === 'string')
    .map(encodeMultiSelectLabel)
    .join(', ');
}

/** Prefixes one marker when real text starts with the absent marker, so the encoding stays unambiguous. */
function escapeAbsentMarker(text: string): string {
  return text.startsWith(CSV_ABSENT_MARKER) ? CSV_ABSENT_MARKER + text : text;
}

function computedScalar(value: unknown, escape: boolean): string {
  if (typeof value === 'string') return escape ? guardFormula(value) : value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (Array.isArray(value)) {
    const joined = textList(value);
    return escape ? guardFormula(joined) : joined;
  }
  return '';
}

/** Formats one cell as plain text before RFC 4180 quoting. Missing and null values become empty. */
export function formatCsvValue(value: unknown, type: string, escape = true): string {
  if (TEXT_VALUE_TYPES.has(type)) {
    const text = typeof value === 'string' ? value : '';
    return escape ? guardFormula(text) : text;
  }
  switch (type) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
    case 'checkbox':
      return typeof value === 'boolean' ? (value ? 'TRUE' : 'FALSE') : '';
    case 'multi_select': {
      const text = encodeMultiSelect(value);
      return escape ? guardFormula(text) : text;
    }
    case 'date':
    case 'created_time':
    case 'last_edited_time':
      return typeof value === 'string' ? value : '';
    case 'relation':
      if (!isRecord(value)) return '';
      return computedScalar(
        Array.isArray(value['items'])
          ? value['items'].flatMap((item) =>
              isRecord(item) && typeof item['title'] === 'string' ? [item['title']] : [],
            )
          : [],
        escape,
      );
    case 'rollup':
    case 'formula':
      return isRecord(value) ? computedScalar(value['value'], escape) : '';
    default:
      return '';
  }
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Export header per property name: formula-guarded and escaped further until it is unique and
 * different from every other property name, so import can map exact names and guarded headers apart.
 */
export function csvHeaderNames(properties: readonly DatabasePropertyDto[]): Map<string, string> {
  const names = properties.map((property) => property.name);
  const nameSet = new Set(names);
  const used = new Set<string>();
  const headers = new Map<string, string>();
  for (const name of [...new Set(names)].sort(compareNames)) {
    let header = guardFormula(name);
    while (used.has(header) || (header !== name && nameSet.has(header))) header = `'${header}`;
    used.add(header);
    headers.set(name, header);
  }
  return headers;
}

/** Title column first, then every other column by ascending `position` (name tie-break). */
export function orderCsvProperties(
  properties: readonly DatabasePropertyDto[],
): DatabasePropertyDto[] {
  const sorted = properties
    .slice()
    .sort((a, b) =>
      a.position !== b.position ? a.position - b.position : compareNames(a.name, b.name),
    );
  const title = sorted.find((property) => property.type === 'title');
  if (title === undefined) return sorted;
  return [title, ...sorted.filter((property) => property !== title)];
}

/**
 * RFC 4180 CSV with `\r\n` after every record, no byte order mark, formula-guarded text cells and
 * headers unless `escape` is `false`, `CSV_ABSENT_MARKER` for absent properties (doubling the
 * marker when a present value starts with it), and quoted labels for `multi_select` labels that
 * need it. Repeating it on unchanged input gives the same string.
 */
export function buildCsvExport(
  properties: readonly DatabasePropertyDto[],
  rows: readonly Pick<DatabaseRowDto, 'values'>[],
  options: { readonly escape?: boolean } = {},
): string {
  const escape = options.escape ?? true;
  const ordered = orderCsvProperties(properties);
  const headers = csvHeaderNames(properties);
  const header = ordered
    .map((property) =>
      csvField(
        escape ? (headers.get(property.name) ?? guardFormula(property.name)) : property.name,
      ),
    )
    .join(',');
  const lines = rows.map((row) =>
    ordered
      .map((property) => {
        if (!Object.hasOwn(row.values, property.name)) return CSV_ABSENT_MARKER;
        const text = formatCsvValue(row.values[property.name], property.type, escape);
        return csvField(escapeAbsentMarker(text));
      })
      .join(','),
  );
  return [header, ...lines].map((line) => line + '\r\n').join('');
}

function isUnsafeCodePoint(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function trimDotsAndSpaces(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && (text.charAt(start) === ' ' || text.charAt(start) === '.')) start += 1;
  while (end > start && (text.charAt(end - 1) === ' ' || text.charAt(end - 1) === '.')) end -= 1;
  return text.slice(start, end);
}

function csvFileStem(title: string): string {
  let cleaned = '';
  for (const character of title) {
    if (
      isUnsafeCodePoint(character.codePointAt(0) ?? 0) ||
      character === '/' ||
      character === '\\' ||
      character === '"' ||
      character === "'"
    )
      continue;
    cleaned += character;
  }
  const trimmed = trimDotsAndSpaces(cleaned);
  let stem = '';
  for (const character of trimmed) {
    if (stem.length + character.length > MAX_FILE_STEM_LENGTH) break;
    stem += character;
  }
  return stem.length === 0 ? FALLBACK_FILE_STEM : stem;
}

/**
 * ASCII `filename` fallback plus RFC 5987 `filename*` from the cleaned title. Never contains raw
 * non-ASCII characters, control characters, slashes, or quotes inside either filename parameter.
 */
export function csvContentDisposition(title: string): string {
  const fileName = `${csvFileStem(title)}.csv`;
  let ascii = '';
  for (const character of fileName) {
    const code = character.codePointAt(0) ?? 0;
    const safe =
      code >= 0x20 &&
      code <= 0x7e &&
      character !== '"' &&
      character !== '\\' &&
      character !== '/' &&
      character !== '%';
    ascii += safe ? character : '_';
  }
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase(),
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
