import { NotNoteError } from '@notnote/shared';
import {
  checkedId,
  dataSourcePath,
  invalidResponse,
  isEmpty,
  isListOf,
  isRecord,
  read,
  write,
  writeBytes,
  type ExchangeRequest,
  type SdkReadOptions,
  type SdkWriteOptions,
  type SendRequest,
  type WorkspaceWriteOptions,
} from './api-call.js';
import { fileNameOfDisposition } from './files.js';
import {
  pageParams,
  rowCountBody,
  rowsConfigBody,
  rowsConfigPageBody,
  rowsPageParams,
  rowsParams,
  type RowCountQuery,
  type RowFilter,
  type RowsConfigPageQuery,
  type RowsConfigQuery,
  type RowsPageQuery,
  type RowsQuery,
  type RowSort,
} from './row-query.js';
import {
  isAnsweredValue,
  type NewRowValues,
  type RowChanges,
  type RowValues,
} from './row-values.js';

const LARGEST_PAGE = 200;
const MOST_CHANGED_ROWS = 50;
const MAX_EXPORT_ROWS = 50_000;
const MAX_EXPORT_OFFSET = 1_000_000;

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

export interface ExportCsvOptions extends SdkReadOptions {
  readonly filter?: RowFilter | undefined;
  readonly sort?: RowSort | undefined;
  /** From 1 to 50,000. 50,000 by default. */
  readonly limit?: number | undefined;
  /** From 0 to 1,000,000. 0 by default. */
  readonly offset?: number | undefined;
  /** `true` by default. `false` sends `escape=none`, so formula prefixes stay unguarded. */
  readonly escape?: boolean | undefined;
}

export interface CsvExportResult {
  readonly csv: string;
  readonly truncated: boolean;
  readonly fileName: string | null;
}

export interface ImportCsvOptions extends SdkWriteOptions {
  /** `false` by default on the API. With `true`, one failed row creates no rows. */
  readonly atomic?: boolean | undefined;
  /** Header of the CSV column to use for titles when no column maps to the title property. */
  readonly titleColumn?: string | undefined;
}

export interface CsvImportFailure {
  /** Data row number, starting at 1 below the header row. */
  readonly row: number;
  readonly reason: string;
}

export interface CsvImportResult {
  readonly created: number;
  readonly failed: number;
  readonly skippedColumns: readonly string[];
  readonly failures: readonly CsvImportFailure[];
  readonly warnings: readonly string[];
}

export interface DuplicateRowsOptions extends SdkWriteOptions {
  /** From 1 to 100 row IDs. The API deduplicates and lowercases them. */
  readonly rowIds: readonly string[];
}

export interface WorkspaceDuplicateRowsOptions
  extends WorkspaceWriteOptions, DuplicateRowsOptions {}

export interface DuplicateRowsCreated {
  readonly rowId: string;
  readonly pageId: string;
}

export interface DuplicateRowsFailure {
  readonly rowId: string;
  readonly reason: string;
}

export interface DuplicateRowsResult {
  /** New rows in deduplicated request order. */
  readonly created: readonly DuplicateRowsCreated[];
  /** Requested IDs that are not visible rows of this data source. */
  readonly skipped: number;
  /** Rows whose page content could not be copied. */
  readonly failures: readonly DuplicateRowsFailure[];
}

export interface DuplicateRowMethod {
  /** Adds a row with the same values and ` (copy)` after the title. The page content is not copied. */
  (
    workspaceId: string,
    dataSourceId: string,
    rowId: string,
    options?: SdkWriteOptions,
  ): Promise<DatabaseRow>;
  /**
   * Duplicates the selected rows and copies their page content. `workspaceId` travels in the
   * options, like `pages.duplicate`. Never repeated automatically.
   */
  (dataSourceId: string, options: WorkspaceDuplicateRowsOptions): Promise<DuplicateRowsResult>;
  /** Duplicates the selected rows with the other row methods' workspace-first call shape. */
  (
    workspaceId: string,
    dataSourceId: string,
    options: DuplicateRowsOptions,
  ): Promise<DuplicateRowsResult>;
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
  /**
   * Downloads the data source as CSV from `GET .../rows.csv`, with its `x-truncated` flag and the
   * file name from `content-disposition`. Retries transient failures like other reads.
   */
  readonly exportCsv: (
    workspaceId: string,
    dataSourceId: string,
    options?: ExportCsvOptions,
  ) => Promise<CsvExportResult>;
  /**
   * Imports CSV rows with `POST .../rows.csv` and a `text/csv; charset=utf-8` body. A string is
   * encoded as UTF-8. Never repeated automatically.
   */
  readonly importCsv: (
    workspaceId: string,
    dataSourceId: string,
    csv: string | Uint8Array,
    options?: ImportCsvOptions,
  ) => Promise<CsvImportResult>;
  readonly get: (
    workspaceId: string,
    dataSourceId: string,
    rowId: string,
    options?: SdkReadOptions,
  ) => Promise<DatabaseRow>;
  readonly add: (
    workspaceId: string,
    dataSourceId: string,
    values: NewRowValues,
    options?: SdkWriteOptions,
  ) => Promise<DatabaseRow>;
  /** Adds 1 to 50 rows: all of them, or none when one is refused. */
  readonly addMany: (
    workspaceId: string,
    dataSourceId: string,
    rows: readonly NewRowValues[],
    options?: SdkWriteOptions,
  ) => Promise<RowList>;
  /** Changes only the given values. The list of a relation replaces all links that are visible. */
  readonly update: (
    workspaceId: string,
    dataSourceId: string,
    rowId: string,
    values: RowChanges,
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
  readonly duplicate: DuplicateRowMethod;
}

export function createRowsApi(send: SendRequest, exchange: ExchangeRequest): RowsApi {
  async function duplicate(
    workspaceId: string,
    dataSourceId: string,
    rowId: string,
    options?: SdkWriteOptions,
  ): Promise<DatabaseRow>;
  async function duplicate(
    dataSourceId: string,
    options: WorkspaceDuplicateRowsOptions,
  ): Promise<DuplicateRowsResult>;
  async function duplicate(
    workspaceId: string,
    dataSourceId: string,
    options: DuplicateRowsOptions,
  ): Promise<DuplicateRowsResult>;
  async function duplicate(
    first: string,
    second: string | DuplicateRowsOptions | WorkspaceDuplicateRowsOptions,
    third?: string | DuplicateRowsOptions,
    fourth?: SdkWriteOptions,
  ): Promise<DatabaseRow | DuplicateRowsResult> {
    if (typeof second === 'object' && second !== null) {
      const workspaceId = 'workspaceId' in second ? second.workspaceId : '';
      return duplicateRows(send, workspaceId, first, second);
    }
    if (typeof second !== 'string') {
      throw new NotNoteError('invalid_input', 'options must be an object');
    }
    if (typeof third === 'object' && third !== null) {
      return duplicateRows(send, first, second, third);
    }
    return duplicateRow(send, first, second, typeof third === 'string' ? third : '', fourth);
  }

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
    async exportCsv(workspaceId, dataSourceId, options = {}) {
      if (typeof options !== 'object' || options === null) {
        throw new NotNoteError('invalid_input', 'options must be an object');
      }
      const { signal = null, timeoutMs, maxRetries } = options;
      const answer = await exchange(`${rowsPath(workspaceId, dataSourceId)}.csv`, {
        method: 'GET',
        responseType: 'bytes',
        query: exportCsvParams(options),
        signal,
        timeoutMs,
        maxRetries,
      });
      if (answer.status !== 200 || !(answer.value instanceof Uint8Array)) {
        throw invalidResponse('rows.exportCsv');
      }
      const headers = answer.headers;
      const rawTruncated = headers?.get('x-truncated') ?? null;
      if (rawTruncated !== null && rawTruncated !== 'true' && rawTruncated !== 'false') {
        throw invalidResponse('rows.exportCsv');
      }
      return {
        csv: decodeCsv(answer.value, 'rows.exportCsv'),
        truncated: rawTruncated === 'true',
        fileName: fileNameOfDisposition(headers?.get('content-disposition') ?? null),
      };
    },
    async importCsv(workspaceId, dataSourceId, csv, options = {}) {
      if (typeof options !== 'object' || options === null) {
        throw new NotNoteError('invalid_input', 'options must be an object');
      }
      const { atomic, titleColumn, signal, timeoutMs } = options;
      if (atomic !== undefined && typeof atomic !== 'boolean') {
        throw new NotNoteError('invalid_input', 'atomic must be a boolean');
      }
      if (titleColumn !== undefined && typeof titleColumn !== 'string') {
        throw new NotNoteError('invalid_input', 'titleColumn must be a string');
      }
      if (typeof csv !== 'string' && !(csv instanceof Uint8Array)) {
        throw new NotNoteError('invalid_input', 'csv must be a string or Uint8Array');
      }
      const path = `${rowsPath(workspaceId, dataSourceId)}.csv`;
      const body = typeof csv === 'string' ? new TextEncoder().encode(csv) : csv;
      const query: Record<string, string> = {
        ...(atomic !== undefined && { atomic: String(atomic) }),
        ...(titleColumn !== undefined && { titleColumn }),
      };
      return writeBytes(
        send,
        {
          name: 'rows.importCsv',
          path,
          body,
          headers: { 'content-type': 'text/csv; charset=utf-8' },
          ...(Object.keys(query).length > 0 && { query }),
          accepts: isCsvImportResult,
        },
        { signal, timeoutMs },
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
    duplicate,
  };
}

function duplicateRow(
  send: SendRequest,
  workspaceId: string,
  dataSourceId: string,
  rowId: string,
  options: SdkWriteOptions | undefined,
): Promise<DatabaseRow> {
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
}

function duplicateRows(
  send: SendRequest,
  workspaceId: string,
  dataSourceId: string,
  options: DuplicateRowsOptions,
): Promise<DuplicateRowsResult> {
  if (typeof options !== 'object' || options === null) {
    throw new NotNoteError('invalid_input', 'options must be an object');
  }
  const path = `${rowsPath(workspaceId, dataSourceId)}/duplicate`;
  const { rowIds, signal, timeoutMs } = options;
  if (!Array.isArray(rowIds)) {
    throw new NotNoteError('invalid_input', 'rowIds must be a list of row IDs');
  }
  const ids = Array.from(rowIds, checkedItemId);
  return write(
    send,
    {
      name: 'rows.duplicate',
      method: 'POST',
      path,
      json: { rowIds: ids },
      accepts: isDuplicateRowsResult,
    },
    { signal, timeoutMs },
  );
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

function isDatabaseRow(value: unknown): value is DatabaseRow {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['pageId'] === 'string' &&
    isRecord(value['values']) &&
    Object.values(value['values']).every(isAnsweredValue)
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

function exportCsvParams(options: ExportCsvOptions): Readonly<Record<string, string>> {
  const { filter, sort, limit, offset, escape } = options;
  if (escape !== undefined && typeof escape !== 'boolean') {
    throw new NotNoteError('invalid_query', 'escape must be a boolean');
  }
  if (
    limit !== undefined &&
    (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_EXPORT_ROWS)
  ) {
    throw new NotNoteError(
      'invalid_query',
      `limit must be a whole number from 1 to ${MAX_EXPORT_ROWS}`,
    );
  }
  if (
    offset !== undefined &&
    (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_EXPORT_OFFSET)
  ) {
    throw new NotNoteError(
      'invalid_query',
      `offset must be a whole number from 0 to ${MAX_EXPORT_OFFSET}`,
    );
  }
  return {
    ...rowsParams({ filter, sort }),
    ...(limit !== undefined && { limit: String(limit) }),
    ...(offset !== undefined && { offset: String(offset) }),
    ...(escape === false && { escape: 'none' }),
  };
}

function decodeCsv(bytes: Uint8Array, name: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw invalidResponse(name);
  }
}

function isCsvImportFailure(value: unknown): value is CsvImportFailure {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value['row']) &&
    Number(value['row']) >= 1 &&
    typeof value['reason'] === 'string'
  );
}

function isCsvImportResult(value: unknown): value is CsvImportResult {
  return (
    isRecord(value) &&
    isNonNegativeInteger(value['created']) &&
    isNonNegativeInteger(value['failed']) &&
    isListOf(value['skippedColumns'], isText) &&
    isListOf(value['failures'], isCsvImportFailure) &&
    isListOf(value['warnings'], isText)
  );
}

function isDuplicateRowsCreated(value: unknown): value is DuplicateRowsCreated {
  return (
    isRecord(value) && typeof value['rowId'] === 'string' && typeof value['pageId'] === 'string'
  );
}

function isDuplicateRowsFailure(value: unknown): value is DuplicateRowsFailure {
  return (
    isRecord(value) && typeof value['rowId'] === 'string' && typeof value['reason'] === 'string'
  );
}

function isDuplicateRowsResult(value: unknown): value is DuplicateRowsResult {
  return (
    isRecord(value) &&
    isListOf(value['created'], isDuplicateRowsCreated) &&
    isNonNegativeInteger(value['skipped']) &&
    isListOf(value['failures'], isDuplicateRowsFailure)
  );
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isText(value: unknown): value is string {
  return typeof value === 'string';
}
