import type {
  DatabaseClient,
  DatabaseRowsPage,
  DatabaseViewConfigDto,
  DatabaseViewDto,
  RowFilterParams,
  RowsPageRequest,
} from './database-client.js';
import { ROWS_PAGE_SIZE, firstRowsPaging } from './rows-paging.js';
import type { RowsPaging } from './rows-paging.js';

/** Where the rows of the table come from: a saved view, else several lines, else the controls. */
export interface RowsSource {
  readonly params?: RowFilterParams | undefined;
  readonly view?: DatabaseViewDto;
  readonly query?: DatabaseViewConfigDto | undefined;
}

export type RowsClient = Pick<
  DatabaseClient,
  'listRows' | 'listRowsPage' | 'listViewRowsPage' | 'queryRowsPage'
>;

export const NO_ROWS: DatabaseRowsPage = { rows: [], nextOffset: null };

export function loadRowsPage(
  client: RowsClient,
  dataSourceId: string,
  source: RowsSource,
  page: RowsPageRequest,
): Promise<DatabaseRowsPage> {
  const { params, view, query } = source;
  if (view !== undefined) return client.listViewRowsPage(dataSourceId, view.id, page);
  if (query !== undefined) return client.queryRowsPage(dataSourceId, query, page);
  return client.listRowsPage(dataSourceId, params, page);
}

export async function loadFirstRows(
  client: RowsClient,
  dataSourceId: string,
  source: RowsSource,
): Promise<DatabaseRowsPage> {
  if (source.view !== undefined || source.query !== undefined) {
    return loadRowsPage(client, dataSourceId, source, { limit: ROWS_PAGE_SIZE, offset: 0 });
  }
  const rows = await client.listRows(dataSourceId, source.params);
  return { rows, nextOffset: firstRowsPaging(rows.length).nextOffset };
}

export function firstPagePaging(page: DatabaseRowsPage, source: RowsSource): RowsPaging {
  return {
    ...firstRowsPaging(page.rows.length, source.params),
    nextOffset: page.nextOffset,
    ...(source.view === undefined ? {} : { view: source.view }),
    ...(source.query === undefined ? {} : { query: source.query }),
  };
}
