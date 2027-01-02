import { isDeepStrictEqual } from 'node:util';
import {
  COMPUTED_PROPERTY_TYPES,
  databaseGrantLevelSql,
  livePageSql,
  pageGrantLevelSql,
} from '@notnote/db-engine';
import type { FormulaErrorCode } from '@notnote/db-engine';
import { ACCESS_LEVELS, type AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import { isRelativeDateRange, relativeDateRange, resolveRelativeDay } from './relative-dates.js';
import { MAX_PAGE_TITLE_LENGTH, isUuid } from './repository.js';

export const DATABASE_PROPERTY_TYPES = [
  'title',
  'text',
  'number',
  'checkbox',
  'select',
  'multi_select',
  'status',
  'date',
  'url',
  'email',
  'phone',
  'created_time',
  'last_edited_time',
  'relation',
  'rollup',
  'formula',
] as const;
export type DatabasePropertyType = (typeof DATABASE_PROPERTY_TYPES)[number];
export const ROW_FILTER_OPS = [
  'eq',
  'neq',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_empty',
  'is_not_empty',
  'within',
] as const;
export type RowFilterOp = (typeof ROW_FILTER_OPS)[number];
export const OPTION_COLORS = [
  'default',
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
] as const;
export type OptionColor = (typeof OPTION_COLORS)[number];
export const NUMBER_FORMATS = [
  'plain',
  'integer',
  'decimal2',
  'percent',
  'idr',
  'usd',
  'eur',
] as const;
export type NumberFormat = (typeof NUMBER_FORMATS)[number];
export type RowSortOrder = 'asc' | 'desc';
export const VIEW_LAYOUT_TYPES = ['table', 'board', 'list'] as const;
export type ViewLayoutType = (typeof VIEW_LAYOUT_TYPES)[number];
export const NUMBER_QUERY_PATTERN = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

export type RowValues = Record<string, unknown>;
/** Read-only columns. Their values come from the row itself and are never part of its stored values. */
export type TimePropertyType = Extract<DatabasePropertyType, 'created_time' | 'last_edited_time'>;
/** Both times of a row, in ISO 8601 in UTC with milliseconds. */
export type RowTimes = Readonly<Record<TimePropertyType, string>>;
export type PropertyOptionDto = { readonly name: string; readonly color: OptionColor };
export const RELATION_LIMITS = ['one', 'many'] as const;
/** The data source that the links of a column lead to. Without a limit, a row has many. */
export type RelationConfigDto = {
  readonly dataSourceId: string;
  readonly limit?: (typeof RELATION_LIMITS)[number];
};
/**
 * The value of a relation column in an answer. `hiddenCount` is the real number of links to rows that
 * the reader may not see. It says nothing about those rows, only that the links exist, and an editor
 * has to know it: hidden links stay when the others change, and they count for the limit.
 */
export type RelationValueDto = {
  readonly items: readonly { readonly rowId: string; readonly title: string }[];
  readonly hiddenCount: number;
};
export const ROLLUP_FUNCTIONS = [
  'count',
  'count_values',
  'count_unique',
  'sum',
  'average',
  'min',
  'max',
  'show_values',
  'percent_checked',
] as const;
export type RollupFunction = (typeof ROLLUP_FUNCTIONS)[number];
/** `relation` is a column of the same data source and `property` one of the data source it leads to. */
export type RollupConfigDto = {
  readonly relation: string;
  readonly property: string;
  readonly function: RollupFunction;
};
/** The value of a rollup column in an answer. It is `null` when there is nothing to compute. */
export type RollupValueDto =
  | { readonly type: 'number'; readonly value: number }
  | { readonly type: 'date'; readonly value: string }
  | { readonly type: 'list'; readonly value: readonly (string | number | boolean)[] }
  | null;
/** The syntax is that of `packages/db-engine/src/formula/README.md`. */
export type FormulaConfigDto = { readonly expression: string };
/**
 * The value of a formula column in an answer. An empty number or date is `null`. The `code` is one of
 * the engine, or `invalid_formula` when the stored expression is not valid any more.
 */
export type FormulaValueDto =
  | {
      readonly type: 'number' | 'text' | 'checkbox' | 'date' | 'list';
      readonly value: number | string | boolean | readonly string[] | null;
    }
  | { readonly type: 'error'; readonly code: FormulaErrorCode | 'invalid_formula' };
/** The row IDs to link, in order, by the name of the column. */
export type RowLinks = ReadonlyMap<string, readonly string[]>;
/**
 * `options` for `select`, `status` and `multi_select`, `format` for `number`, `dataSourceId` for
 * `relation`, `relation`, `property` and `function` for `rollup`, `expression` for `formula`, otherwise
 * no key.
 */
export type DatabasePropertyConfigDto =
  | { readonly options: readonly PropertyOptionDto[] }
  | { readonly format: NumberFormat }
  | RelationConfigDto
  | RollupConfigDto
  | FormulaConfigDto
  | Readonly<Record<string, never>>;
export type CreateDatabasePropertyInput = {
  name: string;
  type: DatabasePropertyType;
  config?: DatabasePropertyConfigDto;
};
export type CreateDatabaseInput = {
  title: string;
  properties: CreateDatabasePropertyInput[];
  /** The live page that holds the database. Omitted for a database at the workspace root. */
  parentId?: string;
};
export type DatabasePropertyDto = {
  name: string;
  type: DatabasePropertyType;
  position: number;
  /** Both built-in stores always set it. Custom stores from before this feature may not. */
  config?: DatabasePropertyConfigDto;
};
export type CreatedDatabaseDto = {
  id: string;
  dataSourceId: string;
  title: string;
  properties: DatabasePropertyDto[];
  /** The page that holds the database, only while it is live and the caller may read it. */
  readonly parentId?: string;
};
export type DatabaseRowDto = { id: string; pageId: string; values: RowValues };
export type DuplicateDatabaseOptions = { readonly includeRows: boolean };
/** One copied row page, paired with the source row page whose content it receives. */
export type DuplicateDatabaseRowCopy = {
  readonly sourcePageId: string;
  readonly pageId: string;
};
export type DuplicateDatabaseResult = {
  readonly database: CreatedDatabaseDto;
  readonly copiedRows: number;
  /** Rows not copied because the caller may not see them. */
  readonly skipped: number;
  readonly pageCopies: readonly DuplicateDatabaseRowCopy[];
};
/** One new row of a bulk duplicate, paired with the source row page whose content it receives. */
export type DuplicateRowsCreated = {
  readonly rowId: string;
  readonly pageId: string;
  readonly sourcePageId: string;
};
export type DuplicateRowsResult = {
  /** New rows in deduplicated request order. */
  readonly created: readonly DuplicateRowsCreated[];
  /** Requested IDs that are not visible rows of this data source. */
  readonly skipped: number;
};
/** Read-only outcome of checking which requested rows `duplicateRows` would copy. */
export type DuplicateRowsPreflight = {
  /** Requested IDs that are visible rows of this data source. */
  readonly copyable: number;
  /** Requested IDs that are not visible rows of this data source. */
  readonly skipped: number;
};
export type ListRowsFilterInput = { prop: string; op: string; value: string };
export type ListRowsSortInput = { prop: string; order: string };
export type ListRowsPage = { limit: number; offset: number };
export type ListRowsQuery = {
  filter?: ListRowsFilterInput;
  sort?: ListRowsSortInput;
  page?: ListRowsPage;
};
export type ListRowsResult = { rows: readonly DatabaseRowDto[]; nextOffset?: number | null };
export type ExportRowsQuery = {
  filter?: ListRowsFilterInput;
  sort?: ListRowsSortInput;
  limit: number;
  offset: number;
};
export type ExportRowsResult = {
  title: string;
  properties: readonly DatabasePropertyDto[];
  rows: readonly DatabaseRowDto[];
  truncated: boolean;
};
export type CsvImportOptions = {
  readonly titleColumn?: string;
  readonly atomic: boolean;
};
export type CsvImportFailure = { readonly row: number; readonly reason: string };
export type CsvImportResult = {
  readonly created: number;
  readonly failed: number;
  readonly skippedColumns: readonly string[];
  readonly failures: readonly CsvImportFailure[];
  readonly warnings: readonly string[];
};
export type DatabaseViewFilterDto = {
  readonly prop: string;
  readonly op: RowFilterOp;
  readonly value?: string;
};
export type DatabaseViewSortDto = {
  readonly prop: string;
  readonly order: RowSortOrder;
};
export type DatabaseViewLayoutDto = {
  readonly type: ViewLayoutType;
  /** The column of a board. No other type has one. */
  readonly groupBy?: string;
  readonly hidden?: readonly string[];
  readonly widths?: Readonly<Record<string, number>>;
  readonly wrap?: boolean;
};
export type DatabaseViewConfigDto = {
  readonly filters: readonly DatabaseViewFilterDto[];
  readonly sorts: readonly DatabaseViewSortDto[];
  /** Both built-in stores always set it in a view. Custom stores from before this feature may not. */
  readonly layout?: DatabaseViewLayoutDto;
};
/** Filters and sorts that are not saved. They follow the rules of a view config, and always page. */
export type RowsQueryInput = Omit<DatabaseViewConfigDto, 'layout'> & {
  readonly page: ListRowsPage;
};
/** What to count: filters that are not saved, or the config of a saved view. */
export type RowCountSource = Pick<DatabaseViewConfigDto, 'filters'> | { readonly viewId: string };
export type DatabaseViewDto = {
  readonly id: string;
  readonly dataSourceId: string;
  readonly name: string;
  readonly config: DatabaseViewConfigDto;
  readonly position: number;
};
export type DatabaseGrantDto = {
  readonly databaseId: string;
  readonly userId: string;
  readonly level: AccessLevel;
};
export type DatabaseGroupGrantDto = {
  readonly databaseId: string;
  readonly groupId: string;
  readonly level: AccessLevel;
};
export type ParsedViewBody = { name: string; hasConfig: boolean; config: unknown };

export interface DatabaseRowsStore {
  /** Replaces the config, together with the row and view values of renamed and removed options. */
  updatePropertyConfig?(
    userId: string,
    ws: string,
    ds: string,
    propertyName: string,
    body: unknown,
  ): Promise<DatabasePropertyDto>;
  createDatabase(
    userId: string,
    ws: string,
    body: CreateDatabaseInput,
  ): Promise<CreatedDatabaseDto>;
  addRow(userId: string, ws: string, ds: string, values: RowValues): Promise<DatabaseRowDto>;
  bulkAddRows?(
    userId: string,
    ws: string,
    ds: string,
    body: unknown,
  ): Promise<readonly DatabaseRowDto[]>;
  updateRow?(
    userId: string,
    ws: string,
    ds: string,
    rowId: string,
    body: unknown,
  ): Promise<DatabaseRowDto>;
  deleteRow?(userId: string, ws: string, ds: string, rowId: string): Promise<void>;
  /** All or nothing. A store reports the item that failed with a `BulkItemError`. */
  bulkUpdateRows?(
    userId: string,
    ws: string,
    ds: string,
    body: unknown,
  ): Promise<readonly DatabaseRowDto[]>;
  /** All or nothing, like `bulkUpdateRows`. */
  bulkDeleteRows?(userId: string, ws: string, ds: string, body: unknown): Promise<void>;
  getRow?(userId: string, ws: string, ds: string, rowId: string): Promise<DatabaseRowDto>;
  /** Adds a row with the values that `copyRowValues` returns for the stored ones. */
  duplicateRow?(
    userId: string,
    ws: string,
    ds: string,
    rowId: string,
    body?: unknown,
  ): Promise<DatabaseRowDto>;
  /**
   * Copies the visible rows among `rowIds` into new rows with new pages in the same data source.
   * IDs that are missing, hidden, trashed, or belong to another data source count in `skipped`.
   */
  duplicateRows?(
    userId: string,
    ws: string,
    ds: string,
    rowIds: readonly string[],
  ): Promise<DuplicateRowsResult>;
  /**
   * Read-only access and visibility check for `duplicateRows` with the same access errors and
   * visible-row rule. Lets callers refuse a store without atomic content writes only when at least
   * one row would be copied.
   */
  preflightDuplicateRows?(
    userId: string,
    ws: string,
    ds: string,
    rowIds: readonly string[],
  ): Promise<DuplicateRowsPreflight>;
  listRows(userId: string, ws: string, ds: string, query: ListRowsQuery): Promise<ListRowsResult>;
  /** One page with `limit` up to 50,000. Access and filter/sort errors match `listRows`. */
  exportRows?(
    userId: string,
    ws: string,
    ds: string,
    query: ExportRowsQuery,
  ): Promise<ExportRowsResult>;
  /** Checks `edit` first, then parses and imports valid CSV data rows in one batch. */
  importCsvRows?(
    userId: string,
    ws: string,
    ds: string,
    csv: string,
    options: CsvImportOptions,
  ): Promise<CsvImportResult>;
  listDatabases?(userId: string, ws: string): Promise<readonly CreatedDatabaseDto[]>;
  getDatabase?(userId: string, ws: string, databaseId: string): Promise<CreatedDatabaseDto>;
  renameDatabase?(
    userId: string,
    ws: string,
    databaseId: string,
    body: unknown,
  ): Promise<CreatedDatabaseDto>;
  /**
   * Creates a copy of a readable database with the same properties and, unless `includeRows` is
   * false, copies of the rows whose pages the caller may see. Writes nothing on any error.
   */
  duplicateDatabase?(
    userId: string,
    ws: string,
    databaseId: string,
    options?: DuplicateDatabaseOptions,
  ): Promise<DuplicateDatabaseResult>;
  /** The level of the caller on a row page, for in-memory page updates. */
  pageAccessLevel?(userId: string, ws: string, pageId: string): Promise<AccessLevel>;
  /** Stores search text for a row page, for in-memory page search text writes. */
  setPageSearchText?(userId: string, ws: string, pageId: string, text: string): Promise<void>;
  listViews?(userId: string, ws: string, ds: string): Promise<readonly DatabaseViewDto[]>;
  reorderViews?(
    userId: string,
    ws: string,
    ds: string,
    body: unknown,
  ): Promise<readonly DatabaseViewDto[]>;
  getView?(userId: string, ws: string, ds: string, viewId: string): Promise<DatabaseViewDto>;
  /**
   * Without `page` the result is the plain row list. With `page` it must be `{ rows, nextOffset }`; a
   * store that ignores `page` and returns a list is answered with an error, never sent as a page.
   */
  listViewRows?(
    userId: string,
    ws: string,
    ds: string,
    viewId: string,
    page?: ListRowsPage,
  ): Promise<readonly DatabaseRowDto[] | ListRowsResult>;
  /** Only reads. The result must be the page that a saved view with this config returns. */
  queryRows?(
    userId: string,
    ws: string,
    ds: string,
    query: RowsQueryInput,
  ): Promise<ListRowsResult>;
  /**
   * Only reads. The result must be the number of rows that `queryRows` returns over all pages for the
   * same filters, or `listViewRows` for the same view.
   */
  countRows?(userId: string, ws: string, ds: string, source: RowCountSource): Promise<number>;
  createView?(userId: string, ws: string, ds: string, body: unknown): Promise<DatabaseViewDto>;
  duplicateView?(
    userId: string,
    ws: string,
    ds: string,
    viewId: string,
    body: unknown,
  ): Promise<DatabaseViewDto>;
  updateView?(
    userId: string,
    ws: string,
    ds: string,
    viewId: string,
    body: unknown,
  ): Promise<DatabaseViewDto>;
  deleteView?(userId: string, ws: string, ds: string, viewId: string): Promise<void>;
  addProperty?(userId: string, ws: string, ds: string, body: unknown): Promise<DatabasePropertyDto>;
  reorderProperties?(
    userId: string,
    ws: string,
    ds: string,
    body: unknown,
  ): Promise<readonly DatabasePropertyDto[]>;
  renameProperty?(
    userId: string,
    ws: string,
    ds: string,
    propertyName: string,
    body: unknown,
  ): Promise<DatabasePropertyDto>;
  deleteProperty?(userId: string, ws: string, ds: string, propertyName: string): Promise<void>;
  listDataSourceProperties?(
    userId: string,
    ws: string,
    ds: string,
  ): Promise<readonly DatabasePropertyDto[]>;
  putDatabaseGrant?(
    userId: string,
    ws: string,
    databaseId: string,
    targetUserId: string,
    level: string,
  ): Promise<DatabaseGrantDto>;
  listDatabaseGrants?(
    userId: string,
    ws: string,
    databaseId: string,
  ): Promise<readonly DatabaseGrantDto[]>;
  deleteDatabaseGrant?(
    userId: string,
    ws: string,
    databaseId: string,
    targetUserId: string,
  ): Promise<void>;
  putDatabaseGroupGrant?(
    userId: string,
    ws: string,
    databaseId: string,
    groupId: string,
    level: string,
  ): Promise<DatabaseGroupGrantDto>;
  listDatabaseGroupGrants?(
    userId: string,
    ws: string,
    databaseId: string,
  ): Promise<readonly DatabaseGroupGrantDto[]>;
  deleteDatabaseGroupGrant?(
    userId: string,
    ws: string,
    databaseId: string,
    groupId: string,
  ): Promise<void>;
}

type Kind =
  | 'text_eq'
  | 'text_neq'
  | 'text_contains'
  | 'text_not_contains'
  | 'text_starts_with'
  | 'text_ends_with'
  | 'number_eq'
  | 'number_neq'
  | 'number_gt'
  | 'number_gte'
  | 'number_lt'
  | 'number_lte'
  | 'boolean_eq'
  | 'boolean_neq'
  | 'date_eq'
  | 'date_neq'
  | 'date_gt'
  | 'date_gte'
  | 'date_lt'
  | 'date_lte'
  | 'date_within'
  | 'time_eq'
  | 'time_gt'
  | 'time_gte'
  | 'time_lt'
  | 'time_lte'
  | 'time_within'
  | 'is_empty'
  | 'is_not_empty'
  | 'multi_select_is_empty'
  | 'multi_select_is_not_empty'
  | 'multi_select_contains'
  | 'multi_select_not_contains'
  | 'relation_is_empty'
  | 'relation_is_not_empty'
  | 'relation_contains';
export type ValidatedListRowsFilter = {
  prop: string;
  kind: Kind;
  /** The first day for the `_within` kinds. A relative date is already the day that it means. */
  value: string | number;
  /** Set for the `time_` kinds only. */
  type?: TimePropertyType;
  /** The last day, which is part of the range. Set for the `_within` kinds only. */
  last?: string;
};
export type ListRowsSort = {
  prop: string;
  order: RowSortOrder;
  type?: DatabasePropertyType;
};
export type ValidatedListRowsQuery = {
  filter?: ValidatedListRowsFilter;
  sort?: ListRowsSort;
  page?: ListRowsPage;
  /** Whether the rows need their times, because the data source has a column for one. */
  times?: true;
};
export type ValidatedExportRowsQuery = ValidatedListRowsQuery & { page: ListRowsPage };
export type ValidatedViewRowsQuery = {
  readonly filters: readonly ValidatedListRowsFilter[];
  readonly sorts: readonly ListRowsSort[];
  readonly page?: ListRowsPage;
  readonly times?: true;
};
export type CompiledListRowsSql = { sql: string; params: readonly unknown[] };
/** `links` is set only when a relation column is written. It is never part of the stored values. */
export type ValidatedRowValues = { values: RowValues; pageTitle: string; links?: RowLinks };

const TYPE_SET: ReadonlySet<string> = new Set<string>(DATABASE_PROPERTY_TYPES);
/** Every type with one comparable value, so none of a list or of a computed result. */
const SORTABLE_TYPES: ReadonlySet<DatabasePropertyType> = new Set<DatabasePropertyType>([
  'title',
  'text',
  'number',
  'checkbox',
  'select',
  'status',
  'date',
  'url',
  'email',
  'phone',
  'created_time',
  'last_edited_time',
]);
/** Computed after the rows were selected, so no query can use them. */
const UNQUERYABLE_TYPES: ReadonlySet<string> = new Set(['rollup', 'formula']);
/** Shared by both stores, so they agree on which stored dates can be sorted. */
export const SORTABLE_DATE_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const OP_SET: ReadonlySet<string> = new Set<string>(ROW_FILTER_OPS);
const NUL = String.fromCharCode(0);

function bad(code: string, message: string): never {
  throw new NotNoteError(code, message);
}

export function isDatabasePropertyType(value: unknown): value is DatabasePropertyType {
  return typeof value === 'string' && TYPE_SET.has(value);
}

const READ_ONLY_TYPES: ReadonlySet<string> = COMPUTED_PROPERTY_TYPES;

function isTimePropertyType(type: unknown): type is TimePropertyType {
  return type === 'created_time' || type === 'last_edited_time';
}

export function hasTimeColumns(types: ReadonlyMap<string, string>): boolean {
  return [...types.values()].some(isTimePropertyType);
}

/** The values of a row as they are answered: the stored ones and those of the time columns. */
export function withRowTimes(
  values: RowValues,
  types: ReadonlyMap<string, string>,
  times: RowTimes,
): RowValues {
  const computed = [...types].flatMap(([name, type]) =>
    isTimePropertyType(type) ? [[name, times[type]] as const] : [],
  );
  return computed.length === 0 ? values : { ...values, ...Object.fromEntries(computed) };
}

export function hasRelationColumns(types: ReadonlyMap<string, string>): boolean {
  return [...types.values()].includes('relation');
}

export function hasRollupColumns(types: ReadonlyMap<string, string>): boolean {
  return [...types.values()].includes('rollup');
}

export function hasFormulaColumns(types: ReadonlyMap<string, string>): boolean {
  return [...types.values()].includes('formula');
}

export function isRowFilterOp(value: unknown): value is RowFilterOp {
  return typeof value === 'string' && OP_SET.has(value);
}

export function isDatabaseGrantLevel(value: unknown): value is AccessLevel {
  return typeof value === 'string' && ACCESS_LEVELS.some((level) => level === value);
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

function isValidPropertyName(name: unknown): name is string {
  return isCleanLength(name, 1, 100) && name.trim().length > 0;
}

export function validateAddPropertyInput(input: unknown): CreateDatabasePropertyInput {
  if (!isPlainObject(input)) return bad('invalid_body', 'Body must be an object');
  if (
    !hasOnlyKeys(input, ['name', 'type', 'config']) ||
    !Object.hasOwn(input, 'name') ||
    !Object.hasOwn(input, 'type')
  ) {
    return bad('invalid_body', 'Body must contain only name, type, and optional config');
  }
  const name = input['name'];
  const type = input['type'];
  if (!isValidPropertyName(name)) return bad('invalid_body', 'Invalid name');
  if (!isDatabasePropertyType(type)) return bad('invalid_body', 'Bad type');
  return { name: name.trim(), type, ...optionalConfig(type, input) };
}

const REQUIRED_CONFIG_TYPES: ReadonlySet<string> = new Set(['relation', 'rollup', 'formula']);

function optionalConfig(
  type: DatabasePropertyType,
  input: Record<string, unknown>,
): { config?: DatabasePropertyConfigDto } {
  return Object.hasOwn(input, 'config') || REQUIRED_CONFIG_TYPES.has(type)
    ? { config: validatePropertyConfig(type, input['config']) }
    : {};
}

const MAX_PROPERTY_OPTIONS = 200;

const OPTION_TYPES = ['select', 'status', 'multi_select'] as const;

function hasOptions(type: string | undefined): boolean {
  return OPTION_TYPES.some((optionType) => optionType === type);
}

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    isPlainObject(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function limitedList(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value) || value.length > MAX_PROPERTY_OPTIONS)
    return bad('invalid_body', `${label} must be a list of at most ${MAX_PROPERTY_OPTIONS} items`);
  return value;
}

/** Reads the config of a relation column, or `undefined` if it is not valid. */
export function readRelationConfig(value: unknown): RelationConfigDto | undefined {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ['dataSourceId', 'limit'])) return undefined;
  const { dataSourceId } = value;
  const limit = RELATION_LIMITS.find((known) => known === value['limit']);
  if (!isUuid(dataSourceId) || (Object.hasOwn(value, 'limit') && limit === undefined))
    return undefined;
  return { dataSourceId: dataSourceId.toLowerCase(), ...(limit === undefined ? {} : { limit }) };
}

/** Reads the config of a rollup column, or `undefined` if it is not valid. Checks no other column. */
export function readRollupConfig(value: unknown): RollupConfigDto | undefined {
  if (!hasExactKeys(value, ['relation', 'property', 'function'])) return undefined;
  const { relation, property } = value;
  const known = ROLLUP_FUNCTIONS.find((name) => name === value['function']);
  if (!isValidPropertyName(relation) || !isValidPropertyName(property) || known === undefined)
    return undefined;
  return { relation, property, function: known };
}

/** Reads the config of a formula column, or `undefined` if it is not valid. Checks no expression. */
export function readFormulaConfig(value: unknown): FormulaConfigDto | undefined {
  if (!hasExactKeys(value, ['expression'])) return undefined;
  const { expression } = value;
  return isCleanLength(expression, 0, Infinity) ? { expression } : undefined;
}

/** Checks a complete config, as a client sends it, against the type of its column. */
export function validatePropertyConfig(
  type: DatabasePropertyType,
  input: unknown,
): DatabasePropertyConfigDto {
  if (type === 'number') {
    const format = hasExactKeys(input, ['format'])
      ? NUMBER_FORMATS.find((known) => known === input['format'])
      : undefined;
    if (format === undefined)
      return bad('invalid_body', 'The config of a number column must have only a known format');
    return { format };
  }
  if (type === 'relation')
    return (
      readRelationConfig(input) ??
      bad(
        'invalid_body',
        'The config of a relation must have a dataSourceId and optionally a limit',
      )
    );
  if (type === 'rollup')
    return (
      readRollupConfig(input) ??
      bad(
        'invalid_body',
        'The config of a rollup must have a relation, a property, and a known function',
      )
    );
  if (type === 'formula')
    return (
      readFormulaConfig(input) ??
      bad(
        'invalid_body',
        'The config of a formula must have only an expression, which is text without NUL or lone surrogates',
      )
    );
  if (!hasOptions(type)) {
    if (!hasExactKeys(input, []))
      return bad('invalid_body', 'The config of this column type must be an empty object');
    return {};
  }
  if (!hasExactKeys(input, ['options']))
    return bad('invalid_body', 'The config of this column type must have options and nothing else');
  const options = limitedList(input['options'], 'options').map((item): PropertyOptionDto => {
    if (!hasExactKeys(item, ['name', 'color']))
      return bad('invalid_body', 'Each option must be an object with only name and color');
    const name = item['name'];
    const color = OPTION_COLORS.find((known) => known === item['color']);
    if (!isSelectLabel(name))
      return bad('invalid_body', 'An option name must have 1..200 characters and not be blank');
    if (color === undefined) return bad('invalid_body', 'Unknown option color');
    return { name, color };
  });
  if (new Set(options.map(({ name }) => name)).size !== options.length)
    return bad('invalid_body', 'Option names must be unique');
  return { options };
}

export type PropertyConfigChange = {
  readonly config: DatabasePropertyConfigDto;
  /** From the old name of an option to its new one. */
  readonly renames: ReadonlyMap<string, string>;
  readonly removeFromRows: boolean;
};

/** Checks what does not depend on the current options. */
export function parsePropertyConfigBody(
  type: DatabasePropertyType,
  body: unknown,
): PropertyConfigChange {
  // Another target or a lower limit could make stored links invalid.
  if (type === 'relation') return bad('invalid_body', 'The config of a relation cannot be changed');
  const none = { renames: new Map<string, string>(), removeFromRows: false };
  if (!isPlainObject(body) || !hasOptions(type))
    return { config: validatePropertyConfig(type, body), ...none };
  const { renames: rawRenames = [], removeFromRows = false, ...rest } = body;
  const config = validatePropertyConfig(type, rest);
  if (typeof removeFromRows !== 'boolean')
    return bad('invalid_body', 'removeFromRows must be a boolean');
  const names = new Set(optionNames(config));
  const items = limitedList(rawRenames, 'renames');
  const renames = new Map<string, string>();
  for (const item of items) {
    if (!hasExactKeys(item, ['from', 'to']))
      return bad('invalid_body', 'Each rename must be an object with only from and to');
    const { from, to } = item;
    if (typeof from !== 'string' || typeof to !== 'string' || !names.has(to))
      return bad('invalid_body', 'A rename needs two names, and the new one must be in options');
    renames.set(from, to);
  }
  if (renames.size !== items.length || new Set(renames.values()).size !== items.length)
    return bad('invalid_body', 'A name can be in renames only once as from and once as to');
  return { config, renames, removeFromRows };
}

function optionNames(config: DatabasePropertyConfigDto): readonly string[] {
  return 'options' in config ? config.options.map(({ name }) => name) : [];
}

/** Checks the renames against the current options and returns the removed options. */
export function removedOptions(
  current: DatabasePropertyConfigDto,
  next: DatabasePropertyConfigDto,
  renames: PropertyConfigChange['renames'],
): string[] {
  const names = new Set(optionNames(current));
  const kept = new Set(optionNames(next));
  for (const [from, to] of renames) {
    if (!names.has(from)) return bad('invalid_body', 'renames has a name that is not an option');
    if (names.has(to) && !renames.has(to))
      return bad('invalid_body', 'An option cannot get the name of another option that keeps it');
  }
  return [...names].filter((name) => !renames.has(name) && !kept.has(name));
}

/** The options in a stored value. A value of a wrong type has none, so it never causes an error. */
export function optionsInValue(value: unknown): string[] {
  const items: readonly unknown[] = Array.isArray(value) ? value : [value];
  return items.filter(isSelectLabel);
}

function hasStoredOptions(
  config: unknown,
): config is { readonly options: readonly PropertyOptionDto[] } {
  return isPlainObject(config) && Array.isArray(config['options']);
}

/** Whether the options of a column have to be read from the values of its rows. */
export function readsOptionsFromRows(type: unknown, config: unknown): boolean {
  return typeof type === 'string' && hasOptions(type) && !hasStoredOptions(config);
}

/** The config of a column. `used` has the options of its rows, for `readsOptionsFromRows`. */
export function readPropertyConfig(
  type: string,
  stored: unknown,
  used: Iterable<string> = [],
): DatabasePropertyConfigDto {
  if (readsOptionsFromRows(type, stored)) return addOptions({ options: [] }, [...used].sort());
  if (hasOptions(type) && hasStoredOptions(stored)) return structuredClone(stored);
  if (type === 'relation') return readRelationConfig(stored) ?? {};
  if (type === 'rollup') return readRollupConfig(stored) ?? {};
  if (type === 'formula') return readFormulaConfig(stored) ?? {};
  if (type !== 'number') return {};
  const format = isPlainObject(stored) ? stored['format'] : undefined;
  return { format: NUMBER_FORMATS.find((known) => known === format) ?? 'plain' };
}

/** Selects the options in the rows that the reader may see. Both lists in `columns` have one length. */
export function buildUsedOptionsSql(
  wsId: string,
  columns: { readonly dataSourceIds: readonly string[]; readonly names: readonly string[] },
  readerId: string,
): CompiledListRowsSql {
  const value = '(r.values -> c.name)';
  const items = `jsonb_array_elements(CASE jsonb_typeof${value} WHEN 'array' THEN ${value} WHEN 'string' THEN jsonb_build_array${value} ELSE '[]'::jsonb END)`;
  const sql = `SELECT DISTINCT c.data_source_id, c.name, item #>> '{}' AS used FROM unnest($2::uuid[], $3::text[]) AS c (data_source_id, name) JOIN rows r ON r.workspace_id = $1 AND r.data_source_id = c.data_source_id CROSS JOIN LATERAL ${items} AS items (item) WHERE jsonb_typeof(item) = 'string'`;
  const params = [wsId, columns.dataSourceIds, columns.names, readerId];
  return { sql: sql + visibleRowSql('$4'), params };
}

export function addOptions(
  config: DatabasePropertyConfigDto,
  names: Iterable<string>,
): DatabasePropertyConfigDto {
  const known = new Set(optionNames(config));
  const added = [...new Set(names)].filter((name) => !known.has(name));
  const options = 'options' in config ? config.options : [];
  return { options: [...options, ...added.map((name) => ({ name, color: 'default' as const }))] };
}

export function hasAllOptions(config: unknown, names: Iterable<string>): boolean {
  if (!hasStoredOptions(config)) return false;
  const known = new Set(optionNames(config));
  return [...names].every((name) => known.has(name));
}

export function optionsInRows(
  types: ReadonlyMap<string, string>,
  rows: readonly RowValues[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const found = new Map<string, Set<string>>();
  for (const [prop, value] of rows.flatMap((values) => Object.entries(values))) {
    if (!hasOptions(types.get(prop))) continue;
    const names = optionsInValue(value);
    if (names.length > 0) found.set(prop, new Set([...(found.get(prop) ?? []), ...names]));
  }
  return found;
}

export function validateRenamePropertyName(body: unknown): string {
  if (!isPlainObject(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'name'))
    return bad('invalid_body', 'Body must be an object with only name');
  const name = body['name'];
  if (!isValidPropertyName(name)) return bad('invalid_body', 'Invalid name');
  return name.trim();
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
    if (!isValidPropertyName(name)) return bad('invalid_body', 'Invalid name');
    if (!isDatabasePropertyType(type)) return bad('invalid_body', 'Bad type');
    if (seen.has(name)) return bad('invalid_body', 'Duplicate name');
    seen.add(name);
    properties.push({ name, type, ...optionalConfig(type, item) });
  }
  if (properties.filter((p) => p.type === 'title').length !== 1)
    return bad('invalid_body', 'Need 1 title prop');
  const rawParent = input['parentId'];
  if (rawParent !== undefined && rawParent !== null && !isUuid(rawParent))
    return bad('invalid_body', 'parentId must be a UUID or null');
  return {
    title,
    properties,
    ...(rawParent === undefined || rawParent === null ? {} : { parentId: rawParent.toLowerCase() }),
  };
}

export function validateRenameDatabaseTitle(body: unknown): string {
  if (!isPlainObject(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'title'))
    return bad('invalid_body', 'Body must be an object with only title');
  const title = body['title'];
  if (!isCleanLength(title, 1, 200)) return bad('invalid_body', 'Invalid title');
  const storedTitle = title.trim();
  if (storedTitle.length < 1 || storedTitle.length > 200)
    return bad('invalid_body', 'Invalid title');
  return storedTitle;
}

export function validateRenameWorkspaceName(body: unknown): string {
  if (!isPlainObject(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'name'))
    return bad('invalid_body', 'Body must be an object with only name');
  const name = body['name'];
  if (!isCleanLength(name, 1, 200)) return bad('invalid_body', 'Invalid name');
  const storedName = name.trim();
  if (storedName.length < 1) return bad('invalid_body', 'Invalid name');
  return storedName;
}

export function validateAddMemberUserId(body: unknown): string {
  if (!isPlainObject(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'userId'))
    return bad('invalid_body', 'Body must be an object with only userId');
  const userId = body['userId'];
  if (!isUuid(userId)) return bad('invalid_body', 'userId must be a valid UUID');
  return userId.toLowerCase();
}

export function isIsoCalendarDate(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(v + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
}

function isValidUrl(v: unknown): v is string {
  if (!isCleanLength(v, 1, 2000)) return false;
  try {
    const u = new URL(v);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname.length > 0;
  } catch {
    return false;
  }
}

function isValidEmail(v: unknown): v is string {
  if (typeof v !== 'string' || v.length < 3 || v.length > 254 || hasUnpairedSurrogate(v))
    return false;
  const at = v.indexOf('@');
  if (at <= 0 || at > 64 || at !== v.lastIndexOf('@') || at >= v.length - 1) return false;
  for (let i = 0; i < v.length; i += 1) {
    const code = v.charCodeAt(i);
    if (code < 32 || (code >= 127 && code <= 159) || v.charAt(i).trim() === '') return false;
  }
  return true;
}

function isValidPhone(v: unknown): v is string {
  if (typeof v !== 'string' || v.length < 3 || v.length > 32) return false;
  let digits = 0;
  for (let i = 0; i < v.length; i += 1) {
    const ch = v.charAt(i);
    if (!'0123456789+-() '.includes(ch)) return false;
    if (ch >= '0' && ch <= '9') digits += 1;
  }
  return digits >= 5;
}

/** The rule for option names and for the row values that use them, so a row can use every option. */
function isSelectLabel(v: unknown): v is string {
  return isCleanLength(v, 1, 200) && v.trim().length >= 1;
}

/** A row without a title has a page with an empty title, so the page may have one and the row not. */
export function isValidRowPageTitle(title: string): boolean {
  return isCleanLength(title, 0, MAX_PAGE_TITLE_LENGTH);
}

function isValidRowValue(type: string, v: unknown): boolean {
  if (type === 'title') return isCleanLength(v, 1, MAX_PAGE_TITLE_LENGTH);
  if (type === 'text') return isCleanLength(v, 0, 20_000);
  if (type === 'number') return typeof v === 'number' && Number.isFinite(v);
  if (type === 'checkbox') return typeof v === 'boolean';
  if (type === 'select' || type === 'status') return isSelectLabel(v);
  if (type === 'multi_select') {
    if (!Array.isArray(v) || v.length > 20) return false;
    if (!v.every((item) => isSelectLabel(item))) return false;
    return new Set(v).size === v.length;
  }
  if (type === 'date') return isIsoCalendarDate(v);
  if (type === 'url') return isValidUrl(v);
  if (type === 'email') return isValidEmail(v);
  if (type === 'phone') return isValidPhone(v);
  return false;
}

export function parseRowPatchBody(body: unknown): RowValues {
  if (!isPlainObject(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'values'))
    return bad('invalid_body', 'Body must be an object with only values');
  const patch: unknown = body['values'];
  if (!isPlainObject(patch) || Object.keys(patch).length < 1)
    return bad('invalid_body', 'values must be a non-empty plain object');
  return patch;
}

/** What a change of one row stores. `pageTitle` is set only when its page needs a new title. */
export type RowChange = { values: RowValues; pageTitle?: string; links?: RowLinks };

export function mergeRowPatch(
  stored: unknown,
  patch: RowValues,
  types: ReadonlyMap<string, string>,
): RowChange {
  // `null` removes a value. A title and a checkbox always have one, and a computed value cannot be
  // written, so it stays invalid for them.
  const isRemoved = ([name, value]: [string, unknown]): boolean => {
    const type = types.get(name);
    if (type === undefined || READ_ONLY_TYPES.has(type)) return false;
    return value === null && type !== 'title' && type !== 'checkbox';
  };
  const all = Object.entries({ ...(isPlainObject(stored) ? stored : {}), ...patch });
  // Links are not among the stored values, so removing them is a change to an empty list.
  const entries = all.map(([name, value]): [string, unknown] => {
    return [name, value === null && types.get(name) === 'relation' ? [] : value];
  });
  const merged: RowValues = Object.fromEntries(
    entries.filter((entry) => !(Object.hasOwn(patch, entry[0]) && isRemoved(entry))),
  );
  const { pageTitle, ...change } = validateRowValues(merged, types);
  const titleProp = firstTitleProperty(types);
  return titleProp !== undefined && Object.hasOwn(patch, titleProp)
    ? { ...change, pageTitle }
    : change;
}

/** A copy takes no options, so the body is missing or has no keys. */
export function requireNoCopyOptions(body: unknown): void {
  if (body !== undefined && (!isPlainObject(body) || Object.keys(body).length > 0))
    bad('invalid_body', 'Body must be missing or an empty object');
}

const COPY_SUFFIX = ' (copy)';
const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** Where a text has to end to have at most `max` UTF-16 units without cutting a character. */
function characterEnd(text: string, max: number): number {
  if (text.length <= max) return text.length;
  const start = GRAPHEMES.segment(text).containing(max)?.index ?? max;
  if (start > 0) return start;
  // One character fills the whole space, so only its code points stay complete.
  const next = text.charCodeAt(max);
  return next >= 0xdc00 && next <= 0xdfff ? max - 1 : max;
}

function copiedTitle(title: string): string {
  if (title === '') return title;
  const end = characterEnd(title, MAX_PAGE_TITLE_LENGTH - COPY_SUFFIX.length);
  return title.slice(0, end) + COPY_SUFFIX;
}

/**
 * The values of a copy of a stored row. The stored values are checked like those of a new row before
 * the title changes, so a value that is no longer valid is an error and never part of the copy.
 */
export function copyRowValues(
  stored: unknown,
  types: ReadonlyMap<string, string>,
): ValidatedRowValues {
  const { values, pageTitle } = validateRowValues(stored, types);
  const titleProp = firstTitleProperty(types);
  if (titleProp === undefined || pageTitle === '') return { values, pageTitle };
  const title = copiedTitle(pageTitle);
  return { values: { ...values, [titleProp]: title }, pageTitle: title };
}

export const BULK_ROWS_MAX_ITEMS = 50;

/** The error of one item of a bulk request, with its position in the request. */
export class BulkItemError extends NotNoteError {
  constructor(
    readonly index: number,
    cause: NotNoteError,
  ) {
    super(cause.code, cause.message, { cause });
    this.name = 'BulkItemError';
  }
}

/** Runs the rules for one row on one item, so a broken rule also names the item. */
export function atBulkItem<T>(index: number, check: () => T): T {
  try {
    return check();
  } catch (error) {
    throw error instanceof NotNoteError ? new BulkItemError(index, error) : error;
  }
}

function bulkList(body: unknown, key: 'items' | 'rowIds'): readonly unknown[] {
  if (!isPlainObject(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, key))
    return bad('invalid_body', `Body must be an object with only ${key}`);
  const list: unknown = body[key];
  if (!Array.isArray(list) || list.length < 1 || list.length > BULK_ROWS_MAX_ITEMS)
    return bad('invalid_body', `${key} must be an array of 1..${BULK_ROWS_MAX_ITEMS} items`);
  return list;
}

function newRowId(value: unknown, seen: Set<string>): string {
  if (!isUuid(value)) return bad('invalid_body', 'Row ID must be a valid UUID');
  const rowId = value.toLowerCase();
  if (seen.has(rowId)) return bad('invalid_body', 'Row ID is repeated');
  seen.add(rowId);
  return rowId;
}

export type BulkRowPatch = { rowId: string; patch: RowValues };

/** Checks everything that does not depend on the columns or on the stored rows. */
export function parseBulkRowPatches(body: unknown): BulkRowPatch[] {
  const seen = new Set<string>();
  return Array.from(bulkList(body, 'items'), (item, index) =>
    atBulkItem(index, () => {
      if (
        !isPlainObject(item) ||
        Object.keys(item).length !== 2 ||
        !Object.hasOwn(item, 'rowId') ||
        !Object.hasOwn(item, 'values')
      )
        return bad('invalid_body', 'Each item must be an object with only rowId and values');
      const rowId = newRowId(item['rowId'], seen);
      return { rowId, patch: parseRowPatchBody({ values: item['values'] }) };
    }),
  );
}

export function parseBulkRowIds(body: unknown): string[] {
  const seen = new Set<string>();
  return Array.from(bulkList(body, 'rowIds'), (rowId, index) =>
    atBulkItem(index, () => newRowId(rowId, seen)),
  );
}

export function validateBulkRowItems(
  body: unknown,
  types: ReadonlyMap<string, string>,
): ValidatedRowValues[] {
  const validated: ValidatedRowValues[] = [];
  for (const item of bulkList(body, 'items')) {
    if (!isPlainObject(item) || Object.keys(item).length !== 1 || !Object.hasOwn(item, 'values'))
      return bad('invalid_body', 'Each item must be an object with only values');
    validated.push(validateRowValues(item['values'], types));
  }
  return validated;
}

/** The most links that one row can have in one column. */
export const MAX_ROW_LINKS = 100;

function parseRowLinks(name: string, value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > MAX_ROW_LINKS || !value.every(isUuid))
    return bad(
      'invalid_body',
      `Bad value: ${name} takes a list of at most ${MAX_ROW_LINKS} row IDs`,
    );
  const rowIds = value.map((rowId: string) => rowId.toLowerCase());
  if (new Set(rowIds).size !== rowIds.length)
    return bad('invalid_body', `Bad value: ${name} has a repeated row ID`);
  return rowIds;
}

/**
 * The row IDs that a body wants to link, before anything about it is checked, because the locks come
 * first. A list that is refused later may be missing. Without `types`, every list counts.
 */
export function rowIdsToLink(body: unknown, types?: ReadonlyMap<string, string>): string[] {
  if (!isPlainObject(body)) return [];
  const { items } = body;
  const rows: readonly unknown[] = Array.isArray(items) ? items : [body];
  const found = rows.flatMap((row) => {
    const values = isPlainObject(row) ? row['values'] : undefined;
    return Object.entries(isPlainObject(values) ? values : {}).flatMap(([name, list]) => {
      if (types !== undefined && types.get(name) !== 'relation') return [];
      return Array.isArray(list) && list.length <= MAX_ROW_LINKS ? list.filter(isUuid) : [];
    });
  });
  return [...new Set(found.map((rowId) => rowId.toLowerCase()))];
}

/**
 * Checks new links of one row. `dataSourceOf` knows only rows that the caller may see, so a hidden row
 * is refused like one that does not exist. `hiddenCount` links stay and need their place too.
 */
export function requireLinkTargets(
  name: string,
  config: RelationConfigDto | undefined,
  rowIds: readonly string[],
  hiddenCount: number,
  dataSourceOf: (rowId: string) => string | undefined,
): void {
  if (rowIds.length === 0) return;
  if (rowIds.some((id) => config === undefined || dataSourceOf(id) !== config.dataSourceId))
    bad('invalid_body', `Bad value: ${name} has a row ID that is not in the linked data source`);
  const max = config?.limit === 'one' ? 1 : MAX_ROW_LINKS;
  if (rowIds.length + hiddenCount > max)
    bad('invalid_body', `Bad value: ${name} takes at most ${max} links, with the hidden ones`);
}

export function firstTitleProperty(types: ReadonlyMap<string, string>): string | undefined {
  for (const [name, type] of types) {
    if (type === 'title') return name;
  }
  return undefined;
}

export function validateRowValues(
  values: unknown,
  types: ReadonlyMap<string, string>,
): ValidatedRowValues {
  if (!isPlainObject(values)) return bad('invalid_body', 'values must be object');
  const entries: [string, unknown][] = [];
  const links = new Map<string, readonly string[]>();
  for (const [key, v] of Object.entries(values)) {
    const type = types.get(key);
    if (type === 'relation') {
      links.set(key, parseRowLinks(key, v));
      continue;
    }
    if (type !== undefined && READ_ONLY_TYPES.has(type))
      return bad('invalid_body', 'Read-only column: ' + key);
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
  return {
    values: Object.fromEntries(entries),
    pageTitle,
    ...(links.size === 0 ? {} : { links }),
  };
}

function requireDateRange(value: string, now: Date): { value: string; last: string } {
  if (!isRelativeDateRange(value)) return bad('invalid_query', 'Bad date range');
  const { first, last } = relativeDateRange(value, now);
  return { value: first, last };
}

/** Relative dates become the days that they mean at `now`. */
function validateFilter(
  prop: string,
  op: string,
  value: string,
  propType: string | undefined,
  now: Date,
): ValidatedListRowsFilter {
  if (propType === undefined) return bad('invalid_query', 'Unknown filterProp');
  if (!isRowFilterOp(op)) return bad('invalid_query', 'Bad op');
  if (UNQUERYABLE_TYPES.has(propType))
    return bad('invalid_query', `A ${propType} cannot be filtered by`);
  if (isTimePropertyType(propType)) {
    if (op === 'within')
      return { prop, kind: 'time_within', type: propType, ...requireDateRange(value, now) };
    if (op !== 'eq' && op !== 'gt' && op !== 'gte' && op !== 'lt' && op !== 'lte')
      return bad('invalid_query', 'Bad time op');
    const day = resolveRelativeDay(value, now);
    // Postgres has no year 0.
    if (!isIsoCalendarDate(day) || day.startsWith('0000'))
      return bad('invalid_query', 'Bad day value');
    return { prop, kind: `time_${op}`, value: day, type: propType };
  }
  if (op === 'is_empty' || op === 'is_not_empty') {
    if (value !== undefined && value !== null && typeof value !== 'string')
      return bad('invalid_query', 'Bad value');
    if (typeof value === 'string' && (value.includes(NUL) || value.length > 2000))
      return bad('invalid_query', 'Bad value length');
    if (propType === 'relation') return { prop, kind: `relation_${op}`, value: '' };
    if (propType === 'multi_select')
      return {
        prop,
        kind: op === 'is_empty' ? 'multi_select_is_empty' : 'multi_select_is_not_empty',
        value: '',
      };
    return { prop, kind: op === 'is_empty' ? 'is_empty' : 'is_not_empty', value: '' };
  }
  if (typeof value !== 'string') return bad('invalid_query', 'value required');
  if (value.includes(NUL)) return bad('invalid_query', 'NUL in value');
  if (value.length > 2000) return bad('invalid_query', 'value too long');
  if (
    propType === 'title' ||
    propType === 'text' ||
    propType === 'url' ||
    propType === 'email' ||
    propType === 'phone'
  ) {
    if (op === 'eq') return { prop, kind: 'text_eq', value };
    if (op === 'neq') return { prop, kind: 'text_neq', value };
    if (op === 'contains') return { prop, kind: 'text_contains', value };
    if (op === 'not_contains') return { prop, kind: 'text_not_contains', value };
    if (op === 'starts_with' && value.length >= 1) return { prop, kind: 'text_starts_with', value };
    if (op === 'ends_with' && value.length >= 1) return { prop, kind: 'text_ends_with', value };
    return bad('invalid_query', 'Bad text op');
  }
  if (propType === 'select' || propType === 'status') {
    if (op === 'eq') return { prop, kind: 'text_eq', value };
    if (op === 'neq') return { prop, kind: 'text_neq', value };
    return bad('invalid_query', 'Bad select/status op');
  }
  if (propType === 'multi_select') {
    if (op === 'contains') return { prop, kind: 'multi_select_contains', value };
    if (op === 'not_contains') return { prop, kind: 'multi_select_not_contains', value };
    return bad('invalid_query', 'Bad multi_select op');
  }
  if (propType === 'relation') {
    if (op !== 'contains') return bad('invalid_query', 'Bad relation op');
    if (!isUuid(value)) return bad('invalid_query', 'value must be a row ID');
    return { prop, kind: 'relation_contains', value: value.toLowerCase() };
  }
  if (propType === 'number') {
    if (op !== 'eq' && op !== 'neq' && op !== 'gt' && op !== 'gte' && op !== 'lt' && op !== 'lte')
      return bad('invalid_query', 'Bad number op');
    if (!NUMBER_QUERY_PATTERN.test(value) || !Number.isFinite(Number(value)))
      return bad('invalid_query', 'Bad number value');
    const kind: Kind =
      op === 'eq'
        ? 'number_eq'
        : op === 'neq'
          ? 'number_neq'
          : op === 'gt'
            ? 'number_gt'
            : op === 'gte'
              ? 'number_gte'
              : op === 'lt'
                ? 'number_lt'
                : 'number_lte';
    return { prop, kind, value: Number(value) };
  }
  if (propType === 'date') {
    if (op === 'within') return { prop, kind: 'date_within', ...requireDateRange(value, now) };
    if (op !== 'eq' && op !== 'neq' && op !== 'gt' && op !== 'gte' && op !== 'lt' && op !== 'lte')
      return bad('invalid_query', 'Bad date op');
    const day = op === 'neq' ? value : resolveRelativeDay(value, now);
    if (!isIsoCalendarDate(day)) return bad('invalid_query', 'Bad date value');
    const kind: Kind =
      op === 'eq'
        ? 'date_eq'
        : op === 'neq'
          ? 'date_neq'
          : op === 'gt'
            ? 'date_gt'
            : op === 'gte'
              ? 'date_gte'
              : op === 'lt'
                ? 'date_lt'
                : 'date_lte';
    return { prop, kind, value: day };
  }
  if (propType === 'checkbox') {
    if ((op !== 'eq' && op !== 'neq') || (value !== 'true' && value !== 'false'))
      return bad('invalid_query', 'Bad checkbox filter');
    return { prop, kind: op === 'eq' ? 'boolean_eq' : 'boolean_neq', value };
  }
  return bad('invalid_query', 'Bad filter prop type');
}

export const MAX_LIST_ROWS_LIMIT = 200;
export const MAX_EXPORT_ROWS_LIMIT = 50_000;
const MAX_LIST_ROWS_OFFSET = 1_000_000;
const UNSIGNED_INTEGER_PATTERN = /^[0-9]+$/;

function validateListRowsPage(
  { limit, offset }: ListRowsPage,
  code: 'invalid_query' | 'invalid_body' = 'invalid_query',
): ListRowsPage {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_ROWS_LIMIT)
    return bad(code, 'limit must be an integer from 1 to 200');
  if (!Number.isInteger(offset) || offset < 0 || offset > MAX_LIST_ROWS_OFFSET)
    return bad(code, 'offset must be an integer from 0 to 1000000');
  return { limit, offset };
}

function validateExportRowsPage({ limit, offset }: ListRowsPage): ListRowsPage {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EXPORT_ROWS_LIMIT)
    return bad('invalid_query', `limit must be an integer from 1 to ${MAX_EXPORT_ROWS_LIMIT}`);
  if (!Number.isInteger(offset) || offset < 0 || offset > MAX_LIST_ROWS_OFFSET)
    return bad('invalid_query', 'offset must be an integer from 0 to 1000000');
  return { limit, offset };
}

function parsePageNumber(raw: string | null, name: string, fallback: number): number {
  if (raw === null) return fallback;
  if (!UNSIGNED_INTEGER_PATTERN.test(raw))
    return bad('invalid_query', name + ' must be a decimal integer');
  return Number(raw);
}

export function toListRowsResult(
  rows: readonly DatabaseRowDto[],
  page: ListRowsPage | undefined,
): ListRowsResult {
  if (page === undefined) return { rows };
  return {
    rows: rows.slice(0, page.limit),
    nextOffset: rows.length > page.limit ? page.offset + page.limit : null,
  };
}

/** Shapes the rows of a view or query; a store that did not page a paged request is an error. */
export function toViewRowsResult(
  result: readonly DatabaseRowDto[] | ListRowsResult,
  page: ListRowsPage | undefined,
): ListRowsResult {
  if (page === undefined) return { rows: 'rows' in result ? result.rows : result };
  if (!('rows' in result) || result.nextOffset === undefined || result.rows.length > page.limit)
    return bad('invalid_query', 'The store does not support paging for these rows');
  return { rows: result.rows, nextOffset: result.nextOffset };
}

function validateSort(prop: string, order: string, propType: string | undefined): ListRowsSort {
  if (!isDatabasePropertyType(propType) || !SORTABLE_TYPES.has(propType))
    return bad('invalid_query', 'sortProp');
  if (order !== 'asc' && order !== 'desc') return bad('invalid_query', 'Bad order');
  return { prop, order, type: propType };
}

/** `now` decides what relative dates mean. Read it once for each request. */
export function validateListRowsQuery(
  types: ReadonlyMap<string, string>,
  query: ListRowsQuery,
  now: Date = new Date(),
): ValidatedListRowsQuery {
  const f = query.filter;
  const filter =
    f === undefined ? undefined : validateFilter(f.prop, f.op, f.value, types.get(f.prop), now);
  const s = query.sort;
  const sort = s === undefined ? undefined : validateSort(s.prop, s.order, types.get(s.prop));
  return {
    ...(filter === undefined ? {} : { filter }),
    ...(sort === undefined ? {} : { sort }),
    ...(query.page === undefined ? {} : { page: validateListRowsPage(query.page) }),
    ...(hasTimeColumns(types) ? { times: true } : {}),
  };
}

/** Validates export filter and sort with `validateListRowsQuery`, with export's own page bounds. */
export function validateExportRowsQuery(
  types: ReadonlyMap<string, string>,
  query: ExportRowsQuery,
  now: Date = new Date(),
): ValidatedExportRowsQuery {
  const base = validateListRowsQuery(
    types,
    {
      ...(query.filter === undefined ? {} : { filter: query.filter }),
      ...(query.sort === undefined ? {} : { sort: query.sort }),
    },
    now,
  );
  return { ...base, page: validateExportRowsPage(query) };
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(obj).every((k) => allowed.includes(k));
}

const MAX_FILTER_VALUE_LENGTH = 2000;
const MAX_VIEW_FILTERS = 20;
const MAX_VIEW_SORTS = 5;

function viewConfigArray(
  obj: Record<string, unknown>,
  key: 'filters' | 'sorts',
  max: number,
): readonly unknown[] {
  if (!Object.hasOwn(obj, key)) return [];
  const value: unknown = obj[key];
  if (!Array.isArray(value) || value.length > max)
    return bad('invalid_body', `${key} must be an array of at most ${max} items`);
  const out: readonly unknown[] = value;
  return out;
}

/** Checks the filters and sorts of a view config without the columns. A layout is not allowed here. */
function parseViewConfig(input: unknown): DatabaseViewConfigDto {
  if (!isPlainObject(input) || !hasOnlyKeys(input, ['filters', 'sorts']))
    return bad(
      'invalid_body',
      'View config must be an object with only filters, sorts, and layout',
    );
  const filterItems = viewConfigArray(input, 'filters', MAX_VIEW_FILTERS);
  const sortItems = viewConfigArray(input, 'sorts', MAX_VIEW_SORTS);
  const filters: DatabaseViewFilterDto[] = [];
  for (const item of filterItems) {
    if (!isPlainObject(item) || !hasOnlyKeys(item, ['prop', 'op', 'value']))
      return bad('invalid_body', 'Each filter must be an object with prop, op, and optional value');
    const prop = item['prop'];
    const op = item['op'];
    const value: unknown = item['value'];
    if (typeof prop !== 'string' || !isRowFilterOp(op))
      return bad('invalid_body', 'Invalid filter prop or op');
    if (op === 'within' && !isRelativeDateRange(value))
      return bad('invalid_body', 'The value of within must be a known date range');
    const needsValue = op !== 'is_empty' && op !== 'is_not_empty';
    if ((needsValue || Object.hasOwn(item, 'value')) && typeof value !== 'string')
      return bad('invalid_body', 'Filter value must be a string');
    if (typeof value === 'string' && !isCleanLength(value, 0, MAX_FILTER_VALUE_LENGTH))
      return bad(
        'invalid_body',
        'Filter value must be at most 2000 characters without NUL or lone surrogates',
      );
    filters.push({ prop, op, ...(needsValue && typeof value === 'string' ? { value } : {}) });
  }
  const sorts: DatabaseViewSortDto[] = [];
  for (const item of sortItems) {
    if (!isPlainObject(item) || !hasOnlyKeys(item, ['prop', 'order']))
      return bad('invalid_body', 'Each sort must be an object with prop and order');
    const prop = item['prop'];
    const order = item['order'];
    if (typeof prop !== 'string' || (order !== 'asc' && order !== 'desc'))
      return bad('invalid_body', 'Invalid sort prop or order');
    sorts.push({ prop, order });
  }
  return { filters, sorts };
}

const GROUPABLE_TYPES: ReadonlySet<string> = new Set(['select', 'status', 'checkbox']);
const MIN_COLUMN_WIDTH = 60;
const MAX_COLUMN_WIDTH = 1000;

function isColumnWidth(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_COLUMN_WIDTH &&
    value <= MAX_COLUMN_WIDTH
  );
}

/**
 * Reads a layout and leaves out every part that is not valid for the current columns. A board that
 * cannot be grouped any more is a table, because a board always has a `groupBy`.
 */
export function readViewLayout(
  types: ReadonlyMap<string, string>,
  value: unknown,
): DatabaseViewLayoutDto {
  if (!isPlainObject(value)) return { type: 'table' };
  const { type, groupBy, hidden, widths, wrap } = value;
  const canHide = (name: unknown): name is string =>
    typeof name === 'string' && types.has(name) && types.get(name) !== 'title';
  const canGroup = typeof groupBy === 'string' && GROUPABLE_TYPES.has(types.get(groupBy) ?? '');
  return {
    ...(type === 'board' && canGroup
      ? { type, groupBy }
      : { type: type === 'list' ? 'list' : 'table' }),
    ...(Array.isArray(hidden) ? { hidden: [...new Set<unknown>(hidden)].filter(canHide) } : {}),
    ...(isPlainObject(widths)
      ? {
          widths: Object.fromEntries(
            Object.entries(widths).filter(
              (entry): entry is [string, number] => types.has(entry[0]) && isColumnWidth(entry[1]),
            ),
          ),
        }
      : {}),
    ...(typeof wrap === 'boolean' ? { wrap } : {}),
  };
}

/** A new layout is valid when reading it leaves nothing out, so both directions share their rules. */
function validateViewLayout(
  types: ReadonlyMap<string, string>,
  value: unknown,
): DatabaseViewLayoutDto {
  const layout = readViewLayout(types, value);
  if (!isDeepStrictEqual(layout, value))
    return bad(
      'invalid_body',
      'layout must have a type (table, board, or list), groupBy with a select, status, or checkbox column for a board only, and optionally hidden (unique columns, not the title), widths (integers from 60 to 1000 by column), and wrap (boolean)',
    );
  return layout;
}

export function validateViewConfigForTypes(
  types: ReadonlyMap<string, string>,
  input: unknown,
): DatabaseViewConfigDto {
  if (!isPlainObject(input)) return bad('invalid_body', 'View config must be an object');
  const { layout, ...rest } = input;
  const config = parseViewConfig(rest);
  for (const { prop } of [...config.filters, ...config.sorts]) {
    const type = types.get(prop) ?? '';
    if (UNQUERYABLE_TYPES.has(type))
      return bad('invalid_query', `A ${type} cannot be filtered or sorted by`);
  }
  for (const { prop, op, value = '' } of config.filters) {
    try {
      // Only a check, for which any time will do. The config keeps the relative date itself.
      validateFilter(prop, op, value, types.get(prop), new Date(0));
    } catch {
      return bad('invalid_body', 'Invalid filter for property type');
    }
  }
  for (const { prop, order } of config.sorts) {
    try {
      validateSort(prop, order, types.get(prop));
    } catch {
      return bad('invalid_body', 'Invalid sort property or order');
    }
  }
  return Object.hasOwn(input, 'layout')
    ? { ...config, layout: validateViewLayout(types, layout) }
    : config;
}

/** Checks everything about a query body that does not depend on the columns, and fills in the page. */
export function parseRowsQueryBody(body: unknown): RowsQueryInput {
  if (!isPlainObject(body) || !hasOnlyKeys(body, ['filters', 'sorts', 'limit', 'offset']))
    return bad(
      'invalid_body',
      'Body must be an object with only filters, sorts, limit, and offset',
    );
  const { limit = MAX_LIST_ROWS_LIMIT, offset = 0, ...rest } = body;
  const config = parseViewConfig(rest);
  if (typeof limit !== 'number' || typeof offset !== 'number')
    return bad('invalid_body', 'limit and offset must be numbers');
  return { ...config, page: validateListRowsPage({ limit, offset }, 'invalid_body') };
}

/** Checks everything about a count body that does not depend on the columns. */
export function parseRowCountBody(body: unknown): Pick<DatabaseViewConfigDto, 'filters'> {
  if (!isPlainObject(body) || !hasOnlyKeys(body, ['filters']))
    return bad('invalid_body', 'Body must be an object with only filters');
  return { filters: parseViewConfig(body).filters };
}

export function parseViewOrderBody(input: unknown): string[] {
  if (!isPlainObject(input) || Object.keys(input).length !== 1 || !Object.hasOwn(input, 'viewIds'))
    return bad('invalid_body', 'Body must be an object with only viewIds');
  const rawIds: unknown = input['viewIds'];
  if (!Array.isArray(rawIds)) return bad('invalid_body', 'viewIds must be an array');
  const items: readonly unknown[] = rawIds;
  const viewIds: string[] = [];
  for (const item of items) {
    if (!isUuid(item)) return bad('invalid_body', 'viewIds must contain UUID strings');
    viewIds.push(item.toLowerCase());
  }
  if (new Set(viewIds).size !== viewIds.length)
    return bad('invalid_body', 'viewIds must not contain duplicates');
  return viewIds;
}

export function parsePropertyOrderBody(input: unknown): string[] {
  if (!isPlainObject(input) || Object.keys(input).length !== 1 || !Object.hasOwn(input, 'names'))
    return bad('invalid_body', 'Body must be an object with only names');
  const rawNames: unknown = input['names'];
  if (!Array.isArray(rawNames)) return bad('invalid_body', 'names must be an array');
  const items: readonly unknown[] = rawNames;
  const names: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string') return bad('invalid_body', 'names must contain strings');
    names.push(item);
  }
  if (new Set(names).size !== names.length)
    return bad('invalid_body', 'names must not contain duplicates');
  return names;
}

export function parseViewBody(input: unknown): ParsedViewBody {
  if (!isPlainObject(input) || !hasOnlyKeys(input, ['name', 'config']))
    return bad('invalid_body', 'Body must be an object with name and optional config');
  if (!Object.hasOwn(input, 'name')) return bad('invalid_body', 'name is required');
  const rawName = input['name'];
  if (typeof rawName !== 'string' || rawName.includes(NUL) || hasUnpairedSurrogate(rawName))
    return bad('invalid_body', 'name must be a valid string');
  const name = rawName.trim();
  if (name.length < 1 || name.length > 100)
    return bad('invalid_body', 'name must be 1..100 characters after trimming');
  const hasConfig = Object.hasOwn(input, 'config');
  const config: unknown = input['config'];
  if (hasConfig && !isPlainObject(config)) return bad('invalid_body', 'config must be an object');
  return { name, hasConfig, config };
}

export function readStoredViewConfig(value: unknown): DatabaseViewConfigDto {
  if (!isPlainObject(value))
    throw new NotNoteError('invalid_body', 'Stored view config must be an object');
  const rawFilters: unknown = value['filters'];
  const rawSorts: unknown = value['sorts'];
  if (
    (rawFilters !== undefined &&
      (!Array.isArray(rawFilters) || !rawFilters.every((item) => isPlainObject(item)))) ||
    (rawSorts !== undefined &&
      (!Array.isArray(rawSorts) || !rawSorts.every((item) => isPlainObject(item))))
  )
    throw new NotNoteError(
      'invalid_body',
      'Stored view config filters/sorts have an invalid shape',
    );
  return structuredClone(value) as DatabaseViewConfigDto;
}

/** The config of a view as it is answered: what is stored, always with a layout that is valid. */
export function readViewConfig(
  types: ReadonlyMap<string, string>,
  value: unknown,
): DatabaseViewConfigDto & { readonly layout: DatabaseViewLayoutDto } {
  const config = readStoredViewConfig(value);
  return { ...config, layout: readViewLayout(types, config.layout) };
}

function storedViewItems(
  config: Record<string, unknown>,
  key: 'filters' | 'sorts',
  max: number,
  allowedKeys: readonly string[],
): readonly Record<string, unknown>[] {
  if (!Object.hasOwn(config, key)) return [];
  const value: unknown = config[key];
  if (!Array.isArray(value) || value.length > max)
    return bad('invalid_query', `Stored view ${key} must be an array of at most ${max} items`);
  const items: readonly unknown[] = value;
  return items.map((item) =>
    isPlainObject(item) && hasOnlyKeys(item, allowedKeys)
      ? item
      : bad('invalid_query', `Stored view ${key} contain an invalid item`),
  );
}

/**
 * Checks a stored view config against the current properties before its rows are read. A filter or
 * sort that no longer applies throws `invalid_query`, so it is never dropped from the result. `now`
 * decides what relative dates mean. Read it once for each request.
 */
export function validateStoredViewRowsQuery(
  types: ReadonlyMap<string, string>,
  config: unknown,
  page?: ListRowsPage,
  now: Date = new Date(),
): ValidatedViewRowsQuery {
  if (!isPlainObject(config)) return bad('invalid_query', 'Stored view config must be an object');
  const filters = storedViewItems(config, 'filters', MAX_VIEW_FILTERS, ['prop', 'op', 'value']);
  const sorts = storedViewItems(config, 'sorts', MAX_VIEW_SORTS, ['prop', 'order']);
  return {
    filters: filters.map(({ prop, op, value }) => {
      if (typeof prop !== 'string' || !isRowFilterOp(op))
        return bad('invalid_query', 'Stored view filter has an invalid prop or op');
      const needsValue = op !== 'is_empty' && op !== 'is_not_empty';
      if (needsValue && typeof value !== 'string')
        return bad('invalid_query', 'Stored view filter value must be a string');
      const text = typeof value === 'string' ? value : '';
      return validateFilter(prop, op, text, types.get(prop), now);
    }),
    sorts: sorts.map(({ prop, order }) =>
      typeof prop === 'string' && typeof order === 'string'
        ? validateSort(prop, order, types.get(prop))
        : bad('invalid_query', 'Stored view sort has an invalid prop or order'),
    ),
    ...(page === undefined ? {} : { page: validateListRowsPage(page) }),
    ...(hasTimeColumns(types) ? { times: true } : {}),
  };
}

/** Checks a query like a new view and then reads it like a stored one, so both select the same rows. */
export function validateRowsQuery(
  types: ReadonlyMap<string, string>,
  { filters, sorts, page }: RowsQueryInput,
  now: Date = new Date(),
): ValidatedViewRowsQuery {
  const config = validateViewConfigForTypes(types, { filters, sorts });
  const validPage = validateListRowsPage(page, 'invalid_body');
  return validateStoredViewRowsQuery(types, config, validPage, now);
}

/** Checks the filters of a count exactly like those of a query. */
export function validateRowCountFilters(
  types: ReadonlyMap<string, string>,
  filters: DatabaseViewConfigDto['filters'],
  now: Date = new Date(),
): readonly ValidatedListRowsFilter[] {
  const config = validateViewConfigForTypes(types, { filters });
  return validateStoredViewRowsQuery(types, config, undefined, now).filters;
}

/** Adds a layout to the JSON text of a config that has none, without parsing its numbers. */
export function withLayoutJson(configJson: string, layoutJson: string): string {
  const start = configJson.slice(0, -1);
  return `${start}${start.trim() === '{' ? '' : ','}"layout":${layoutJson}}`;
}

const rawViewConfigJson = new WeakMap<DatabaseViewDto, string>();

export function attachRawViewConfigJson(
  dto: DatabaseViewDto,
  rawConfigJson: string,
): DatabaseViewDto {
  rawViewConfigJson.set(dto, rawConfigJson);
  return dto;
}

export function serializeDatabaseViewJson(dto: DatabaseViewDto): string {
  const rawConfig = rawViewConfigJson.get(dto);
  if (rawConfig === undefined) return JSON.stringify(dto);
  return (
    '{"id":' +
    JSON.stringify(dto.id) +
    ',"dataSourceId":' +
    JSON.stringify(dto.dataSourceId) +
    ',"name":' +
    JSON.stringify(dto.name) +
    ',"config":' +
    rawConfig +
    ',"position":' +
    JSON.stringify(dto.position) +
    '}'
  );
}

export function serializeDatabaseViewListJson(views: readonly DatabaseViewDto[]): string {
  return '{"views":[' + views.map(serializeDatabaseViewJson).join(',') + ']}';
}

function parseListRowsPage(sp: Pick<URLSearchParams, 'get'>): ListRowsPage | undefined {
  const limit = sp.get('limit');
  const offset = sp.get('offset');
  if (limit === null && offset === null) return undefined;
  return validateListRowsPage({
    limit: parsePageNumber(limit, 'limit', MAX_LIST_ROWS_LIMIT),
    offset: parsePageNumber(offset, 'offset', 0),
  });
}

export function parseViewRowsQueryParams(
  sp: Pick<URLSearchParams, 'get' | 'keys'>,
): ListRowsPage | undefined {
  for (const key of sp.keys()) {
    if (key !== 'limit' && key !== 'offset')
      return bad('invalid_query', 'Only limit and offset are supported here');
  }
  return parseListRowsPage(sp);
}

function parseListRowsFilterSort(
  sp: Pick<URLSearchParams, 'get'>,
): Pick<ListRowsQuery, 'filter' | 'sort'> {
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
  if (value !== null && value.length > 2000) return bad('invalid_query', 'Value too long');
  let filter: ListRowsFilterInput | undefined;
  if (filterProp !== null) {
    if (
      op === null ||
      !isRowFilterOp(op) ||
      (value === null && op !== 'is_empty' && op !== 'is_not_empty')
    )
      return bad('invalid_query', 'op and value required');
    filter = { prop: filterProp, op, value: value ?? '' };
  } else if (op !== null || value !== null) {
    return bad('invalid_query', 'filterProp required with op/value');
  }
  const sort: ListRowsSortInput | undefined =
    sortProp === null ? undefined : { prop: sortProp, order };
  return {
    ...(filter === undefined ? {} : { filter }),
    ...(sort === undefined ? {} : { sort }),
  };
}

export function parseListRowsQueryParams(sp: Pick<URLSearchParams, 'get'>): ListRowsQuery {
  const filterSort = parseListRowsFilterSort(sp);
  const page = parseListRowsPage(sp);
  return { ...filterSort, ...(page === undefined ? {} : { page }) };
}

/** Filter/sort syntax is identical to row listing; paging has export's larger `limit` ceiling. */
export function parseExportRowsQueryParams(sp: Pick<URLSearchParams, 'get'>): {
  query: ExportRowsQuery;
  escape: boolean;
} {
  const filterSort = parseListRowsFilterSort(sp);
  const page = validateExportRowsPage({
    limit: parsePageNumber(sp.get('limit'), 'limit', MAX_EXPORT_ROWS_LIMIT),
    offset: parsePageNumber(sp.get('offset'), 'offset', 0),
  });
  return {
    query: { ...filterSort, limit: page.limit, offset: page.offset },
    escape: sp.get('escape') !== 'none',
  };
}

function numericSqlOp(kind: Kind): string | null {
  switch (kind) {
    case 'number_eq':
      return '=';
    case 'number_neq':
      return '<>';
    case 'number_gt':
      return '>';
    case 'number_gte':
      return '>=';
    case 'number_lt':
      return '<';
    case 'number_lte':
      return '<=';
    default:
      return null;
  }
}

function dateSqlOp(kind: Kind): string | null {
  switch (kind) {
    case 'date_eq':
      return '=';
    case 'date_neq':
      return '<>';
    case 'date_gt':
      return '>';
    case 'date_gte':
      return '>=';
    case 'date_lt':
      return '<';
    case 'date_lte':
      return '<=';
    default:
      return null;
  }
}

const TIME_COLUMN_SQL: Readonly<Record<TimePropertyType, string>> = {
  created_time: 'created_at',
  last_edited_time: 'updated_at',
};

/** The time of a row as text in ISO 8601. */
export const isoTimeSql = (row: string, type: TimePropertyType): string =>
  `to_char(${row}.${TIME_COLUMN_SQL[type]} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** Selects or returns the `RowTimes` of a row. `row` is the name of `rows` in the statement. */
export const rowTimesSql = (row: 'r' | 'rows'): string =>
  `${isoTimeSql(row, 'created_time')} AS created_time, ${isoTimeSql(row, 'last_edited_time')} AS last_edited_time`;

/** Compares with the start of the day in UTC or of the next one, so a filter means the whole day. */
function timeFilterSql(
  { kind, value, last }: ValidatedListRowsFilter,
  type: TimePropertyType,
  bind: (v: unknown) => string,
): string {
  const time = 'r.' + TIME_COLUMN_SQL[type];
  const day = bind(value);
  const start = `(${day}::date::timestamp AT TIME ZONE 'UTC')`;
  const endOf = (d: string): string => `((${d}::date + 1)::timestamp AT TIME ZONE 'UTC')`;
  const end = endOf(day);
  switch (kind) {
    case 'time_eq':
      return `(${time} >= ${start} AND ${time} < ${end})`;
    case 'time_gt':
      return `${time} >= ${end}`;
    case 'time_gte':
      return `${time} >= ${start}`;
    case 'time_lt':
      return `${time} < ${start}`;
    case 'time_lte':
      return `${time} < ${end}`;
    case 'time_within':
      return `(${time} >= ${start} AND ${time} < ${endOf(bind(last))})`;
    default:
      return bad('invalid_query', 'Unsupported filter kind');
  }
}

/**
 * True only for an array of strings that has the option `v`. The type check is needed because `?` also
 * finds a plain string, and `strict` because the path would otherwise look inside nested arrays.
 */
function hasOptionSql(k: string, v: string): string {
  const list = '(r.values -> ' + k + ')';
  return (
    '(jsonb_typeof' +
    list +
    " = 'array' AND " +
    list +
    ' ? ' +
    v +
    ' AND NOT ' +
    list +
    ' @? \'strict $[*] ? (@.type() <> "string")\')'
  );
}

/** The links of the column with the name `k`. `relations` has an index for both of its rows. */
const columnLinksSql = (k: string): string =>
  `relations l JOIN properties p ON p.workspace_id = $1 AND p.id = l.property_id AND p.data_source_id = $2 AND p.name = ${k}`;

/**
 * `contains` finds only links to a row that the reader may see. It would otherwise tell which rows are
 * linked to a hidden one, and `hiddenCount` tells only how many hidden links there are.
 */
function relationFilterSql(
  { kind, prop, value }: ValidatedListRowsFilter,
  bind: (v: unknown) => string,
  readerId: string | null,
): string {
  const links = columnLinksSql(bind(prop));
  if (kind !== 'relation_contains') {
    const exists = `EXISTS (SELECT 1 FROM ${links} WHERE l.workspace_id = $1 AND l.source_row_id = r.id)`;
    return kind === 'relation_is_empty' ? 'NOT ' + exists : exists;
  }
  const target = `l.workspace_id = $1 AND l.target_row_id = ${bind(value)}::uuid`;
  const visible = readerId === null ? '' : visibleTargetSql(bind(readerId));
  // `r` is the linked row inside of the parentheses.
  return `r.id IN (SELECT l.source_row_id FROM ${links} JOIN rows r ON r.workspace_id = $1 AND r.id = l.target_row_id WHERE ${target}${visible})`;
}

function filterFragment(
  filter: ValidatedListRowsFilter,
  bind: (v: unknown) => string,
  readerId: string | null,
): string {
  if (filter.type !== undefined) return timeFilterSql(filter, filter.type, bind);
  if (filter.kind.startsWith('relation_')) return relationFilterSql(filter, bind, readerId);
  if (filter.kind === 'is_empty' || filter.kind === 'is_not_empty') {
    const k = bind(filter.prop);
    return filter.kind === 'is_empty'
      ? '(r.values -> ' + k + ' IS NULL OR r.values ->> ' + k + " = '')"
      : '(r.values -> ' + k + ' IS NOT NULL AND r.values ->> ' + k + " <> '')";
  }
  if (filter.kind === 'multi_select_is_empty' || filter.kind === 'multi_select_is_not_empty') {
    const k = bind(filter.prop);
    return filter.kind === 'multi_select_is_empty'
      ? '(r.values -> ' +
          k +
          ' IS NULL OR r.values -> ' +
          k +
          " = '[]'::jsonb OR r.values ->> " +
          k +
          " = '')"
      : '(r.values -> ' +
          k +
          ' IS NOT NULL AND r.values -> ' +
          k +
          " <> '[]'::jsonb AND r.values ->> " +
          k +
          " <> '')";
  }
  const k = bind(filter.prop);
  const v = bind(String(filter.value));
  switch (filter.kind) {
    case 'text_eq':
      return '(r.values ->> ' + k + ') = ' + v;
    case 'text_neq':
      return '(r.values ->> ' + k + ') IS DISTINCT FROM ' + v;
    case 'text_contains':
      return '(position(lower(' + v + ') in lower(coalesce(r.values ->> ' + k + ", ''))) > 0)";
    case 'text_not_contains':
      return '(position(lower(' + v + ') in lower(coalesce(r.values ->> ' + k + ", ''))) = 0)";
    case 'text_starts_with':
      return '(position(lower(' + v + ') in lower(coalesce(r.values ->> ' + k + ", ''))) = 1)";
    case 'text_ends_with':
      return (
        '(jsonb_typeof(r.values -> ' +
        k +
        ") = 'string' AND right(lower(r.values ->> " +
        k +
        '), length(lower(' +
        v +
        '))) = lower(' +
        v +
        '))'
      );
    case 'date_within': {
      const stored = `(r.values ->> ${k})`;
      return `(jsonb_typeof(r.values -> ${k}) = 'string' AND length${stored} = 10 AND ${stored} >= ${v} AND ${stored} <= ${bind(filter.last)})`;
    }
    case 'multi_select_contains':
      return hasOptionSql(k, v);
    case 'multi_select_not_contains':
      return '(' + hasOptionSql(k, v) + ' IS NOT TRUE)';
    case 'boolean_eq':
      return (
        '(jsonb_typeof(r.values -> ' + k + ") = 'boolean' AND (r.values ->> " + k + ') = ' + v + ')'
      );
    case 'boolean_neq':
      return (
        '(jsonb_typeof(r.values -> ' +
        k +
        ") = 'boolean' AND (r.values ->> " +
        k +
        ') <> ' +
        v +
        ')'
      );
    default: {
      const nOp = numericSqlOp(filter.kind);
      if (nOp !== null)
        return (
          '(jsonb_typeof(r.values -> ' +
          k +
          ") = 'number' AND (r.values ->> " +
          k +
          ')::numeric ' +
          nOp +
          ' ' +
          v +
          ')'
        );
      const dOp = dateSqlOp(filter.kind);
      if (dOp !== null)
        return (
          '(jsonb_typeof(r.values -> ' +
          k +
          ") = 'string' AND length(r.values ->> " +
          k +
          ') = 10 AND (r.values ->> ' +
          k +
          ') ' +
          dOp +
          ' ' +
          v +
          ')'
        );
      return bad('invalid_query', 'Unsupported filter kind');
    }
  }
}

function pgPosition(needle: string, hay: string): number {
  return needle === '' ? 1 : hay.indexOf(needle) + 1;
}

/**
 * Lowercases each character on its own, like `lower` in Postgres. `toLowerCase` on a whole text gives a
 * capital sigma another form at the end of a word, which is where `ends_with` looks, and adds a
 * combining dot to the `i` of a dotted capital I.
 */
function lowerEach(text: string): string {
  return Array.from(text, (character) => (character === 'İ' ? 'i' : character.toLowerCase())).join(
    '',
  );
}

function hasOption(stored: unknown, option: string): boolean {
  return (
    Array.isArray(stored) &&
    stored.every((item) => typeof item === 'string') &&
    stored.includes(option)
  );
}

function linksIn(value: unknown): RelationValueDto {
  const { items, hiddenCount } = isPlainObject(value) ? value : {};
  return {
    items: Array.isArray(items) ? items : [],
    hiddenCount: typeof hiddenCount === 'number' ? hiddenCount : 0,
  };
}

/** `values` are those of an answer, so they include the time columns and the links. */
export function matchesValidatedFilter(
  values: RowValues,
  filter: ValidatedListRowsFilter,
): boolean {
  const has = Object.hasOwn(values, filter.prop);
  const v: unknown = has ? values[filter.prop] : undefined;
  const target = String(filter.value);
  const last = filter.last ?? target;
  // The day in UTC of a time. Without one, no comparison is true.
  const day = typeof v === 'string' ? v.slice(0, 10) : NaN;
  switch (filter.kind) {
    case 'time_eq':
      return day === target;
    case 'time_gt':
      return day > target;
    case 'time_gte':
      return day >= target;
    case 'time_lt':
      return day < target;
    case 'time_lte':
      return day <= target;
    case 'time_within':
      return day >= target && day <= last;
    case 'text_eq':
      return typeof v === 'string' && v === target;
    case 'text_neq':
      return (typeof v === 'string' ? v : null) !== target;
    case 'text_contains':
      return pgPosition(target.toLowerCase(), (typeof v === 'string' ? v : '').toLowerCase()) > 0;
    case 'text_not_contains':
      return pgPosition(target.toLowerCase(), (typeof v === 'string' ? v : '').toLowerCase()) === 0;
    case 'text_starts_with':
      return pgPosition(target.toLowerCase(), (typeof v === 'string' ? v : '').toLowerCase()) === 1;
    case 'text_ends_with':
      return typeof v === 'string' && lowerEach(v).endsWith(lowerEach(target));
    case 'number_eq':
      return typeof v === 'number' && Number.isFinite(v) && v === Number(filter.value);
    case 'number_neq':
      return typeof v === 'number' && Number.isFinite(v) && v !== Number(filter.value);
    case 'number_gt':
      return typeof v === 'number' && Number.isFinite(v) && v > Number(filter.value);
    case 'number_gte':
      return typeof v === 'number' && Number.isFinite(v) && v >= Number(filter.value);
    case 'number_lt':
      return typeof v === 'number' && Number.isFinite(v) && v < Number(filter.value);
    case 'number_lte':
      return typeof v === 'number' && Number.isFinite(v) && v <= Number(filter.value);
    case 'boolean_eq':
      return typeof v === 'boolean' && (v ? 'true' : 'false') === target;
    case 'boolean_neq':
      return typeof v === 'boolean' && (v ? 'true' : 'false') !== target;
    case 'date_eq':
      return typeof v === 'string' && v.length === 10 && v === target;
    case 'date_neq':
      return typeof v === 'string' && v.length === 10 && v !== target;
    case 'date_gt':
      return typeof v === 'string' && v.length === 10 && v > target;
    case 'date_gte':
      return typeof v === 'string' && v.length === 10 && v >= target;
    case 'date_lt':
      return typeof v === 'string' && v.length === 10 && v < target;
    case 'date_lte':
      return typeof v === 'string' && v.length === 10 && v <= target;
    case 'date_within':
      return typeof v === 'string' && v.length === 10 && v >= target && v <= last;
    case 'is_empty':
      return !has || v === '';
    case 'is_not_empty':
      return has && v !== '';
    case 'multi_select_is_empty':
      return !has || v === '' || (Array.isArray(v) && v.length === 0);
    case 'multi_select_is_not_empty':
      return has && v !== '' && !(Array.isArray(v) && v.length === 0);
    case 'multi_select_contains':
      return hasOption(v, target);
    case 'multi_select_not_contains':
      return !hasOption(v, target);
    case 'relation_is_empty':
      return linksIn(v).items.length + linksIn(v).hiddenCount === 0;
    case 'relation_is_not_empty':
      return linksIn(v).items.length + linksIn(v).hiddenCount > 0;
    case 'relation_contains':
      return linksIn(v).items.some((item) => item.rowId === target);
  }
}

/**
 * `title` and `text` keep the default null order of Postgres. Every other type is guarded by its JSON
 * type, so a stored value that cannot be used is `NULL`, never fails a cast, and always comes last.
 */
function sortFragment(sort: ListRowsSort, bind: (v: unknown) => string): string {
  const direction = sort.order === 'desc' ? ' DESC' : ' ASC';
  // Rows with the same answered time are tied, although Postgres stores microseconds.
  if (isTimePropertyType(sort.type))
    return `date_trunc('milliseconds', r.${TIME_COLUMN_SQL[sort.type]})${direction}`;
  const k = bind(sort.prop);
  const text = '(r.values ->> ' + k + ')';
  const guarded = (jsonType: 'number' | 'boolean' | 'string', value: string): string =>
    'CASE WHEN jsonb_typeof(r.values -> ' +
    k +
    ") = '" +
    jsonType +
    "' THEN " +
    value +
    ' END' +
    direction +
    ' NULLS LAST';
  switch (sort.type) {
    case 'number':
      return guarded('number', text + '::numeric');
    case 'checkbox':
      return guarded('boolean', text + '::boolean');
    case 'date':
      return guarded(
        'string',
        'substring(' + text + " from '" + SORTABLE_DATE_PATTERN.source + "')",
      );
    case 'select':
    case 'status':
    case 'url':
    case 'email':
    case 'phone':
      return guarded('string', 'NULLIF(' + text + ", '')");
    default:
      return text + direction;
  }
}

/**
 * Keeps out every row whose page has the effective level `none` for the reader. `denied` holds the
 * pages with that level: it starts at the pages with a `none` grant and at the row pages of databases
 * with one, and follows child pages until one has a grant of its own, as `chainLevelsWithDatabases`
 * does. A denied row page without child pages is left out, because its database is closed anyway.
 *
 * Without a `none` grant there is nothing to visit, and otherwise each denied page costs one index
 * lookup. `OFFSET 0` and `unnest(ARRAY(...))` are there to keep it that way: the planner guesses far
 * too many rows for a recursive query, and would then read all pages again for every level of the tree.
 *
 * The row pages in the trash are left out in the same way, whatever grants they have.
 */
function visibleRowSql(reader: string): string {
  const withoutOwnGrant = (page: string): string =>
    `(${pageGrantLevelSql('$1', page, reader)} IS NULL)`;
  const deniedPages = `SELECT p.id AS page_id FROM pages p WHERE p.workspace_id = $1 AND ${pageGrantLevelSql('$1', 'p.id', reader)} = 'none'`;
  const deniedDatabases = `SELECT dr.page_id FROM rows dr JOIN data_sources ds ON ds.workspace_id = $1 AND ds.id = dr.data_source_id WHERE dr.workspace_id = $1 AND ${databaseGrantLevelSql('$1', 'ds.database_id', reader)} = 'none' AND EXISTS (SELECT 1 FROM pages c WHERE c.workspace_id = $1 AND c.parent_id = dr.page_id) AND ${withoutOwnGrant('dr.page_id')}`;
  const children = `SELECT p.id FROM pages p WHERE p.workspace_id = $1 AND p.parent_id = d.id AND ${withoutOwnGrant('p.id')} OFFSET 0`;
  return ` AND r.page_id NOT IN (SELECT unnest(ARRAY(WITH RECURSIVE denied (id) AS (SELECT unnest(ARRAY(${deniedPages} UNION ALL ${deniedDatabases})) UNION SELECT c.id FROM denied d CROSS JOIN LATERAL (${children}) c) SELECT id FROM denied UNION ALL SELECT t.id FROM pages t WHERE t.workspace_id = $1 AND t.kind = 'database_row' AND NOT (${livePageSql('t')}))))`;
}

/**
 * Keeps out every linked row `r` that the reader may not see. The routes for rows check the level on
 * the database first, but a link can lead to another one, so its level is part of this condition.
 */
export function visibleTargetSql(reader: string): string {
  return ` AND NOT EXISTS (SELECT 1 FROM data_sources ds WHERE ds.workspace_id = $1 AND ds.id = r.data_source_id AND ${databaseGrantLevelSql('$1', 'ds.database_id', reader)} = 'none')${visibleRowSql(reader)}`;
}

/** Binds `limit + 1` (the extra row only tells that more exist) and `offset`. */
function limitSql(page: ListRowsPage | undefined, bind: (v: unknown) => string): string {
  if (page === undefined) return ' LIMIT 200';
  const limit = bind(page.limit + 1);
  const offset = bind(page.offset);
  return ' LIMIT ' + limit + ' OFFSET ' + offset;
}

/**
 * Selects from the rows of a data source that match every filter and whose page the reader may see.
 * Row queries and counts both come from here, so they always agree on the rows. `tail` returns what
 * follows the conditions and binds its parameters after the filters and before the reader.
 */
function selectRowsSql(
  columns: string,
  [wsId, dsId, readerId]: readonly [wsId: string, dsId: string, readerId: string | null],
  filters: readonly ValidatedListRowsFilter[],
  tail: (bind: (v: unknown) => string) => string,
): CompiledListRowsSql {
  const params: unknown[] = [wsId, dsId];
  const bind = (v: unknown): string => {
    params.push(v);
    return '$' + String(params.length);
  };
  const from = ' FROM rows r WHERE r.workspace_id = $1 AND r.data_source_id = $2';
  const where = filters.map((filter) => ' AND ' + filterFragment(filter, bind, readerId)).join('');
  const rest = tail(bind);
  const visible = readerId === null ? '' : visibleRowSql(bind(readerId));
  return { sql: 'SELECT ' + columns + from + where + visible + rest, params };
}

/**
 * Builds the row query of a view config, saved or not: every filter joined with `AND`, the sorts in
 * their order, and `r.id ASC` once as the last tie-break. Placeholders are `$1` = `wsId`, `$2` =
 * `dsId`, then the filter key/value parameters (key only for `is_empty`/`is_not_empty`), then one key
 * parameter per sort, then the page parameters of `limitSql`, then `readerId`. Key placeholders are
 * bound once and reused, so the highest `$n` always equals `params.length`. The time columns have no
 * key: their filters bind only the day, and their sorts bind nothing. `within` binds the last day after
 * the first one. `contains` of a relation also binds the reader.
 *
 * The query leaves out rows whose page the reader may not read. This happens before sorting and
 * paging, so a page is always full and hidden rows leave no gap. `null` shows every row; stores must
 * pass the caller.
 */
export function buildViewRowsSql(
  wsId: string,
  dsId: string,
  query: ValidatedViewRowsQuery,
  readerId: string | null,
  extraColumns = '',
): CompiledListRowsSql {
  const target = [wsId, dsId, readerId] as const;
  const columns =
    'r.id, r.page_id, r.values' + (query.times ? ', ' + rowTimesSql('r') : '') + extraColumns;
  return selectRowsSql(columns, target, query.filters, (bind) => {
    const order = [...query.sorts.map((sort) => sortFragment(sort, bind)), 'r.id ASC'].join(', ');
    return ' ORDER BY ' + order + limitSql(query.page, bind);
  });
}

/** Counts the rows that `buildViewRowsSql` returns over all pages for the same filters and reader. */
export function buildRowCountSql(
  wsId: string,
  dsId: string,
  filters: readonly ValidatedListRowsFilter[],
  readerId: string,
): CompiledListRowsSql {
  return selectRowsSql('count(*)::int AS count', [wsId, dsId, readerId], filters, () => '');
}

/** The same query for the one optional filter and sort of a row list. */
export function buildListRowsSql(
  wsId: string,
  dsId: string,
  { filter, sort, page, times }: ValidatedListRowsQuery,
  readerId: string | null,
  extraColumns = '',
): CompiledListRowsSql {
  const query: ValidatedViewRowsQuery = {
    filters: filter === undefined ? [] : [filter],
    sorts: sort === undefined ? [] : [sort],
    ...(page === undefined ? {} : { page }),
    ...(times === undefined ? {} : { times }),
  };
  return buildViewRowsSql(wsId, dsId, query, readerId, extraColumns);
}
