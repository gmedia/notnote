import type {
  DatabasePropertyDto,
  DatabaseViewConfigDto,
  DatabaseViewSortDto,
} from './database-client.js';
import { keepOrFirstOperator, operatorNeedsValue, resolveFilterValue } from './filter-operators.js';
import type { RowsSource } from './rows-source.js';

export interface FilterLine {
  readonly prop: string;
  readonly op: string;
  readonly value: string;
}

/** The filters and sorts as typed. A line without a column is not finished yet. */
export interface ViewLines {
  readonly filters: readonly FilterLine[];
  readonly sorts: readonly DatabaseViewSortDto[];
}

export type ViewLinesResult =
  | { readonly ok: true; readonly lines: ViewLines }
  | { readonly ok: false; readonly message: string };

export type LinesConfigResult =
  | { readonly ok: true; readonly config: DatabaseViewConfigDto }
  | { readonly ok: false; readonly message: string };

export interface LinesStatus {
  /** False while a view is active that the lines cannot show. */
  readonly editable: boolean;
  /** What a saved view gets, or null while the single filter and sort are in use. */
  readonly config: DatabaseViewConfigDto | null;
  /** Says why nothing can be saved now. */
  readonly error: string | null;
}

type Columns = readonly DatabasePropertyDto[];

/** The API refuses a view or query with more. */
export const MAX_FILTER_LINES = 20;
export const MAX_SORT_LINES = 5;
export const NO_LINES: ViewLines = { filters: [], sorts: [] };
export const NEW_FILTER_LINE: FilterLine = { prop: '', op: 'eq', value: '' };
export const NEW_SORT_LINE: DatabaseViewSortDto = { prop: '', order: 'asc' };
const SORT_TYPES: ReadonlySet<string> = new Set(['title', 'text', 'number']);
const NOT_APPLIED =
  'The lines under "More filters and sorts" are not applied. Use Apply or Clear before you save';

const typeOf = (columns: Columns, prop: string) => columns.find((c) => c.name === prop)?.type;

/** The single sort and the lines offer the same columns. Any other sort is left to the server. */
export function sortLineColumns(columns: Columns): readonly string[] {
  return columns.filter((c) => SORT_TYPES.has(c.type)).map((c) => c.name);
}

export function changeFilterLineColumn(
  line: FilterLine,
  prop: string,
  columns: Columns,
): FilterLine {
  return { ...line, prop, op: keepOrFirstOperator(typeOf(columns, prop) ?? 'text', line.op) };
}

export function moveLineUp<T>(lines: readonly T[], index: number): readonly T[] {
  const line = lines[index];
  const above = lines[index - 1];
  if (line === undefined || above === undefined) return lines;
  return [...lines.slice(0, index - 1), line, above, ...lines.slice(index + 1)];
}

/** Names the first line that is not complete. */
export function linesToViewConfig(lines: ViewLines, columns: Columns): LinesConfigResult {
  const filters: DatabaseViewConfigDto['filters'][number][] = [];
  for (const [index, { prop, op, value }] of lines.filters.entries()) {
    const name = `Filter ${index + 1}`;
    if (prop === '') return { ok: false, message: `${name} needs a column` };
    const type = typeOf(columns, prop);
    if (type === undefined) {
      return { ok: false, message: `${name}: the table has no column "${prop}"` };
    }
    const resolved = resolveFilterValue(prop, type, op, value);
    if (!resolved.ok) return { ok: false, message: `${name}: ${resolved.message}` };
    filters.push({ prop, op, ...(operatorNeedsValue(op) ? { value: resolved.value } : {}) });
  }
  const sortColumns = sortLineColumns(columns);
  for (const [index, { prop }] of lines.sorts.entries()) {
    const name = `Sort ${index + 1}`;
    if (prop === '') return { ok: false, message: `${name} needs a column` };
    if (!sortColumns.includes(prop)) {
      return { ok: false, message: `${name}: the table cannot sort by the column "${prop}"` };
    }
  }
  return { ok: true, config: { filters, sorts: lines.sorts } };
}

/** Opens a view only when every filter and sort of it can be shown, never a part of them. */
export function viewConfigToLines(
  config: DatabaseViewConfigDto,
  columns: Columns,
): ViewLinesResult {
  const { filters, sorts } = config;
  if (filters.length > MAX_FILTER_LINES || sorts.length > MAX_SORT_LINES) {
    return { ok: false, message: 'it has too many filters or sorts' };
  }
  const missing = filters.findIndex((f) => f.value === undefined && operatorNeedsValue(f.op));
  if (missing !== -1) return { ok: false, message: `Filter ${missing + 1} has no value` };
  const checked = linesToViewConfig(
    { filters: filters.map(({ prop, op, value = '' }) => ({ prop, op, value })), sorts },
    columns,
  );
  if (!checked.ok) return checked;
  return {
    ok: true,
    lines: {
      filters: checked.config.filters.map(({ prop, op, value = '' }) => ({ prop, op, value })),
      sorts: sorts.map(({ prop, order }) => ({ prop, order })),
    },
  };
}

function sameLines(a: ViewLines, b: ViewLines): boolean {
  const listed = ({ filters, sorts }: ViewLines): string =>
    JSON.stringify([
      filters.map(({ prop, op, value }) => [prop, op, value]),
      sorts.map(({ prop, order }) => [prop, order]),
    ]);
  return listed(a) === listed(b);
}

/** Only lines that the rows on screen were loaded with can be saved, so none is lost unnoticed. */
export function linesStatus(
  lines: ViewLines,
  columns: Columns,
  { view, query }: Pick<RowsSource, 'view' | 'query'>,
): LinesStatus {
  const active = view?.config ?? query;
  const opened = active === undefined ? undefined : viewConfigToLines(active, columns);
  if (view !== undefined && opened?.ok === false) {
    const error = `The view "${view.name}" is active. Use Clear view before you save the filter and sort of the table`;
    return { editable: false, config: null, error };
  }
  if (active === undefined && sameLines(lines, NO_LINES)) {
    return { editable: true, config: null, error: null };
  }
  const typed = linesToViewConfig(lines, columns);
  if (!typed.ok) return { editable: true, config: null, error: typed.message };
  const shown = viewConfigToLines(typed.config, columns);
  if (!shown.ok || opened?.ok !== true || !sameLines(shown.lines, opened.lines)) {
    return { editable: true, config: null, error: NOT_APPLIED };
  }
  return { editable: true, config: typed.config, error: null };
}

/**
 * Says why a stored view must not be replaced, or null when it may. `known` is the config that this
 * browser loaded last; it is compared only when lines replace the view.
 */
export function storedViewRefusal(
  stored: DatabaseViewConfigDto,
  columns: Columns,
  known?: DatabaseViewConfigDto,
): string | null {
  const refused = 'This view cannot be updated';
  const storedLines = viewConfigToLines(stored, columns);
  if (!storedLines.ok)
    return `${refused}, because the table cannot show it: ${storedLines.message}`;
  if (known === undefined) return null;
  const knownLines = viewConfigToLines(known, columns);
  if (knownLines.ok && sameLines(knownLines.lines, storedLines.lines)) return null;
  return `${refused}: it was changed meanwhile. Use Apply view to see it, or Update view again to replace it`;
}
