import { ApiClientError, isAccessDenied } from './api.js';
import type { DatabaseClient, DatabaseRowDto, DatabaseViewFilterDto } from './database-client.js';
import { ROWS_PAGE_SIZE } from './rows-paging.js';
import type { PageDto } from './types.js';

/** What the parts that show an open row need from the app around the database panel. */
export interface RowHost {
  /** The place beside the table, or null while the table is hidden. */
  readonly sideSlot: HTMLElement | null;
  /** The row that is open as a full page. Its title and columns go into `slot`. */
  readonly page:
    (LocatedRow & { readonly slot: HTMLElement | null; readonly isReadOnly: boolean }) | null;
  /** Resolves with false if the page is not open, also when `isWanted` said no by then. */
  readonly onOpenPage: (row: LocatedRow, isWanted: () => boolean) => Promise<boolean>;
  /** The user can no longer read the page of a row. */
  readonly onAccessEnded: (pageId: string) => void;
  /** The saved title of the row that is open as a full page. */
  readonly onTitle: (pageId: string, title: string) => void;
}

export interface LocatedRow {
  readonly dataSourceId: string;
  readonly row: DatabaseRowDto;
}

export const ROW_PAGE_NOT_OPENED = 'The row could not be opened as a full page. Try again.';

/** Opens a row's full page through the host, or reports why it could not be opened. */
export async function openRowAsFullPage(args: {
  readonly host: RowHost | undefined;
  readonly located: LocatedRow;
  readonly isWanted: () => boolean;
  readonly onOpened: () => void;
  readonly onNotOpened: (message: string) => void;
}): Promise<void> {
  const { host, located, isWanted, onOpened, onNotOpened } = args;
  if (host === undefined) {
    if (isWanted()) onNotOpened(ROW_PAGE_NOT_OPENED);
    return;
  }
  let opened = false;
  try {
    opened = await host.onOpenPage(located, isWanted);
  } catch {
    opened = false;
  }
  if (!isWanted()) return;
  if (opened) onOpened();
  else onNotOpened(ROW_PAGE_NOT_OPENED);
}

export interface RowNeighbours {
  readonly previous: DatabaseRowDto | null;
  readonly next: DatabaseRowDto | null;
}

/**
 * The rows before and after an open row in the order of the table. A row that left the table, for
 * example because of a filter, counts as standing between the rows at its last place.
 */
export function neighbourRows(
  rows: readonly DatabaseRowDto[],
  rowId: string,
  lastIndex: number,
): RowNeighbours {
  const index = rows.findIndex(({ id }) => id === rowId);
  const place = index === -1 ? Math.min(lastIndex, rows.length) : index;
  return {
    previous: rows[place - 1] ?? null,
    next: rows[index === -1 ? place : place + 1] ?? null,
  };
}

const GONE_CODES: ReadonlySet<string | null> = new Set([
  'row_not_found',
  'data_source_not_found',
  'database_not_found',
]);

/** The row was deleted, or the user may no longer read it. The API does not tell which. */
export function isRowGone(error: unknown): boolean {
  if (isAccessDenied(error)) return true;
  return error instanceof ApiClientError && error.status === 404 && GONE_CODES.has(error.code);
}

/**
 * Finds the database of a row page. A page does not name its database, but both have the same title,
 * so each database is asked for rows with that title.
 */
export async function locateRow(
  client: Pick<DatabaseClient, 'listDatabases' | 'queryRowsPage'>,
  { id, title }: Pick<PageDto, 'id' | 'title'>,
  isWanted: () => boolean,
): Promise<LocatedRow | null> {
  for (const { dataSourceId, properties } of await client.listDatabases()) {
    const prop = properties.find(({ type }) => type === 'title')?.name;
    if (prop === undefined) continue;
    const filter: DatabaseViewFilterDto =
      title === '' ? { prop, op: 'is_empty' } : { prop, op: 'eq', value: title };
    let offset: number | null = 0;
    while (offset !== null) {
      if (!isWanted()) return null;
      const request = { limit: ROWS_PAGE_SIZE, offset };
      const config = { filters: [filter], sorts: [] };
      const page = await client.queryRowsPage(dataSourceId, config, request);
      const row = page.rows.find(({ pageId }) => pageId === id);
      if (row !== undefined) return { dataSourceId, row };
      offset = page.nextOffset !== null && page.nextOffset > offset ? page.nextOffset : null;
    }
  }
  return null;
}
