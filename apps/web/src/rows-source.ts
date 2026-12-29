import type {
  DatabaseClient,
  DatabaseRowsPage,
  DatabaseViewDto,
  RowFilterParams,
  RowsPageRequest,
} from './database-client.js';
import { ROWS_PAGE_SIZE, firstRowsPaging } from './rows-paging.js';
import type { RowsPaging } from './rows-paging.js';

/** Where the rows of the table come from: a saved view applied by the server, or else the controls. */
export interface RowsSource {
  readonly params?: RowFilterParams | undefined;
  readonly view?: DatabaseViewDto;
}

export type RowsClient = Pick<DatabaseClient, 'listRows' | 'listRowsPage' | 'listViewRowsPage'>;

export const NO_ROWS: DatabaseRowsPage = { rows: [], nextOffset: null };

export function loadRowsPage(
  client: RowsClient,
  dataSourceId: string,
  source: RowsSource,
  page: RowsPageRequest,
): Promise<DatabaseRowsPage> {
  return source.view === undefined
    ? client.listRowsPage(dataSourceId, source.params, page)
    : client.listViewRowsPage(dataSourceId, source.view.id, page);
}

export async function loadFirstRows(
  client: RowsClient,
  dataSourceId: string,
  source: RowsSource,
): Promise<DatabaseRowsPage> {
  if (source.view !== undefined) {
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
  };
}
