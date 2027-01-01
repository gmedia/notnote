import { isAddColumnType } from './add-column-model.js';
import type { AddColumnType } from './add-column-model.js';
import { ApiClientError, isValidStubSubject } from './api.js';
import { databaseChanges } from './database-changes.js';

export type DatabaseType = AddColumnType;
export interface DatabasePropertyOptionDto {
  readonly name: string;
  readonly color?: string;
}
export interface DatabasePropertyConfigDto {
  readonly options?: readonly DatabasePropertyOptionDto[];
  readonly format?: string;
  readonly dataSourceId?: string;
  readonly limit?: string;
  readonly relation?: string;
  readonly property?: string;
  readonly function?: string;
  readonly expression?: string;
  readonly [key: string]: unknown;
}
export interface PropertyConfigUpdateOptions {
  readonly renames?: readonly { readonly from: string; readonly to: string }[];
  readonly removeFromRows?: boolean;
}
export interface DatabasePropertyDto {
  readonly name: string;
  readonly type: DatabaseType;
  readonly position: number;
  /** Column settings such as option order; custom stores may omit it. */
  readonly config?: DatabasePropertyConfigDto;
}
export interface DatabaseItemDto {
  readonly id: string;
  readonly dataSourceId: string;
  readonly title: string;
  readonly properties: readonly DatabasePropertyDto[];
  /** The page that contains it. Missing at the top level, and while this user cannot read the page. */
  readonly parentId?: string;
}
export interface DatabaseRowDto {
  readonly id: string;
  readonly pageId: string;
  readonly values: Record<string, unknown>;
}
export interface CreateDatabaseRequest {
  readonly title: string;
  readonly properties: Array<{ name: string; type: DatabaseType }>;
  /** A page that this user can edit. Without it the database is at the top level. */
  readonly parentId?: string;
}
export interface RowFilterParams {
  readonly filterProp?: string;
  readonly op?: string;
  readonly value?: string;
  readonly sortProp?: string;
  readonly order?: 'asc' | 'desc';
}
export interface RowsPageRequest {
  readonly limit: number;
  readonly offset: number;
}
export interface DatabaseRowsPage {
  readonly rows: readonly DatabaseRowDto[];
  readonly nextOffset: number | null;
}

export interface DatabaseViewFilterDto {
  readonly prop: string;
  readonly op: string;
  readonly value?: string;
}
export interface DatabaseViewSortDto {
  readonly prop: string;
  readonly order: 'asc' | 'desc';
}
export interface DatabaseViewLayoutDto {
  type: string;
  groupBy?: string | undefined;
  hidden?: readonly string[] | undefined;
  widths?: Readonly<Record<string, number>> | undefined;
  wrap?: boolean | undefined;
}
export interface DatabaseViewConfigDto {
  readonly filters: readonly DatabaseViewFilterDto[];
  readonly sorts: readonly DatabaseViewSortDto[];
  layout?: DatabaseViewLayoutDto | undefined;
}
export interface DatabaseViewDto {
  readonly id: string;
  readonly dataSourceId: string;
  readonly name: string;
  readonly config: DatabaseViewConfigDto;
  readonly position: number;
}
export interface CreateDatabaseViewRequest {
  readonly name: string;
  readonly config: DatabaseViewConfigDto;
}
export interface UpdateDatabaseViewRequest {
  readonly name: string;
  /** Left out, the stored config stays as it is. */
  readonly config?: DatabaseViewConfigDto;
}

export type RowValues = Record<string, unknown>;
export interface BulkRowUpdate {
  readonly rowId: string;
  readonly values: RowValues;
}
interface DatabaseClientOptions {
  readonly workspaceId: string;
  readonly subject: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}
export interface DatabaseClient {
  listDatabases(): Promise<readonly DatabaseItemDto[]>;
  createDatabase(input: CreateDatabaseRequest): Promise<DatabaseItemDto>;
  renameDatabase(databaseId: string, title: string): Promise<DatabaseItemDto>;
  addRow(dataSourceId: string, values: RowValues): Promise<DatabaseRowDto>;
  getRow(dataSourceId: string, rowId: string): Promise<DatabaseRowDto>;
  updateRow(dataSourceId: string, rowId: string, values: RowValues): Promise<DatabaseRowDto>;
  deleteRow(dataSourceId: string, rowId: string): Promise<void>;
  /** Changes all rows or none. The error of one row has its position as `index`. */
  bulkUpdateRows(dataSourceId: string, items: readonly BulkRowUpdate[]): Promise<void>;
  /** Deletes all rows or none, like `bulkUpdateRows`. */
  bulkDeleteRows(dataSourceId: string, rowIds: readonly string[]): Promise<void>;
  listRows(dataSourceId: string, params?: RowFilterParams): Promise<readonly DatabaseRowDto[]>;
  listRowsPage(
    dataSourceId: string,
    params: RowFilterParams | undefined,
    page: RowsPageRequest,
  ): Promise<DatabaseRowsPage>;
  /** The server applies every filter and sort of the stored view. */
  listViewRowsPage(
    dataSourceId: string,
    viewId: string,
    page: RowsPageRequest,
  ): Promise<DatabaseRowsPage>;
  /** The server applies filters and sorts that are not saved. */
  queryRowsPage(
    dataSourceId: string,
    config: DatabaseViewConfigDto,
    page: RowsPageRequest,
  ): Promise<DatabaseRowsPage>;
  /** Counts the rows that match every filter. */
  countRows(dataSourceId: string, filters: readonly DatabaseViewFilterDto[]): Promise<number>;
  /** Counts the rows that match every filter of the stored view. */
  countViewRows(dataSourceId: string, viewId: string): Promise<number>;
  addProperty(
    dataSourceId: string,
    input: {
      readonly name: string;
      readonly type: DatabaseType;
      readonly config?: DatabasePropertyConfigDto;
    },
  ): Promise<DatabasePropertyDto>;
  reorderProperties(
    dataSourceId: string,
    names: readonly string[],
  ): Promise<readonly DatabasePropertyDto[]>;
  renameProperty(
    dataSourceId: string,
    propertyName: string,
    name: string,
  ): Promise<DatabasePropertyDto>;
  updatePropertyConfig(
    dataSourceId: string,
    propertyName: string,
    config: DatabasePropertyConfigDto,
    options?: PropertyConfigUpdateOptions,
  ): Promise<DatabasePropertyDto>;
  /** Deletes the values of the column in every row too. They cannot be restored. */
  deleteProperty(dataSourceId: string, propertyName: string): Promise<void>;
  listViews(dataSourceId: string): Promise<readonly DatabaseViewDto[]>;
  createView(dataSourceId: string, input: CreateDatabaseViewRequest): Promise<DatabaseViewDto>;
  updateView(
    dataSourceId: string,
    viewId: string,
    input: UpdateDatabaseViewRequest,
  ): Promise<DatabaseViewDto>;
  duplicateView(dataSourceId: string, viewId: string, name: string): Promise<DatabaseViewDto>;
  deleteView(dataSourceId: string, viewId: string): Promise<void>;
  reorderViews?(ds: string, ids: readonly string[]): Promise<readonly DatabaseViewDto[]>;
}

export function buildRowsQuery(params?: RowFilterParams): string {
  const sp = new URLSearchParams();
  const filterProp = params?.filterProp;
  if (filterProp !== undefined && filterProp !== '') {
    sp.set('filterProp', filterProp);
    sp.set('op', params?.op ?? 'eq');
    sp.set('value', params?.value ?? '');
  }
  const sortProp = params?.sortProp;
  if (sortProp !== undefined && sortProp !== '') {
    sp.set('sortProp', sortProp);
    sp.set('order', params?.order ?? 'asc');
  }
  return sp.toString();
}

export function renderCellValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value.join(', ');
  }
  return '';
}

export function buildCreateDatabaseInput(
  title: string,
  optionalNames: { readonly text?: string; readonly number?: string; readonly checkbox?: string },
): CreateDatabaseRequest {
  const properties: Array<{ name: string; type: DatabaseType }> = [{ name: 'Name', type: 'title' }];
  for (const key of ['text', 'number', 'checkbox'] as const) {
    const trimmedName = optionalNames[key]?.trim() ?? '';
    if (trimmedName !== '') properties.push({ name: trimmedName, type: key });
  }
  return { title, properties };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPropertyDto(value: unknown): value is DatabasePropertyDto {
  return (
    isRecord(value) &&
    typeof value['name'] === 'string' &&
    isAddColumnType(value['type']) &&
    Number.isInteger(value['position']) &&
    (value['config'] === undefined || isRecord(value['config']))
  );
}

function isDatabaseItemDto(value: unknown): value is DatabaseItemDto {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['dataSourceId'] === 'string' &&
    typeof value['title'] === 'string' &&
    Array.isArray(value['properties'])
  );
}

/** A database without a usable parent is still a database, so a bad one only loses its place. */
function withReadableParent(database: DatabaseItemDto): DatabaseItemDto {
  const { parentId, ...rest } = database;
  const isPlaced = typeof parentId === 'string' && parentId !== '';
  return isPlaced || !('parentId' in database) ? database : rest;
}

function isRowDto(value: unknown): value is DatabaseRowDto {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['pageId'] === 'string' &&
    isRecord(value['values'])
  );
}

function isRowsPage(value: unknown): value is DatabaseRowsPage {
  if (!isRecord(value) || !Array.isArray(value['rows'])) return false;
  const nextOffset = value['nextOffset'];
  return (
    nextOffset === null ||
    (typeof nextOffset === 'number' && Number.isInteger(nextOffset) && nextOffset >= 0)
  );
}

function isViewFilterDto(value: unknown): value is DatabaseViewFilterDto {
  return (
    isRecord(value) &&
    typeof value['prop'] === 'string' &&
    typeof value['op'] === 'string' &&
    (value['value'] === undefined || typeof value['value'] === 'string')
  );
}

function isViewSortDto(value: unknown): value is DatabaseViewSortDto {
  return (
    isRecord(value) &&
    typeof value['prop'] === 'string' &&
    (value['order'] === 'asc' || value['order'] === 'desc')
  );
}

function isViewConfigDto(value: unknown): value is DatabaseViewConfigDto {
  return (
    isRecord(value) &&
    Array.isArray(value['filters']) &&
    value['filters'].every(isViewFilterDto) &&
    Array.isArray(value['sorts']) &&
    value['sorts'].every(isViewSortDto) &&
    (value['layout'] === undefined || isRecord(value['layout']))
  );
}

function isViewDto(value: unknown): value is DatabaseViewDto {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['dataSourceId'] === 'string' &&
    typeof value['name'] === 'string' &&
    isViewConfigDto(value['config']) &&
    Number.isInteger(value['position'])
  );
}

async function parseErrorMessage(res: Response): Promise<{
  message: string;
  code: string | null;
  index: number | null;
  issues: readonly { readonly position: number; readonly message: string }[];
}> {
  const text = await res.text().catch(() => '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    parsed = undefined;
  }
  if (isRecord(parsed) && isRecord(parsed['error'])) {
    const errorBody = parsed['error'];
    const message = errorBody['message'];
    const code = errorBody['code'];
    const index = errorBody['index'];
    const rawIssues = errorBody['issues'];
    const issues = Array.isArray(rawIssues)
      ? rawIssues.flatMap((item) => {
          if (!isRecord(item)) return [];
          const position = item['position'];
          const issueMessage = item['message'];
          if (
            typeof position !== 'number' ||
            !Number.isInteger(position) ||
            position < 0 ||
            typeof issueMessage !== 'string' ||
            issueMessage === ''
          ) {
            return [];
          }
          return [{ position, message: issueMessage }];
        })
      : [];
    return {
      message:
        typeof message === 'string' && message.length > 0
          ? message
          : `Request failed with status ${res.status}`,
      code: typeof code === 'string' ? code : null,
      index: typeof index === 'number' && Number.isInteger(index) && index >= 0 ? index : null,
      issues,
    };
  }
  return {
    message: `Request failed with status ${res.status}`,
    code: null,
    index: null,
    issues: [],
  };
}

export function createDatabaseClient(options: DatabaseClientOptions): DatabaseClient {
  const subject = options.subject;
  if (!isValidStubSubject(subject)) throw new Error('Invalid stub subject');
  const workspaceId = options.workspaceId;
  const rawBase = options.baseUrl ?? '';
  let baseEnd = rawBase.length;
  while (baseEnd > 0 && rawBase.charCodeAt(baseEnd - 1) === 47) baseEnd -= 1;
  const base = rawBase.slice(0, baseEnd);
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  const request = async (path: string, method: Method, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer stub:${subject}`,
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new ApiClientError('Could not reach the API', 0, 'network_error');
    }
    if (!res.ok) {
      const failure = await parseErrorMessage(res);
      throw new ApiClientError(
        failure.message,
        res.status,
        failure.code,
        failure.index,
        failure.issues,
      );
    }
    return res;
  };
  const send = (path: string, method: Method, body?: unknown): Promise<Response> =>
    method === 'GET'
      ? request(path, method)
      : databaseChanges.watch({ workspaceId, subject }, () => request(path, method, body));
  const requestJson = async <T>(
    path: string,
    method: 'GET' | 'POST' | 'PATCH' | 'PUT',
    body?: unknown,
  ): Promise<T> => {
    const res = await send(path, method, body);
    const data: unknown = await res.json();
    return data as T;
  };
  const requestVoid = async (
    path: string,
    method: 'DELETE' | 'POST',
    body?: unknown,
  ): Promise<void> => {
    const res = await send(path, method, body);
    if (res.status === 204) return;
    await res.text();
    if (res.status !== 200) {
      throw new ApiClientError(
        `The API returned an unexpected status ${res.status}`,
        res.status,
        'invalid_response',
      );
    }
  };
  const databasesPath = `/v1/workspaces/${encodeURIComponent(workspaceId)}/databases`;
  const dataSourcePath = (dataSourceId: string): string =>
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/data-sources/${encodeURIComponent(dataSourceId)}`;
  const rowsPath = (dataSourceId: string): string => `${dataSourcePath(dataSourceId)}/rows`;
  const rowPath = (dataSourceId: string, rowId: string): string =>
    `${rowsPath(dataSourceId)}/${encodeURIComponent(rowId)}`;
  const propertyPath = (dataSourceId: string, propertyName: string): string => {
    // URL parsers drop these two path segments, even when they are encoded.
    if (propertyName === '.' || propertyName === '..') {
      const message = `The API cannot change a column with the name "${propertyName}"`;
      throw new ApiClientError(message, 0, 'unsupported_name');
    }
    return `${dataSourcePath(dataSourceId)}/properties/${encodeURIComponent(propertyName)}`;
  };
  const viewsPath = (dataSourceId: string): string => `${dataSourcePath(dataSourceId)}/views`;
  const viewPath = (dataSourceId: string, viewId: string): string =>
    `${viewsPath(dataSourceId)}/${encodeURIComponent(viewId)}`;
  const requestView = async (
    path: string,
    method: 'POST' | 'PUT',
    body: unknown,
  ): Promise<DatabaseViewDto> => {
    const view = await requestJson<unknown>(path, method, body);
    if (!isViewDto(view)) {
      const status = method === 'POST' ? 201 : 200;
      throw new ApiClientError('The API returned an invalid view', status, 'invalid_response');
    }
    return view;
  };
  const readProperty = (created: unknown, status: number): DatabasePropertyDto => {
    if (!isPropertyDto(created)) {
      throw new ApiClientError('The API returned an invalid column', status, 'invalid_response');
    }
    return {
      name: created.name,
      type: created.type,
      position: created.position,
      ...(created.config === undefined ? {} : { config: created.config }),
    };
  };
  const readRowsPage = (body: unknown): DatabaseRowsPage => {
    if (!isRowsPage(body)) {
      throw new ApiClientError('The API returned invalid rows', 200, 'invalid_response');
    }
    return { rows: body.rows, nextOffset: body.nextOffset };
  };
  const readCount = async (res: Response): Promise<number> => {
    const body: unknown = await res.json().catch(() => null);
    const count: unknown = isRecord(body) ? body['count'] : undefined;
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
      throw new ApiClientError('The API returned an invalid count', 200, 'invalid_response');
    }
    return count;
  };
  const requestRowsPage = async (
    path: string,
    query: URLSearchParams,
    page: RowsPageRequest,
  ): Promise<DatabaseRowsPage> => {
    query.set('limit', String(page.limit));
    query.set('offset', String(page.offset));
    return readRowsPage(await requestJson<unknown>(`${path}?${query}`, 'GET'));
  };
  return {
    listDatabases: async () => {
      const b = await requestJson<{ databases: readonly DatabaseItemDto[] }>(databasesPath, 'GET');
      return b.databases.map(withReadableParent);
    },
    createDatabase: async (input) =>
      withReadableParent(await requestJson<DatabaseItemDto>(databasesPath, 'POST', input)),
    renameDatabase: async (databaseId, title) => {
      const path = `${databasesPath}/${encodeURIComponent(databaseId)}`;
      const renamed = await requestJson<unknown>(path, 'PATCH', { title });
      if (!isDatabaseItemDto(renamed)) {
        throw new ApiClientError('The API returned an invalid database', 200, 'invalid_response');
      }
      return withReadableParent(renamed);
    },
    addRow: (dataSourceId, values) =>
      requestJson<DatabaseRowDto>(rowsPath(dataSourceId), 'POST', { values }),
    getRow: async (dataSourceId, rowId) => {
      const row = await requestJson<unknown>(rowPath(dataSourceId, rowId), 'GET');
      if (!isRowDto(row)) {
        throw new ApiClientError('The API returned an invalid row', 200, 'invalid_response');
      }
      return row;
    },
    updateRow: (dataSourceId, rowId, values) =>
      requestJson<DatabaseRowDto>(rowPath(dataSourceId, rowId), 'PATCH', { values }),
    deleteRow: (dataSourceId, rowId) => requestVoid(rowPath(dataSourceId, rowId), 'DELETE'),
    bulkUpdateRows: (dataSourceId, items) =>
      requestVoid(`${dataSourcePath(dataSourceId)}/bulk-rows/update`, 'POST', { items }),
    bulkDeleteRows: (dataSourceId, rowIds) =>
      requestVoid(`${dataSourcePath(dataSourceId)}/bulk-rows/delete`, 'POST', { rowIds }),
    listRows: async (dataSourceId, params) => {
      const qs = buildRowsQuery(params);
      const path = rowsPath(dataSourceId) + (qs ? `?${qs}` : '');
      const b = await requestJson<{ rows: readonly DatabaseRowDto[] }>(path, 'GET');
      return b.rows;
    },
    listRowsPage: (dataSourceId, params, page) =>
      requestRowsPage(rowsPath(dataSourceId), new URLSearchParams(buildRowsQuery(params)), page),
    listViewRowsPage: (dataSourceId, viewId, page) =>
      requestRowsPage(`${viewPath(dataSourceId, viewId)}/rows`, new URLSearchParams(), page),
    queryRowsPage: async (dataSourceId, { filters, sorts }, { limit, offset }) => {
      // `request` throws the API error for every status that is not 2xx, as for all other calls.
      // `requestJson` would also report a failed POST as a lost change, but this one only reads.
      const body = { filters, sorts, limit, offset };
      const res = await request(`${rowsPath(dataSourceId)}/query`, 'POST', body);
      return readRowsPage(await res.json());
    },
    // Like `queryRowsPage`, this POST only reads, so a failure is not a lost change.
    countRows: async (dataSourceId, filters) =>
      readCount(await request(`${rowsPath(dataSourceId)}/count`, 'POST', { filters })),
    countViewRows: async (dataSourceId, viewId) =>
      readCount(await request(`${viewPath(dataSourceId, viewId)}/rows/count`, 'GET')),
    addProperty: async (dataSourceId, input) => {
      const path = `${dataSourcePath(dataSourceId)}/properties`;
      const created = await requestJson<unknown>(path, 'POST', input);
      return readProperty(created, 201);
    },
    reorderProperties: async (dataSourceId, names) => {
      const path = `${dataSourcePath(dataSourceId)}/properties-order`;
      const body = await requestJson<unknown>(path, 'PUT', { names });
      const properties: unknown = isRecord(body) ? body['properties'] : undefined;
      if (!Array.isArray(properties) || !properties.every(isPropertyDto)) {
        throw new ApiClientError('The API returned invalid columns', 200, 'invalid_response');
      }
      return properties;
    },
    renameProperty: async (dataSourceId, propertyName, name) => {
      const path = propertyPath(dataSourceId, propertyName);
      const renamed = await requestJson<unknown>(path, 'PATCH', { name });
      return readProperty(renamed, 200);
    },
    updatePropertyConfig: async (dataSourceId, propertyName, config, options) => {
      const path = `${propertyPath(dataSourceId, propertyName)}/config`;
      const body = {
        ...config,
        ...(options?.renames === undefined || options.renames.length === 0
          ? {}
          : { renames: options.renames }),
        ...(options?.removeFromRows === true ? { removeFromRows: true } : {}),
      };
      const updated = await requestJson<unknown>(path, 'PUT', body);
      return readProperty(updated, 200);
    },
    deleteProperty: async (dataSourceId, propertyName) =>
      requestVoid(propertyPath(dataSourceId, propertyName), 'DELETE'),
    listViews: async (dataSourceId) => {
      const body = await requestJson<unknown>(viewsPath(dataSourceId), 'GET');
      const views: unknown = isRecord(body) ? body['views'] : undefined;
      if (!Array.isArray(views) || !views.every(isViewDto)) {
        throw new ApiClientError('The API returned invalid views', 200, 'invalid_response');
      }
      return views;
    },
    createView: (dataSourceId, input) => requestView(viewsPath(dataSourceId), 'POST', input),
    updateView: (dataSourceId, viewId, input) =>
      requestView(viewPath(dataSourceId, viewId), 'PUT', input),
    duplicateView: (dataSourceId, viewId, name) =>
      requestView(`${viewPath(dataSourceId, viewId)}/duplicate`, 'POST', { name }),
    deleteView: (dataSourceId, viewId) => requestVoid(viewPath(dataSourceId, viewId), 'DELETE'),
    reorderViews: async (dataSourceId, viewIds) => {
      const body = await requestJson(`${viewsPath(dataSourceId)}-order`, 'PUT', {
        viewIds,
      });
      const views = isRecord(body) ? body['views'] : undefined;
      if (!Array.isArray(views) || !views.every(isViewDto))
        throw new ApiClientError('The API returned invalid views', 200, 'invalid_response');
      return views;
    },
  };
}
