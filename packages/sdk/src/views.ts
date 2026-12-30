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
  checkedViewConfig,
  isViewConfig,
  pageParams,
  type PageQuery,
  type ViewConfig,
} from './row-query.js';
import {
  isRowCount,
  isRowsPage,
  readAllRows,
  type DatabaseRow,
  type RowCount,
  type RowsPage,
} from './rows.js';

export interface DatabaseView {
  readonly id: string;
  readonly dataSourceId: string;
  readonly name: string;
  readonly config: ViewConfig;
  readonly position: number;
}

export interface DatabaseViewList {
  readonly views: readonly DatabaseView[];
}

export interface ViewInput {
  readonly name: string;
  /** Without it, a new view has no filters and sorts, and an existing view keeps its own. */
  readonly config?: ViewConfig | undefined;
}

export interface ViewsApi {
  readonly list: (
    workspaceId: string,
    dataSourceId: string,
    options?: SdkReadOptions,
  ) => Promise<DatabaseViewList>;
  readonly create: (
    workspaceId: string,
    dataSourceId: string,
    input: ViewInput,
    options?: SdkWriteOptions,
  ) => Promise<DatabaseView>;
  /** Replaces the name, and the whole config when it is given. */
  readonly update: (
    workspaceId: string,
    dataSourceId: string,
    viewId: string,
    input: ViewInput,
    options?: SdkWriteOptions,
  ) => Promise<DatabaseView>;
  /** Copies the config of a view to a new view with another name. */
  readonly duplicate: (
    workspaceId: string,
    dataSourceId: string,
    viewId: string,
    name: string,
    options?: SdkWriteOptions,
  ) => Promise<DatabaseView>;
  readonly delete: (
    workspaceId: string,
    dataSourceId: string,
    viewId: string,
    options?: SdkWriteOptions,
  ) => Promise<void>;
  /** Returns one page of the rows, with the filters and sorts of the view applied. */
  readonly rows: (
    workspaceId: string,
    dataSourceId: string,
    viewId: string,
    query?: PageQuery,
    options?: SdkReadOptions,
  ) => Promise<RowsPage>;
  /**
   * Reads all rows of the view, one page at a time, with the same rules as `rows.all`: the options
   * apply to each request, and rows can be missed when others change the data or the view meanwhile.
   */
  readonly allRows: (
    workspaceId: string,
    dataSourceId: string,
    viewId: string,
    options?: SdkReadOptions,
  ) => AsyncGenerator<DatabaseRow, void, undefined>;
  /** Counts the rows that match the filters of the view, with the same rules as `rows.count`. */
  readonly countRows: (
    workspaceId: string,
    dataSourceId: string,
    viewId: string,
    options?: SdkReadOptions,
  ) => Promise<RowCount>;
}

export function createViewsApi(send: SendRequest): ViewsApi {
  return {
    async list(workspaceId, dataSourceId, options) {
      return read(
        send,
        {
          name: 'views.list',
          path: viewsPath(workspaceId, dataSourceId),
          accepts: isDatabaseViewList,
        },
        options,
      );
    },
    async create(workspaceId, dataSourceId, input, options) {
      return write(
        send,
        {
          name: 'views.create',
          method: 'POST',
          path: viewsPath(workspaceId, dataSourceId),
          json: viewBody(input),
          accepts: isDatabaseView,
        },
        options,
      );
    },
    async update(workspaceId, dataSourceId, viewId, input, options) {
      return write(
        send,
        {
          name: 'views.update',
          method: 'PUT',
          path: viewPath(workspaceId, dataSourceId, viewId),
          json: viewBody(input),
          accepts: isDatabaseView,
        },
        options,
      );
    },
    async duplicate(workspaceId, dataSourceId, viewId, name, options) {
      return write(
        send,
        {
          name: 'views.duplicate',
          method: 'POST',
          path: `${viewPath(workspaceId, dataSourceId, viewId)}/duplicate`,
          json: { name },
          accepts: isDatabaseView,
        },
        options,
      );
    },
    async delete(workspaceId, dataSourceId, viewId, options) {
      return write(
        send,
        {
          name: 'views.delete',
          method: 'DELETE',
          path: viewPath(workspaceId, dataSourceId, viewId),
          accepts: isEmpty,
        },
        options,
      );
    },
    async rows(workspaceId, dataSourceId, viewId, query, options) {
      return read(
        send,
        {
          name: 'views.rows',
          path: viewRowsPath(workspaceId, dataSourceId, viewId),
          query: pageParams(query),
          accepts: isRowsPage,
        },
        options,
      );
    },
    async *allRows(workspaceId, dataSourceId, viewId, options) {
      const path = viewRowsPath(workspaceId, dataSourceId, viewId);
      yield* readAllRows(send, { name: 'views.allRows', path }, options);
    },
    async countRows(workspaceId, dataSourceId, viewId, options) {
      return read(
        send,
        {
          name: 'views.countRows',
          path: `${viewRowsPath(workspaceId, dataSourceId, viewId)}/count`,
          accepts: isRowCount,
        },
        options,
      );
    },
  };
}

function viewsPath(workspaceId: string, dataSourceId: string): string {
  return `${dataSourcePath(workspaceId, dataSourceId)}/views`;
}

function viewPath(workspaceId: string, dataSourceId: string, viewId: string): string {
  return `${viewsPath(workspaceId, dataSourceId)}/${checkedId('viewId', viewId)}`;
}

function viewRowsPath(workspaceId: string, dataSourceId: string, viewId: string): string {
  return `${viewPath(workspaceId, dataSourceId, viewId)}/rows`;
}

function viewBody({ name, config }: ViewInput): Readonly<Record<string, unknown>> {
  return { name, ...(config !== undefined && { config: checkedViewConfig(config) }) };
}

function isDatabaseView(value: unknown): value is DatabaseView {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['dataSourceId'] === 'string' &&
    typeof value['name'] === 'string' &&
    isViewConfig(value['config']) &&
    Number.isInteger(value['position'])
  );
}

function isDatabaseViewList(value: unknown): value is DatabaseViewList {
  return isRecord(value) && isListOf(value['views'], isDatabaseView);
}
