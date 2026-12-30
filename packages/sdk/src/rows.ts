import { NotNoteError } from '@notnote/shared';
import {
  checkedId,
  dataSourcePath,
  isEmpty,
  isListOf,
  isRecord,
  read,
  write,
  type SdkReadOptions,
  type SdkWriteOptions,
  type SendRequest,
} from './api-call.js';
import {
  pageParams,
  rowCountBody,
  rowsConfigBody,
  rowsConfigPageBody,
  rowsPageParams,
  rowsParams,
  type RowCountQuery,
  type RowsConfigPageQuery,
  type RowsConfigQuery,
  type RowsPageQuery,
  type RowsQuery,
} from './row-query.js';

const LARGEST_PAGE = 200;
const MOST_CHANGED_ROWS = 50;

export type RowValue = string | number | boolean | readonly string[];

/** Values by property name. A property without a value is left out. */
export type RowValues = Readonly<Record<string, RowValue>>;

/** New values by property name. `null` removes the value, except of a title or a checkbox. */
export type RowChanges = Readonly<Record<string, RowValue | null>>;

export interface RowUpdate {
  readonly rowId: string;
  /** Only the given values change. */
  readonly values: RowChanges;
}

export interface DatabaseRow {
  readonly id: string;
  /** The page that belongs to the row. */
  readonly pageId: string;
  readonly values: RowValues;
}

export interface RowList {
  readonly rows: readonly DatabaseRow[];
}

export interface RowsPage extends RowList {
  /** The `offset` of the next page, or `null` on the last page. */
  readonly nextOffset: number | null;
}

export interface RowCount {
  readonly count: number;
}

export interface RowsApi {
  /** Returns at most 200 rows and does not tell whether there are more. */
  readonly list: (
    workspaceId: string,
    dataSourceId: string,
    query?: RowsQuery,
    options?: SdkReadOptions,
  ) => Promise<RowList>;
  readonly listPage: (
    workspaceId: string,
    dataSourceId: string,
    query?: RowsPageQuery,
    options?: SdkReadOptions,
  ) => Promise<RowsPage>;
  /**
   * Reads all rows, one page at a time, and loads the next page only when it is needed. The options
   * apply to each request. Pages are not a snapshot: when others add, change or delete rows during
   * the iteration, rows can be missed. A row that is received again is not repeated.
   */
  readonly all: (
    workspaceId: string,
    dataSourceId: string,
    query?: RowsQuery,
    options?: SdkReadOptions,
  ) => AsyncGenerator<DatabaseRow, void, undefined>;
  /** Returns one page of the rows that match all filters, in the order of the sorts. */
  readonly query: (
    workspaceId: string,
    dataSourceId: string,
    query?: RowsConfigPageQuery,
    options?: SdkReadOptions,
  ) => Promise<RowsPage>;
  /** Reads all rows that match all filters, one page at a time, with the same rules as `all`. */
  readonly queryAll: (
    workspaceId: string,
    dataSourceId: string,
    query?: RowsConfigQuery,
    options?: SdkReadOptions,
  ) => AsyncGenerator<DatabaseRow, void, undefined>;
  /** Counts the rows that match all filters. The number can change before the next request. */
  readonly count: (
    workspaceId: string,
    dataSourceId: string,
    query?: RowCountQuery,
    options?: SdkReadOptions,
  ) => Promise<RowCount>;
  readonly get: (
    workspaceId: string,
    dataSourceId: string,
    rowId: string,
    options?: SdkReadOptions,
  ) => Promise<DatabaseRow>;
  readonly add: (
    workspaceId: string,
    dataSourceId: string,
    values: RowValues,
    options?: SdkWriteOptions,
  ) => Promise<DatabaseRow>;
  /** Adds 1 to 50 rows: all of them, or none when one is refused. */
  readonly addMany: (
    workspaceId: string,
    dataSourceId: string,
    rows: readonly RowValues[],
    options?: SdkWriteOptions,
  ) => Promise<RowList>;
  /** Changes only the given values. */
  readonly update: (
    workspaceId: string,
    dataSourceId: string,
    rowId: string,
    values: RowValues,
    options?: SdkWriteOptions,
  ) => Promise<DatabaseRow>;
  readonly delete: (
    workspaceId: string,
    dataSourceId: string,
    rowId: string,
    options?: SdkWriteOptions,
  ) => Promise<void>;
  /**
   * Changes 1 to 50 rows: all of them, or none when one is refused. The error then has the `index`
   * of the first item that failed.
   */
  readonly updateMany: (
    workspaceId: string,
    dataSourceId: string,
    items: readonly RowUpdate[],
    options?: SdkWriteOptions,
  ) => Promise<RowList>;
  /** Deletes 1 to 50 rows and their pages, with the same rules as `updateMany`. */
  readonly deleteMany: (
    workspaceId: string,
    dataSourceId: string,
    rowIds: readonly string[],
    options?: SdkWriteOptions,
  ) => Promise<void>;
  /** Adds a row with the same values and ` (copy)` after the title. The page content is not copied. */
  readonly duplicate: (
    workspaceId: string,
    dataSourceId: string,
    rowId: string,
    options?: SdkWriteOptions,
  ) => Promise<DatabaseRow>;
}

export function createRowsApi(send: SendRequest): RowsApi {
  return {
    async list(workspaceId, dataSourceId, query, options) {
      return read(
        send,
        {
          name: 'rows.list',
          path: rowsPath(workspaceId, dataSourceId),
          query: rowsParams(query),
          accepts: isRowList,
        },
        options,
      );
    },
    async listPage(workspaceId, dataSourceId, query, options) {
      return read(
        send,
        {
          name: 'rows.listPage',
          path: rowsPath(workspaceId, dataSourceId),
          query: rowsPageParams(query),
          accepts: isRowsPage,
        },
        options,
      );
    },
    async *all(workspaceId, dataSourceId, query, options) {
      const path = rowsPath(workspaceId, dataSourceId);
      yield* readAllRows(send, { name: 'rows.all', path, query: rowsParams(query) }, options);
    },
    async query(workspaceId, dataSourceId, query, options) {
      return read(
        send,
        {
          name: 'rows.query',
          path: `${rowsPath(workspaceId, dataSourceId)}/query`,
          json: rowsConfigPageBody(query),
          accepts: isRowsPage,
        },
        options,
      );
    },
    async *queryAll(workspaceId, dataSourceId, query, options) {
      const path = `${rowsPath(workspaceId, dataSourceId)}/query`;
      yield* readAllRows(
        send,
        { name: 'rows.queryAll', path, json: rowsConfigBody(query) },
        options,
      );
    },
    async count(workspaceId, dataSourceId, query, options) {
      return read(
        send,
        {
          name: 'rows.count',
          path: `${rowsPath(workspaceId, dataSourceId)}/count`,
          json: rowCountBody(query),
          accepts: isRowCount,
        },
        options,
      );
    },
    async get(workspaceId, dataSourceId, rowId, options) {
      return read(
        send,
        {
          name: 'rows.get',
          path: rowPath(workspaceId, dataSourceId, rowId),
          accepts: isDatabaseRow,
        },
        options,
      );
    },
    async add(workspaceId, dataSourceId, values, options) {
      return write(
        send,
        {
          name: 'rows.add',
          method: 'POST',
          path: rowsPath(workspaceId, dataSourceId),
          json: { values },
          accepts: isDatabaseRow,
        },
        options,
      );
    },
    async addMany(workspaceId, dataSourceId, rows, options) {
      return write(
        send,
        {
          name: 'rows.addMany',
          method: 'POST',
          path: `${dataSourcePath(workspaceId, dataSourceId)}/bulk-rows`,
          json: { items: rows.map((values) => ({ values })) },
          accepts: isRowList,
        },
        options,
      );
    },
    async update(workspaceId, dataSourceId, rowId, values, options) {
      return write(
        send,
        {
          name: 'rows.update',
          method: 'PATCH',
          path: rowPath(workspaceId, dataSourceId, rowId),
          json: { values },
          accepts: isDatabaseRow,
        },
        options,
      );
    },
    async delete(workspaceId, dataSourceId, rowId, options) {
      return write(
        send,
        {
          name: 'rows.delete',
          method: 'DELETE',
          path: rowPath(workspaceId, dataSourceId, rowId),
          accepts: isEmpty,
        },
        options,
      );
    },
    async updateMany(workspaceId, dataSourceId, items, options) {
      assertBulkSize('items', items);
      return write(
        send,
        {
          name: 'rows.updateMany',
          method: 'POST',
          path: `${dataSourcePath(workspaceId, dataSourceId)}/bulk-rows/update`,
          json: {
            items: items.map(({ rowId, values }, index) => ({
              rowId: checkedItemId(rowId, index),
              values,
            })),
          },
          itemErrors: true,
          accepts: isRowList,
        },
        options,
      );
    },
    async deleteMany(workspaceId, dataSourceId, rowIds, options) {
      assertBulkSize('rowIds', rowIds);
      return write(
        send,
        {
          name: 'rows.deleteMany',
          method: 'POST',
          path: `${dataSourcePath(workspaceId, dataSourceId)}/bulk-rows/delete`,
          json: { rowIds: rowIds.map(checkedItemId) },
          itemErrors: true,
          accepts: isEmpty,
        },
        options,
      );
    },
    async duplicate(workspaceId, dataSourceId, rowId, options) {
      return write(
        send,
        {
          name: 'rows.duplicate',
          method: 'POST',
          path: `${rowPath(workspaceId, dataSourceId, rowId)}/duplicate`,
          accepts: isDatabaseRow,
        },
        options,
      );
    },
  };
}

interface AllRowsRead {
  readonly name: string;
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  /** For a path that takes the query as a body. */
  readonly json?: Readonly<Record<string, unknown>>;
}

/** Reads the pages of `path` one by one and yields each row ID once. */
export async function* readAllRows(
  send: SendRequest,
  { name, path, query, json }: AllRowsRead,
  options?: SdkReadOptions,
): AsyncGenerator<DatabaseRow, void, undefined> {
  const seen = new Set<string>();
  let offset: number | null = 0;

  while (offset !== null) {
    const part = { limit: LARGEST_PAGE, offset };
    const page: RowsPage = await read(
      send,
      {
        name,
        path,
        ...(json === undefined
          ? { query: { ...query, ...pageParams(part) } }
          : { json: { ...json, ...part } }),
        accepts: isRowsPage,
      },
      options,
    );
    if (page.nextOffset !== null && page.nextOffset <= offset) {
      throw new NotNoteError(
        'invalid_response',
        `${name} received a nextOffset that does not grow`,
      );
    }

    for (const row of page.rows) {
      options?.signal?.throwIfAborted();
      if (!seen.has(row.id)) {
        seen.add(row.id);
        yield row;
      }
    }
    offset = page.nextOffset;
  }
}

function rowsPath(workspaceId: string, dataSourceId: string): string {
  return `${dataSourcePath(workspaceId, dataSourceId)}/rows`;
}

function rowPath(workspaceId: string, dataSourceId: string, rowId: string): string {
  return `${rowsPath(workspaceId, dataSourceId)}/${checkedId('rowId', rowId)}`;
}

function assertBulkSize(name: string, items: readonly unknown[]): void {
  if (!Array.isArray(items) || items.length > MOST_CHANGED_ROWS) {
    throw new NotNoteError(
      'invalid_input',
      `${name} must be a list of at most ${MOST_CHANGED_ROWS} items`,
    );
  }
}

/** Like `checkedId`, with the `index` of the item in the error. */
function checkedItemId(rowId: string, index: number): string {
  try {
    return checkedId(`rowId of the item with index ${index}`, rowId);
  } catch (error) {
    throw error instanceof NotNoteError ? Object.assign(error, { index }) : error;
  }
}

function isText(value: unknown): value is string {
  return typeof value === 'string';
}

function isRowValue(value: unknown): value is RowValue {
  return (
    isText(value) || Number.isFinite(value) || typeof value === 'boolean' || isListOf(value, isText)
  );
}

function isDatabaseRow(value: unknown): value is DatabaseRow {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['pageId'] === 'string' &&
    isRecord(value['values']) &&
    Object.values(value['values']).every(isRowValue)
  );
}

function isRowList(value: unknown): value is RowList {
  return isRecord(value) && isListOf(value['rows'], isDatabaseRow);
}

export function isRowsPage(value: unknown): value is RowsPage {
  return (
    isRecord(value) &&
    (value['nextOffset'] === null || Number.isSafeInteger(value['nextOffset'])) &&
    isRowList(value)
  );
}

export function isRowCount(value: unknown): value is RowCount {
  return isRecord(value) && Number.isSafeInteger(value['count']) && Number(value['count']) >= 0;
}
