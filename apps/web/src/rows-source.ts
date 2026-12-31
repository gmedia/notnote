import { ApiClientError } from './api.js';
import { buildRowsQuery } from './database-client.js';
import type {
  DatabaseClient,
  DatabaseRowsPage,
  DatabaseViewConfigDto,
  DatabaseViewDto,
  RowFilterParams,
  RowsPageRequest,
} from './database-client.js';
import { ROWS_PAGE_SIZE, appendNewRows, firstRowsPaging } from './rows-paging.js';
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

/** Loads page after page until `count` rows were read, so no page on screen is lost by a reload. */
export async function loadRowsUpTo(
  client: RowsClient,
  dataSourceId: string,
  source: RowsSource,
  count: number,
): Promise<DatabaseRowsPage> {
  let { rows, nextOffset } = await loadFirstRows(client, dataSourceId, source);
  while (nextOffset !== null && nextOffset < count) {
    const offset: number = nextOffset;
    const request = { limit: ROWS_PAGE_SIZE, offset };
    const page = await loadRowsPage(client, dataSourceId, source, request);
    if (page.nextOffset !== null && page.nextOffset <= offset) {
      throw new ApiClientError('The API returned an invalid next page', 200, 'invalid_response');
    }
    rows = appendNewRows(rows, page.rows);
    nextOffset = page.nextOffset;
  }
  return { rows, nextOffset };
}

function configParts({ filters, sorts }: DatabaseViewConfigDto): readonly unknown[] {
  return [
    filters.map(({ prop, op, value }) => [prop, op, value]),
    sorts.map(({ prop, order }) => [prop, order]),
  ];
}

export function rowsSourceKey({ params, view, query }: RowsSource): string {
  if (view !== undefined) return JSON.stringify(['view', view.id, configParts(view.config)]);
  if (query !== undefined) return JSON.stringify(['query', configParts(query)]);
  return JSON.stringify(['controls', buildRowsQuery(params)]);
}

/** Tells whether both apply the same filters and sorts. The name of a view does not matter. */
export function isSameSource(a: RowsSource, b: RowsSource): boolean {
  return rowsSourceKey(a) === rowsSourceKey(b);
}

export function firstPagePaging(page: DatabaseRowsPage, source: RowsSource): RowsPaging {
  return {
    ...firstRowsPaging(page.rows.length, source.params),
    nextOffset: page.nextOffset,
    ...(source.view === undefined ? {} : { view: source.view }),
    ...(source.query === undefined ? {} : { query: source.query }),
  };
}
