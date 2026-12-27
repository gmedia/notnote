import { NotNoteError } from '@notnote/shared';

export const DATABASE_PROPERTY_TYPES = ['title', 'text', 'number', 'checkbox'] as const;
export type DatabasePropertyType = (typeof DATABASE_PROPERTY_TYPES)[number];

export const ROW_FILTER_OPS = ['eq', 'contains', 'gt', 'lt'] as const;
export type RowFilterOp = (typeof ROW_FILTER_OPS)[number];
export type RowSortOrder = 'asc' | 'desc';

export const MAX_DATABASE_PROPERTIES = 30;
export const DATABASE_TITLE_MAX_LENGTH = 200;
export const PROPERTY_NAME_MAX_LENGTH = 100;
export const ROW_TITLE_MAX_LENGTH = 500;
export const ROW_TEXT_MAX_LENGTH = 20_000;
export const MAX_ROWS_LIMIT = 200;
export const NUMBER_QUERY_PATTERN = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

export interface CreateDatabasePropertyInput {
  readonly name: string;
  readonly type: DatabasePropertyType;
}

export interface CreateDatabaseInput {
  readonly title: string;
  readonly properties: readonly CreateDatabasePropertyInput[];
}

export interface DatabasePropertyDto {
  readonly name: string;
  readonly type: DatabasePropertyType;
  readonly position: number;
}

export interface CreatedDatabaseDto {
  readonly id: string;
  readonly dataSourceId: string;
  readonly title: string;
  readonly properties: readonly DatabasePropertyDto[];
}

export interface DatabaseRowDto {
  readonly id: string;
  readonly pageId: string;
  readonly values: Record<string, unknown>;
}

export interface ListRowsFilterInput {
  readonly prop: string;
  readonly op: string;
  readonly value: string;
}

export interface ListRowsSortInput {
  readonly prop: string;
  readonly order: string;
}

export interface ListRowsQuery {
  readonly filter?: ListRowsFilterInput;
  readonly sort?: ListRowsSortInput;
}

export interface ListRowsResult {
  readonly rows: readonly DatabaseRowDto[];
}

export interface DatabaseRowsStore {
  createDatabase(
    userId: string,
    workspaceId: string,
    input: CreateDatabaseInput,
  ): Promise<CreatedDatabaseDto>;
  addRow(
    userId: string,
    workspaceId: string,
    dataSourceId: string,
    values: Record<string, unknown>,
  ): Promise<DatabaseRowDto>;
  listRows(
    userId: string,
    workspaceId: string,
    dataSourceId: string,
    query: ListRowsQuery,
  ): Promise<ListRowsResult>;
}

export type ValidatedListRowsFilter =
  | { readonly prop: string; readonly kind: 'text_eq' | 'text_contains'; readonly value: string }
  | {
      readonly prop: string;
      readonly kind: 'number_eq' | 'number_gt' | 'number_lt';
      readonly value: number;
    }
  | { readonly prop: string; readonly kind: 'boolean_eq'; readonly value: 'true' | 'false' };

export interface ValidatedListRowsQuery {
  readonly filter?: ValidatedListRowsFilter;
  readonly sort?: { readonly prop: string; readonly order: RowSortOrder };
}

export interface CompiledListRowsSql {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface ValidatedRowValues {
  readonly values: Record<string, unknown>;
  readonly pageTitle: string;
}

export type DatabaseRowsMembershipChecker = (
  userId: string,
  workspaceId: string,
) => Promise<void> | void;

export interface InMemoryDatabaseRowsWorkspaceSeed {
  readonly id: string;
  readonly memberIds: readonly string[];
}

export interface InMemoryDatabaseRowsStoreOptions {
  readonly checkMembership?: DatabaseRowsMembershipChecker;
  readonly workspaces?: readonly InMemoryDatabaseRowsWorkspaceSeed[];
  readonly createId?: () => string;
}

export interface InMemoryDatabaseRowsSnapshot {
  readonly databases: readonly {
    readonly id: string;
    readonly workspaceId: string;
    readonly title: string;
  }[];
  readonly dataSources: readonly {
    readonly id: string;
    readonly workspaceId: string;
    readonly databaseId: string;
    readonly title: string;
  }[];
  readonly properties: readonly {
    readonly workspaceId: string;
    readonly dataSourceId: string;
    readonly name: string;
    readonly type: DatabasePropertyType;
    readonly position: number;
  }[];
  readonly pages: readonly {
    readonly id: string;
    readonly workspaceId: string;
    readonly title: string;
    readonly parentId: null;
    readonly kind: 'database_row';
  }[];
  readonly rows: readonly {
    readonly id: string;
    readonly workspaceId: string;
    readonly dataSourceId: string;
    readonly pageId: string;
    readonly values: Record<string, unknown>;
  }[];
}

export interface InMemoryDatabaseRowsStore extends DatabaseRowsStore {
  snapshot(): InMemoryDatabaseRowsSnapshot;
}

export type QueryParamsReader = Pick<URLSearchParams, 'get'>;

const DATABASE_PROPERTY_TYPE_SET: ReadonlySet<string> = new Set<string>(DATABASE_PROPERTY_TYPES);
const ROW_FILTER_OP_SET: ReadonlySet<string> = new Set<string>(ROW_FILTER_OPS);

const LIST_ROWS_BASE_SQL =
  'SELECT r.id, r.page_id, r.values FROM rows r WHERE r.workspace_id = $1 AND r.data_source_id = $2';

export function isDatabasePropertyType(value: unknown): value is DatabasePropertyType {
  return typeof value === 'string' && DATABASE_PROPERTY_TYPE_SET.has(value);
}

export function isRowFilterOp(value: unknown): value is RowFilterOp {
  return typeof value === 'string' && ROW_FILTER_OP_SET.has(value);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function validateCreateDatabaseInput(input: unknown): CreateDatabaseInput {
  if (!isPlainObject(input)) {
    throw new NotNoteError('invalid_body', 'Request body must be a JSON object');
  }
  const title = input['title'];
  if (
    typeof title !== 'string' ||
    title.length < 1 ||
    title.length > DATABASE_TITLE_MAX_LENGTH ||
    title.includes('\u0000')
  ) {
    throw new NotNoteError(
      'invalid_body',
      'title must be a string of 1 to 200 characters without NUL',
    );
  }
  const rawProperties = input['properties'];
  if (
    !Array.isArray(rawProperties) ||
    rawProperties.length < 1 ||
    rawProperties.length > MAX_DATABASE_PROPERTIES
  ) {
    throw new NotNoteError('invalid_body', 'properties must be an array of 1 to 30 items');
  }
  const seenNames = new Set<string>();
  const properties: CreateDatabasePropertyInput[] = [];
  let titleCount = 0;
  for (const rawProp of rawProperties) {
    if (!isPlainObject(rawProp)) {
      throw new NotNoteError('invalid_body', 'Each property must be a JSON object');
    }
    const name = rawProp['name'];
    if (
      typeof name !== 'string' ||
      name.length < 1 ||
      name.length > PROPERTY_NAME_MAX_LENGTH ||
      name.trim().length === 0 ||
      name.includes('\u0000')
    ) {
      throw new NotNoteError(
        'invalid_body',
        'Property name must be a non-blank string of 1 to 100 characters without NUL',
      );
    }
    const type = rawProp['type'];
    if (!isDatabasePropertyType(type)) {
      throw new NotNoteError(
        'invalid_body',
        'Property type must be title, text, number, or checkbox',
      );
    }
    if (seenNames.has(name)) {
      throw new NotNoteError('invalid_body', 'Property names must be unique');
    }
    seenNames.add(name);
    if (type === 'title') {
      titleCount += 1;
    }
    properties.push({ name, type });
  }
  if (titleCount !== 1) {
    throw new NotNoteError('invalid_body', 'properties must contain exactly one title property');
  }
  return { title, properties };
}

export function validateRowValues(
  values: unknown,
  propertyTypesByName: ReadonlyMap<string, string>,
): ValidatedRowValues {
  if (!isPlainObject(values)) {
    throw new NotNoteError('invalid_body', 'values must be a plain object');
  }
  let titlePropName: string | undefined;
  for (const [name, type] of propertyTypesByName) {
    if (type === 'title') {
      titlePropName = name;
      break;
    }
  }

  const entries: [string, unknown][] = [];
  let pageTitle = '';
  for (const [key, rawValue] of Object.entries(values)) {
    const propType = propertyTypesByName.get(key);
    if (propType === undefined) {
      throw new NotNoteError('invalid_body', `Unknown property name in values: ${key}`);
    }
    switch (propType) {
      case 'title': {
        if (
          typeof rawValue !== 'string' ||
          rawValue.length < 1 ||
          rawValue.length > ROW_TITLE_MAX_LENGTH ||
          rawValue.includes('\u0000')
        ) {
          throw new NotNoteError(
            'invalid_body',
            'title value must be a string of 1 to 500 characters without NUL',
          );
        }
        entries.push([key, rawValue]);
        if (key === titlePropName) {
          pageTitle = rawValue;
        }
        break;
      }
      case 'text': {
        if (
          typeof rawValue !== 'string' ||
          rawValue.length > ROW_TEXT_MAX_LENGTH ||
          rawValue.includes('\u0000')
        ) {
          throw new NotNoteError(
            'invalid_body',
            'text value must be a string of 0 to 20000 characters without NUL',
          );
        }
        entries.push([key, rawValue]);
        break;
      }
      case 'number': {
        if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
          throw new NotNoteError('invalid_body', 'number value must be a finite number');
        }
        entries.push([key, rawValue]);
        break;
      }
      case 'checkbox': {
        if (typeof rawValue !== 'boolean') {
          throw new NotNoteError('invalid_body', 'checkbox value must be a boolean');
        }
        entries.push([key, rawValue]);
        break;
      }
      default:
        throw new NotNoteError('invalid_body', 'Property type is not supported for row values');
    }
  }
  return { values: Object.fromEntries(entries), pageTitle };
}

function validateFilter(
  prop: string,
  op: string,
  value: string,
  propType: string | undefined,
): ValidatedListRowsFilter {
  if (propType === undefined) {
    throw new NotNoteError('invalid_query', 'filterProp is not a property of this data source');
  }
  if (!isRowFilterOp(op)) {
    throw new NotNoteError('invalid_query', 'op must be eq, contains, gt, or lt');
  }
  if (typeof value !== 'string' || value.includes('\u0000')) {
    throw new NotNoteError('invalid_query', 'Filter value must be a string without NUL characters');
  }
  switch (propType) {
    case 'title':
    case 'text':
      if (op === 'eq') {
        return { prop, kind: 'text_eq', value };
      }
      if (op === 'contains') {
        return { prop, kind: 'text_contains', value };
      }
      throw new NotNoteError('invalid_query', 'title and text filters support only eq or contains');
    case 'number': {
      if (!NUMBER_QUERY_PATTERN.test(value) || !Number.isFinite(Number(value))) {
        throw new NotNoteError('invalid_query', 'number filter value must be a finite number');
      }
      const num = Number(value);
      if (op === 'eq') {
        return { prop, kind: 'number_eq', value: num };
      }
      if (op === 'gt') {
        return { prop, kind: 'number_gt', value: num };
      }
      if (op === 'lt') {
        return { prop, kind: 'number_lt', value: num };
      }
      throw new NotNoteError('invalid_query', 'number filters support only eq, gt, or lt');
    }
    case 'checkbox': {
      if (op !== 'eq') {
        throw new NotNoteError('invalid_query', 'checkbox filters support only eq');
      }
      if (value !== 'true' && value !== 'false') {
        throw new NotNoteError('invalid_query', 'checkbox filter value must be true or false');
      }
      return { prop, kind: 'boolean_eq', value };
    }
    default:
      throw new NotNoteError('invalid_query', 'Property type is not supported for filtering');
  }
}

export function validateListRowsQuery(
  propertyTypesByName: ReadonlyMap<string, string>,
  query: ListRowsQuery,
): ValidatedListRowsQuery {
  let filter: ValidatedListRowsFilter | undefined;
  if (query.filter !== undefined) {
    filter = validateFilter(
      query.filter.prop,
      query.filter.op,
      query.filter.value,
      propertyTypesByName.get(query.filter.prop),
    );
  }

  let sort: { readonly prop: string; readonly order: RowSortOrder } | undefined;
  if (query.sort !== undefined) {
    const sortProp = query.sort.prop;
    const sortType = propertyTypesByName.get(sortProp);
    if (sortType === undefined || (sortType !== 'title' && sortType !== 'text')) {
      throw new NotNoteError('invalid_query', 'sortProp must name a title or text property');
    }
    if (query.sort.order !== 'asc' && query.sort.order !== 'desc') {
      throw new NotNoteError('invalid_query', 'order must be asc or desc');
    }
    sort = { prop: sortProp, order: query.sort.order };
  }

  return {
    ...(filter === undefined ? {} : { filter }),
    ...(sort === undefined ? {} : { sort }),
  };
}

export function parseListRowsQueryParams(searchParams: QueryParamsReader): ListRowsQuery {
  const filterPropRaw = searchParams.get('filterProp');
  const opRaw = searchParams.get('op');
  const valueRaw = searchParams.get('value');
  const sortPropRaw = searchParams.get('sortProp');
  const orderRaw = searchParams.get('order');

  let order: RowSortOrder = 'asc';
  if (orderRaw !== null) {
    if (orderRaw !== 'asc' && orderRaw !== 'desc') {
      throw new NotNoteError('invalid_query', 'order must be asc or desc');
    }
    order = orderRaw;
  }

  if (opRaw !== null && !isRowFilterOp(opRaw)) {
    throw new NotNoteError('invalid_query', 'op must be eq, contains, gt, or lt');
  }
  if (valueRaw !== null && valueRaw.includes('\u0000')) {
    throw new NotNoteError('invalid_query', 'value must not contain NUL characters');
  }

  let filter: ListRowsFilterInput | undefined;
  if (filterPropRaw !== null) {
    if (opRaw === null) {
      throw new NotNoteError('invalid_query', 'op is required when filterProp is given');
    }
    if (valueRaw === null) {
      throw new NotNoteError('invalid_query', 'value is required when filterProp is given');
    }
    filter = { prop: filterPropRaw, op: opRaw, value: valueRaw };
  } else if (opRaw !== null || valueRaw !== null) {
    throw new NotNoteError('invalid_query', 'filterProp is required when op or value is given');
  }

  const sort: ListRowsSortInput | undefined =
    sortPropRaw === null ? undefined : { prop: sortPropRaw, order };

  return {
    ...(filter === undefined ? {} : { filter }),
    ...(sort === undefined ? {} : { sort }),
  };
}

export function buildListRowsSql(
  workspaceId: string,
  dataSourceId: string,
  query: ValidatedListRowsQuery,
): CompiledListRowsSql {
  let sql = LIST_ROWS_BASE_SQL;
  const params: unknown[] = [workspaceId, dataSourceId];

  if (query.filter !== undefined) {
    const filter = query.filter;
    sql = sql + ' AND ';
    switch (filter.kind) {
      case 'text_eq':
        sql = sql + '(r.values ->> $3) = $4';
        params.push(filter.prop, filter.value);
        break;
      case 'text_contains':
        sql = sql + 'position(lower($4) in lower(r.values ->> $3)) > 0';
        params.push(filter.prop, filter.value);
        break;
      case 'number_eq':
        sql = sql + "jsonb_typeof(r.values -> $3) = 'number' AND (r.values ->> $3)::numeric = $4";
        params.push(filter.prop, String(filter.value));
        break;
      case 'number_gt':
        sql = sql + "jsonb_typeof(r.values -> $3) = 'number' AND (r.values ->> $3)::numeric > $4";
        params.push(filter.prop, String(filter.value));
        break;
      case 'number_lt':
        sql = sql + "jsonb_typeof(r.values -> $3) = 'number' AND (r.values ->> $3)::numeric < $4";
        params.push(filter.prop, String(filter.value));
        break;
      case 'boolean_eq':
        sql = sql + "jsonb_typeof(r.values -> $3) = 'boolean' AND (r.values ->> $3) = $4";
        params.push(filter.prop, filter.value);
        break;
    }
  }

  const hasFilter = query.filter !== undefined;
  if (query.sort === undefined) {
    sql = sql + ' ORDER BY r.id ASC';
  } else if (query.sort.order === 'desc') {
    sql =
      sql +
      (hasFilter
        ? ' ORDER BY (r.values ->> $5) DESC, r.id ASC'
        : ' ORDER BY (r.values ->> $3) DESC, r.id ASC');
    params.push(query.sort.prop);
  } else {
    sql =
      sql +
      (hasFilter
        ? ' ORDER BY (r.values ->> $5) ASC, r.id ASC'
        : ' ORDER BY (r.values ->> $3) ASC, r.id ASC');
    params.push(query.sort.prop);
  }

  sql = sql + ' LIMIT 200';
  return { sql, params };
}
