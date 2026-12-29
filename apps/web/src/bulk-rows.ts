import { ApiClientError, formatRequestError } from './api.js';
import type { DatabaseRowDto } from './database-client.js';
import { buildUpdateValues } from './row-edit-model.js';
import type { BuildUpdateValuesResult, RowEditDraft, RowEditProperty } from './row-edit-model.js';

/** The API changes at most this many rows in one request, all of them or none. */
export const BULK_ROWS_LIMIT = 50;

export type RowSelection = ReadonlySet<string>;
export type SelectionState = 'none' | 'some' | 'all';
type RowWithId = Pick<DatabaseRowDto, 'id'>;

export const NO_SELECTION: RowSelection = new Set();

export function selectionState(
  rows: readonly RowWithId[],
  selection: RowSelection,
): SelectionState {
  const count = rows.filter((row) => selection.has(row.id)).length;
  if (count === 0) return 'none';
  return count === rows.length ? 'all' : 'some';
}

export function toggleRow(selection: RowSelection, rowId: string): RowSelection {
  const next = new Set(selection);
  if (!next.delete(rowId)) next.add(rowId);
  return next;
}

/** Selects every row unless all of them are selected already. */
export function toggleAllRows(rows: readonly RowWithId[], selection: RowSelection): RowSelection {
  if (selectionState(rows, selection) === 'all') return NO_SELECTION;
  return new Set(rows.map((row) => row.id));
}

export function keepLoadedRows(selection: RowSelection, rows: readonly RowWithId[]): RowSelection {
  return new Set(rows.map((row) => row.id).filter((id) => selection.has(id)));
}

export function withoutRows(selection: RowSelection, rowIds: readonly string[]): RowSelection {
  const removed = new Set(rowIds);
  return new Set([...selection].filter((id) => !removed.has(id)));
}

/** The title of a row, or its ID when it has none. */
export function rowLabel(row: DatabaseRowDto, columns: readonly RowEditProperty[]): string {
  const titleColumn = columns.find((column) => column.type === 'title');
  const title = titleColumn === undefined ? undefined : row.values[titleColumn.name];
  return typeof title === 'string' && title.trim() !== '' ? title : row.id;
}

export function rowCountLabel(count: number): string {
  return count === 1 ? '1 row' : `${count} rows`;
}

/**
 * An empty draft removes the value of a text or multi_select column. The API has no way to remove
 * the value of the other types, so an empty draft is refused for them, like in the edit form.
 */
export function bulkValuesFor(
  column: RowEditProperty,
  draft: RowEditDraft,
): BuildUpdateValuesResult {
  const built = buildUpdateValues([column], new Map([[column.name, draft]]));
  if (!built.ok || Object.hasOwn(built.values, column.name)) return built;
  return { ok: false, message: `Row ${column.name} cannot be cleared; enter a value or cancel` };
}

export function splitRowIds(rowIds: readonly string[]): readonly (readonly string[])[] {
  const requests: (readonly string[])[] = [];
  for (let start = 0; start < rowIds.length; start += BULK_ROWS_LIMIT) {
    requests.push(rowIds.slice(start, start + BULK_ROWS_LIMIT));
  }
  return requests;
}

export interface BulkFailure {
  /** The row that the API refused, or the first row of the request when it named none. */
  readonly rowId: string;
  readonly isRowNamed: boolean;
  readonly message: string;
  /** Without an answer of the API, the rows of the request may have been changed. */
  readonly isUncertain: boolean;
}

export interface BulkOutcome {
  readonly changed: readonly string[];
  readonly failure: BulkFailure | null;
}

function failureOf(error: unknown, request: readonly string[]): BulkFailure {
  const known = error instanceof ApiClientError ? error : null;
  const named = known === null || known.index === null ? undefined : request[known.index];
  return {
    rowId: named ?? request[0] ?? '',
    isRowNamed: named !== undefined,
    message: formatRequestError(error),
    isUncertain:
      named === undefined && (known === null || known.status === 0 || known.status >= 500),
  };
}

/**
 * Sends one request after the other and stops at the first failure. It throws only when the signal
 * was aborted before all requests were sent.
 */
export async function runBulkChange(
  rowIds: readonly string[],
  send: (rowIds: readonly string[]) => Promise<void>,
  signal: AbortSignal,
  onProgress: (changedCount: number) => void,
): Promise<BulkOutcome> {
  let count = 0;
  for (const request of splitRowIds(rowIds)) {
    if (signal.aborted) throw new Error('The change of several rows was stopped');
    try {
      await send(request);
    } catch (error) {
      return { changed: rowIds.slice(0, count), failure: failureOf(error, request) };
    }
    count += request.length;
    if (!signal.aborted) onProgress(count);
  }
  return { changed: rowIds, failure: null };
}

export type BulkChangeKind = 'delete' | 'update';

export const BULK_CHANGE_DONE = { delete: 'deleted', update: 'changed' } as const;

export function bulkFailureText(
  kind: BulkChangeKind,
  total: number,
  changedCount: number,
  failure: BulkFailure,
  label: string,
): string {
  const done = `${changedCount} of ${rowCountLabel(total)} ${BULK_CHANGE_DONE[kind]}.`;
  const what = failure.isRowNamed
    ? `The row "${label}" failed`
    : `The request that starts with the row "${label}" failed`;
  const hint = failure.isUncertain ? ' Its rows may have been changed; check the table.' : '';
  return `${done} ${what}: ${failure.message}.${hint}`;
}
