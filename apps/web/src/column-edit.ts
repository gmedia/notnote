import { ApiClientError, formatRequestError } from './api.js';
import { reloadColumns } from './column-order.js';
import type {
  DatabaseClient,
  DatabasePropertyDto,
  DatabaseRowDto,
  DatabaseViewConfigDto,
  DatabaseViewDto,
  RowFilterParams,
} from './database-client.js';
import type { RowsSource } from './rows-source.js';
import type { ViewLines } from './view-lines.js';

/** The column `from` is now called `to`, or it is gone when `to` is null. */
export interface ColumnChange {
  readonly from: string;
  readonly to: string | null;
}

export type ColumnChangeClient = Pick<
  DatabaseClient,
  'renameProperty' | 'deleteProperty' | 'listDatabases'
>;

export interface ColumnChangeResult {
  /** What must be changed on screen, or null when everything stays. */
  readonly change: ColumnChange | null;
  /** The columns of the server when they were loaded again. */
  readonly properties: readonly DatabasePropertyDto[] | null;
  readonly error: string | null;
}

export type ColumnRenameResult =
  { readonly ok: true; readonly name: string } | { readonly ok: false; readonly message: string };

export function validateColumnRename(current: string, draft: string): ColumnRenameResult {
  const name = draft.trim();
  if (name === '') return { ok: false, message: 'New column name must not be empty' };
  if (name === current) {
    return { ok: false, message: 'New column name must be different from the current name' };
  }
  return { ok: true, name };
}

/** Without the old name nothing changes, so an entry that already has the new name is kept. */
function changeEntries<T>(
  entries: readonly (readonly [string, T])[],
  { from, to }: ColumnChange,
): readonly (readonly [string, T])[] {
  if (from === to || !entries.some(([name]) => name === from)) return entries;
  return entries.flatMap(([name, value]): (readonly [string, T])[] => {
    if (name === from) return to === null ? [] : [[to, value]];
    return name === to ? [] : [[name, value]];
  });
}

export function changeDrafts<T>(
  drafts: ReadonlyMap<string, T>,
  change: ColumnChange,
): ReadonlyMap<string, T> {
  return new Map(changeEntries([...drafts], change));
}

export function changeProperties(
  properties: readonly DatabasePropertyDto[],
  change: ColumnChange,
): readonly DatabasePropertyDto[] {
  const entries = properties.map((property) => [property.name, property] as const);
  return changeEntries(entries, change).map(([name, property]) => ({ ...property, name }));
}

export function changeRows(
  rows: readonly DatabaseRowDto[],
  change: ColumnChange,
): readonly DatabaseRowDto[] {
  return rows.map((row) => ({
    ...row,
    values: Object.fromEntries(changeEntries(Object.entries(row.values), change)),
  }));
}

/** A filter or sort of a deleted column is reset; the other one stays. */
export function changeFilter<T extends RowFilterParams>(params: T, { from, to }: ColumnChange): T {
  let next = params;
  if (next.filterProp === from) {
    next =
      to === null ? { ...next, filterProp: '', op: 'eq', value: '' } : { ...next, filterProp: to };
  }
  if (next.sortProp === from) {
    next = to === null ? { ...next, sortProp: '', order: 'asc' } : { ...next, sortProp: to };
  }
  return next;
}

function changeItems<T extends { readonly prop: string }>(
  items: readonly T[],
  { from, to }: ColumnChange,
): readonly T[] {
  return items.flatMap((item) => {
    if (item.prop !== from) return [item];
    return to === null ? [] : [{ ...item, prop: to }];
  });
}

/** The lines of a deleted column are removed; the other ones stay. */
export function changeLines({ filters, sorts }: ViewLines, change: ColumnChange): ViewLines {
  return { filters: changeItems(filters, change), sorts: changeItems(sorts, change) };
}

function changeQuery(
  { filters, sorts }: DatabaseViewConfigDto,
  change: ColumnChange,
): DatabaseViewConfigDto | undefined {
  const next = { filters: changeItems(filters, change), sorts: changeItems(sorts, change) };
  return next.filters.length + next.sorts.length === 0 ? undefined : next;
}

/** The server never changes a view when a column is deleted, so only a new name is applied. */
export function changeView(view: DatabaseViewDto, change: ColumnChange): DatabaseViewDto {
  if (change.to === null) return view;
  const { filters, sorts } = view.config;
  const config = { filters: changeItems(filters, change), sorts: changeItems(sorts, change) };
  return { ...view, config };
}

export function changeViews(
  views: readonly DatabaseViewDto[],
  change: ColumnChange,
): readonly DatabaseViewDto[] {
  return views.map((view) => changeView(view, change));
}

export function changeRowsSource<T extends RowsSource>(source: T, change: ColumnChange): T {
  const { params, view, query } = source;
  return {
    ...source,
    ...(params === undefined ? {} : { params: changeFilter(params, change) }),
    ...(view === undefined ? {} : { view: changeView(view, change) }),
    ...(query === undefined ? {} : { query: changeQuery(query, change) }),
  };
}

function failureReason(error: unknown): string {
  if (error instanceof ApiClientError && error.code === 'property_in_use') {
    return 'a saved view filters or sorts by this column. Change or delete this view first.';
  }
  return formatRequestError(error);
}

/** When the column no longer exists, the result removes it from the screen like a deletion. */
export async function requestColumnChange(
  client: ColumnChangeClient,
  dataSourceId: string,
  { from, to }: ColumnChange,
): Promise<ColumnChangeResult> {
  try {
    if (to === null) {
      await client.deleteProperty(dataSourceId, from);
      return { change: { from, to }, properties: null, error: null };
    }
    const renamed = await client.renameProperty(dataSourceId, from, to);
    return { change: { from, to: renamed.name }, properties: null, error: null };
  } catch (err) {
    const failure = to === null ? 'Column not deleted' : 'Column not renamed';
    const reason = failureReason(err);
    if (!(err instanceof ApiClientError) || err.code !== 'property_not_found') {
      return { change: null, properties: null, error: `${failure}: ${reason}` };
    }
    const { properties, error } = await reloadColumns(client, dataSourceId, failure, reason);
    if (properties === null) return { change: null, properties, error };
    const stillExists = properties.some((property) => property.name === from);
    return { change: { from, to: stillExists ? from : null }, properties, error };
  }
}
