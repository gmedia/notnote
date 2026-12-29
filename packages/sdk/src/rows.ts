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
  rowsPageParams,
  rowsParams,
  type RowsPageQuery,
  type RowsQuery,
} from './row-query.js';

const LARGEST_PAGE = 200;

export type RowValue = string | number | boolean | readonly string[];

/** Values by property name. A property without a value is left out. */
export type RowValues = Readonly<Record<string, RowValue>>;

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
  };
}

interface AllRowsRead {
  readonly name: string;
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
}

/** Reads the pages of `path` one by one and yields each row ID once. */
export async function* readAllRows(
  send: SendRequest,
  { name, path, query }: AllRowsRead,
  options?: SdkReadOptions,
): AsyncGenerator<DatabaseRow, void, undefined> {
  const seen = new Set<string>();
  let offset: number | null = 0;

  while (offset !== null) {
    const page: RowsPage = await read(
      send,
      {
        name,
        path,
        query: { ...query, ...pageParams({ limit: LARGEST_PAGE, offset }) },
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
