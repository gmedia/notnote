import { NotNoteError } from '@notnote/shared';

export const DATABASE_PROPERTY_TYPES = ['title', 'text', 'number', 'checkbox'] as const;
export type DatabasePropertyType = (typeof DATABASE_PROPERTY_TYPES)[number];
export const ROW_FILTER_OPS = ['eq', 'contains', 'gt', 'lt'] as const;
export type RowFilterOp = (typeof ROW_FILTER_OPS)[number];
export type RowSortOrder = 'asc' | 'desc';
export const NUMBER_QUERY_PATTERN = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

export type RowValues = Record<string, unknown>;
export type CreateDatabasePropertyInput = { name: string; type: DatabasePropertyType };
export type CreateDatabaseInput = { title: string; properties: CreateDatabasePropertyInput[] };
export type DatabasePropertyDto = { name: string; type: DatabasePropertyType; position: number };
export type CreatedDatabaseDto = {
  id: string;
  dataSourceId: string;
  title: string;
  properties: DatabasePropertyDto[];
};
export type DatabaseRowDto = { id: string; pageId: string; values: RowValues };
export type ListRowsFilterInput = { prop: string; op: string; value: string };
export type ListRowsSortInput = { prop: string; order: string };
export type ListRowsQuery = { filter?: ListRowsFilterInput; sort?: ListRowsSortInput };
export type ListRowsResult = { rows: readonly DatabaseRowDto[] };

export interface DatabaseRowsStore {
  createDatabase(
    userId: string,
    ws: string,
    body: CreateDatabaseInput,
  ): Promise<CreatedDatabaseDto>;
  addRow(userId: string, ws: string, ds: string, values: RowValues): Promise<DatabaseRowDto>;
  listRows(userId: string, ws: string, ds: string, query: ListRowsQuery): Promise<ListRowsResult>;
  listDatabases?(userId: string, ws: string): Promise<readonly CreatedDatabaseDto[]>;
}

type Kind = 'text_eq' | 'text_contains' | 'number_eq' | 'number_gt' | 'number_lt' | 'boolean_eq';
export type ValidatedListRowsFilter = { prop: string; kind: Kind; value: string | number };
export type ListRowsSort = { prop: string; order: RowSortOrder };
export type ValidatedListRowsQuery = { filter?: ValidatedListRowsFilter; sort?: ListRowsSort };
export type CompiledListRowsSql = { sql: string; params: readonly unknown[] };
export type ValidatedRowValues = { values: RowValues; pageTitle: string };

const TYPE_SET: ReadonlySet<string> = new Set<string>(DATABASE_PROPERTY_TYPES);
const OP_SET: ReadonlySet<string> = new Set<string>(ROW_FILTER_OPS);
const NUL = String.fromCharCode(0);
const BASE_SQL =
  'SELECT r.id, r.page_id, r.values FROM rows r WHERE r.workspace_id = $1 AND r.data_source_id = $2';

function bad(code: string, message: string): never {
  throw new NotNoteError(code, message);
}

export function isDatabasePropertyType(value: unknown): value is DatabasePropertyType {
  return typeof value === 'string' && TYPE_SET.has(value);
}

export function isRowFilterOp(value: unknown): value is RowFilterOp {
  return typeof value === 'string' && OP_SET.has(value);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasUnpairedSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function isCleanLength(v: unknown, min: number, max: number): v is string {
  return (
    typeof v === 'string' &&
    v.length >= min &&
    v.length <= max &&
    !v.includes(NUL) &&
    !hasUnpairedSurrogate(v)
  );
}

export function validateCreateDatabaseInput(input: unknown): CreateDatabaseInput {
  if (!isPlainObject(input)) return bad('invalid_body', 'Body must be an object');
  const title = input['title'];
  if (!isCleanLength(title, 1, 200)) return bad('invalid_body', 'Invalid title');
  const rawProps = input['properties'];
  if (!Array.isArray(rawProps) || rawProps.length < 1 || rawProps.length > 30)
    return bad('invalid_body', 'properties 1..30');
  const seen = new Set<string>();
  const properties: CreateDatabasePropertyInput[] = [];
  for (const item of rawProps) {
    if (!isPlainObject(item)) return bad('invalid_body', 'Prop must be object');
    const { name, type } = item;
    if (!isCleanLength(name, 1, 100) || name.trim() === '')
      return bad('invalid_body', 'Invalid name');
    if (!isDatabasePropertyType(type)) return bad('invalid_body', 'Bad type');
    if (seen.has(name)) return bad('invalid_body', 'Duplicate name');
    seen.add(name);
    properties.push({ name, type });
  }
  if (properties.filter((p) => p.type === 'title').length !== 1)
    return bad('invalid_body', 'Need 1 title prop');
  return { title, properties };
}

function isValidRowValue(type: string, v: unknown): boolean {
  if (type === 'title') return isCleanLength(v, 1, 500);
  if (type === 'text') return isCleanLength(v, 0, 20_000);
  if (type === 'number') return typeof v === 'number' && Number.isFinite(v);
  if (type === 'checkbox') return typeof v === 'boolean';
  return false;
}

export function validateRowValues(
  values: unknown,
  types: ReadonlyMap<string, string>,
): ValidatedRowValues {
  if (!isPlainObject(values)) return bad('invalid_body', 'values must be object');
  const entries: [string, unknown][] = [];
  for (const [key, v] of Object.entries(values)) {
    const type = types.get(key);
    if (type === undefined || !isValidRowValue(type, v))
      return bad('invalid_body', 'Bad value: ' + key);
    entries.push([key, v]);
  }
  let pageTitle = '';
  for (const [name, type] of types) {
    if (type !== 'title') continue;
    const found = entries.find(([k]) => k === name)?.[1];
    if (typeof found === 'string') pageTitle = found;
    break;
  }
  return { values: Object.fromEntries(entries), pageTitle };
}

function validateFilter(
  prop: string,
  op: string,
  value: string,
  propType: string | undefined,
): ValidatedListRowsFilter {
  if (propType === undefined) return bad('invalid_query', 'Unknown filterProp');
  if (!isRowFilterOp(op)) return bad('invalid_query', 'Bad op');
  if (value.includes(NUL)) return bad('invalid_query', 'NUL in value');
  if (propType === 'title' || propType === 'text') {
    if (op === 'eq' || op === 'contains')
      return { prop, kind: op === 'eq' ? 'text_eq' : 'text_contains', value };
    return bad('invalid_query', 'Bad text op');
  }
  if (propType === 'number') {
    if (!NUMBER_QUERY_PATTERN.test(value) || !Number.isFinite(Number(value)))
      return bad('invalid_query', 'Bad number value');
    const kind =
      op === 'eq' ? 'number_eq' : op === 'gt' ? 'number_gt' : op === 'lt' ? 'number_lt' : null;
    if (kind === null) return bad('invalid_query', 'Bad number op');
    return { prop, kind, value: Number(value) };
  }
  if (propType === 'checkbox') {
    if (op !== 'eq' || (value !== 'true' && value !== 'false'))
      return bad('invalid_query', 'Bad checkbox filter');
    return { prop, kind: 'boolean_eq', value };
  }
  return bad('invalid_query', 'Bad filter prop type');
}

export function validateListRowsQuery(
  types: ReadonlyMap<string, string>,
  query: ListRowsQuery,
): ValidatedListRowsQuery {
  const f = query.filter;
  const filter =
    f === undefined ? undefined : validateFilter(f.prop, f.op, f.value, types.get(f.prop));
  let sort: ListRowsSort | undefined;
  if (query.sort !== undefined) {
    const t = types.get(query.sort.prop);
    if (t !== 'title' && t !== 'text') return bad('invalid_query', 'sortProp');
    if (query.sort.order !== 'asc' && query.sort.order !== 'desc')
      return bad('invalid_query', 'Bad order');
    sort = { prop: query.sort.prop, order: query.sort.order };
  }
  return { ...(filter === undefined ? {} : { filter }), ...(sort === undefined ? {} : { sort }) };
}

export function parseListRowsQueryParams(sp: Pick<URLSearchParams, 'get'>): ListRowsQuery {
  const filterProp = sp.get('filterProp');
  const op = sp.get('op');
  const value = sp.get('value');
  const sortProp = sp.get('sortProp');
  const orderRaw = sp.get('order');
  const badOrder = orderRaw !== null && orderRaw !== 'asc' && orderRaw !== 'desc';
  if (badOrder) return bad('invalid_query', 'Bad order');
  const order: RowSortOrder = orderRaw === 'desc' ? 'desc' : 'asc';
  if (op !== null && !isRowFilterOp(op)) return bad('invalid_query', 'Bad op');
  if (value !== null && value.includes(NUL)) return bad('invalid_query', 'NUL in value');
  let filter: ListRowsFilterInput | undefined;
  if (filterProp !== null) {
    if (op === null || value === null) return bad('invalid_query', 'op and value required');
    filter = { prop: filterProp, op, value };
  } else if (op !== null || value !== null) {
    return bad('invalid_query', 'filterProp required with op/value');
  }
  const sort: ListRowsSortInput | undefined =
    sortProp === null ? undefined : { prop: sortProp, order };
  return { ...(filter === undefined ? {} : { filter }), ...(sort === undefined ? {} : { sort }) };
}

function filterFragment(filter: ValidatedListRowsFilter): string {
  switch (filter.kind) {
    case 'text_eq':
      return '(r.values ->> $3) = $4';
    case 'text_contains':
      return 'position(lower($4) in lower(r.values ->> $3)) > 0';
    case 'number_eq':
      return "jsonb_typeof(r.values -> $3) = 'number' AND (r.values ->> $3)::numeric = $4";
    case 'number_gt':
      return "jsonb_typeof(r.values -> $3) = 'number' AND (r.values ->> $3)::numeric > $4";
    case 'number_lt':
      return "jsonb_typeof(r.values -> $3) = 'number' AND (r.values ->> $3)::numeric < $4";
    case 'boolean_eq':
      return "jsonb_typeof(r.values -> $3) = 'boolean' AND (r.values ->> $3) = $4";
  }
}

export function buildListRowsSql(
  wsId: string,
  dsId: string,
  query: ValidatedListRowsQuery,
): CompiledListRowsSql {
  const params: unknown[] = [wsId, dsId];
  let sql = BASE_SQL;
  const f = query.filter;
  if (f !== undefined) {
    sql += ' AND ' + filterFragment(f);
    const numeric = f.kind === 'number_eq' || f.kind === 'number_gt' || f.kind === 'number_lt';
    params.push(f.prop, numeric ? String(f.value) : f.value);
  }
  if (query.sort === undefined) {
    sql += ' ORDER BY r.id ASC';
  } else {
    const dir = query.sort.order === 'desc' ? ' DESC, r.id ASC' : ' ASC, r.id ASC';
    sql += (f === undefined ? ' ORDER BY (r.values ->> $3)' : ' ORDER BY (r.values ->> $5)') + dir;
    params.push(query.sort.prop);
  }
  return { sql: sql + ' LIMIT 200', params };
}
