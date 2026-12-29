import type {
  DatabaseRowDto,
  DatabaseRowsPage,
  DatabaseViewConfigDto,
  DatabaseViewDto,
  RowFilterParams,
} from './database-client.js';

export const ROWS_PAGE_SIZE = 200;

/** Describes the rows on screen: how they were requested and where the next page starts. */
export interface RowsPaging {
  readonly params: RowFilterParams | undefined;
  /** Set while the server applies a saved view; `params` are not used then. */
  readonly view?: DatabaseViewDto;
  /** Set while several filters and sorts of the table are active; `params` are not used then. */
  readonly query?: DatabaseViewConfigDto | undefined;
  readonly nextOffset: number | null;
  readonly busy: boolean;
  readonly error: string | null;
}

/** The first request has no paging parameters, so only a full page tells that more rows may exist. */
export function firstRowsPaging(rowCount: number, params?: RowFilterParams): RowsPaging {
  const nextOffset = rowCount === ROWS_PAGE_SIZE ? ROWS_PAGE_SIZE : null;
  return { params, nextOffset, busy: false, error: null };
}

export function startRowsRequest(paging: RowsPaging): RowsPaging {
  return { ...paging, busy: true, error: null };
}

export function failRowsRequest(paging: RowsPaging, error: string | null): RowsPaging {
  return { ...paging, busy: false, error };
}

export function finishRowsPage(paging: RowsPaging, page: DatabaseRowsPage): RowsPaging {
  return { ...paging, nextOffset: page.nextOffset, busy: false, error: null };
}

export function appendNewRows(
  current: readonly DatabaseRowDto[],
  added: readonly DatabaseRowDto[],
): readonly DatabaseRowDto[] {
  const byId = new Map(current.map((row) => [row.id, row] as const));
  for (const row of added) {
    if (!byId.has(row.id)) byId.set(row.id, row);
  }
  return [...byId.values()];
}
