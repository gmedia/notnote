import { NotNoteError } from '@notnote/shared';
import { isListOf, isRecord } from './api-call.js';
import { isOneOf } from './property-config.js';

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
] as const;
export type RowFilterOp = (typeof ROW_FILTER_OPS)[number];

export const ROW_SORT_ORDERS = ['asc', 'desc'] as const;
export type RowSortOrder = (typeof ROW_SORT_ORDERS)[number];

export type RowFilterValue = string | number | boolean | null;

export interface RowFilter {
  /** Name of the property. */
  readonly prop: string;
  /** The API decides which operators a property type supports. */
  readonly op: RowFilterOp;
  /**
   * Sent as text, because the API takes only text: `10` as `'10'`, and `null` as `'null'`. To find
   * rows without a value, use `is_empty`. Only `is_empty` and `is_not_empty` work without a `value`.
   */
  readonly value?: RowFilterValue | undefined;
}

export interface RowSort {
  /** Name of the property. */
  readonly prop: string;
  readonly order: RowSortOrder;
}

export interface RowsQuery {
  readonly filter?: RowFilter | undefined;
  readonly sort?: RowSort | undefined;
}

export interface PageQuery {
  /** From 1 to 200. 200 by default. */
  readonly limit?: number | undefined;
  /** 0 by default. Pass the `nextOffset` of the previous page to get the next one. */
  readonly offset?: number | undefined;
}

export interface RowsPageQuery extends RowsQuery, PageQuery {}

export interface RowCountQuery {
  /** At most 20. A row must match all filters. */
  readonly filters?: readonly RowFilter[] | undefined;
}

export interface RowsConfigQuery extends RowCountQuery {
  /** At most 5. The first sort is the most significant one. */
  readonly sorts?: readonly RowSort[] | undefined;
}

export interface RowsConfigPageQuery extends RowsConfigQuery, PageQuery {}

export const VIEW_LAYOUT_TYPES = ['table', 'board', 'list'] as const;
export type ViewLayoutType = (typeof VIEW_LAYOUT_TYPES)[number];

interface ViewLayoutColumns {
  /** Names of the properties that the view does not show. The title cannot be hidden. */
  readonly hidden?: readonly string[] | undefined;
  /** Whole numbers from 60 to 1000 by property name. */
  readonly widths?: Readonly<Record<string, number>> | undefined;
  readonly wrap?: boolean | undefined;
}

export interface BoardViewLayout extends ViewLayoutColumns {
  readonly type: 'board';
  /** Name of a `select`, `status` or `checkbox` property. */
  readonly groupBy: string;
}

export interface UngroupedViewLayout extends ViewLayoutColumns {
  readonly type: Exclude<ViewLayoutType, 'board'>;
  readonly groupBy?: undefined;
}

/** How a view shows its rows. It does not change which rows the API returns. */
export type ViewLayout = BoardViewLayout | UngroupedViewLayout;

export interface ViewConfig {
  /** A row must match all filters. */
  readonly filters: readonly RowFilter[];
  /** The first sort is the most significant one. */
  readonly sorts: readonly RowSort[];
  /**
   * Missing in the answers of an older API. An update of the config without it keeps the layout, and
   * with it replaces the whole layout.
   */
  readonly layout?: ViewLayout | undefined;
}

type QueryParams = Readonly<Record<string, string>>;
type QueryBody = Readonly<Record<string, unknown>>;

interface SentFilter extends RowFilter {
  readonly value?: string;
}

export function rowsParams(query: RowsQuery = {}): QueryParams {
  assertFields('query', query, ['filter', 'sort']);
  const filter = query.filter === undefined ? undefined : checkedFilter(query.filter);
  const sort = query.sort === undefined ? undefined : checkedSort(query.sort);
  return {
    ...(filter && { filterProp: filter.prop, op: filter.op }),
    ...(filter?.value !== undefined && { value: filter.value }),
    ...(sort && { sortProp: sort.prop, order: sort.order }),
  };
}

export function rowsPageParams(query: RowsPageQuery = {}): QueryParams {
  assertFields('query', query, ['filter', 'sort', 'limit', 'offset']);
  const { limit, offset, ...rest } = query;
  return { ...rowsParams(rest), ...pageParams({ limit, offset }) };
}

/** Always has an `offset`, because the API leaves out `nextOffset` when a request has no paging. */
export function pageParams(query: PageQuery = {}): QueryParams {
  assertFields('query', query, ['limit', 'offset']);
  const { limit, offset = 0 } = query;
  return {
    ...(limit !== undefined && { limit: String(checkedCount('limit', limit)) }),
    offset: String(checkedCount('offset', offset)),
  };
}

export function rowCountBody(query: RowCountQuery = {}): QueryBody {
  assertFields('query', query, ['filters']);
  const { filters } = query;
  return {
    ...(filters !== undefined && { filters: checkedList('filters', filters).map(checkedFilter) }),
  };
}

export function rowsConfigBody(query: RowsConfigQuery = {}): QueryBody {
  assertFields('query', query, ['filters', 'sorts']);
  const { filters, sorts } = query;
  return {
    ...rowCountBody({ filters }),
    ...(sorts !== undefined && { sorts: checkedList('sorts', sorts).map(checkedSort) }),
  };
}

export function rowsConfigPageBody(query: RowsConfigPageQuery = {}): QueryBody {
  assertFields('query', query, ['filters', 'sorts', 'limit', 'offset']);
  const { limit, offset, ...rest } = query;
  return {
    ...rowsConfigBody(rest),
    ...(limit !== undefined && { limit: checkedCount('limit', limit) }),
    ...(offset !== undefined && { offset: checkedCount('offset', offset) }),
  };
}

export function checkedViewConfig(config: ViewConfig): ViewConfig {
  assertFields('config', config, ['filters', 'sorts', 'layout']);
  const { filters, sorts, layout } = config;
  if (!Array.isArray(filters) || !Array.isArray(sorts)) {
    throw invalidQuery('config must have a list of filters and a list of sorts');
  }
  return {
    filters: filters.map(checkedFilter),
    sorts: sorts.map(checkedSort),
    ...(layout !== undefined && { layout: checkedLayout(layout) }),
  };
}

export function isViewConfig(value: unknown): value is ViewConfig {
  return (
    isRecord(value) &&
    isListOf(value['filters'], isRowFilter) &&
    isListOf(value['sorts'], isRowSort) &&
    (value['layout'] === undefined || isViewLayout(value['layout']))
  );
}

function isViewLayout(value: unknown): value is ViewLayout {
  if (!isRecord(value)) {
    return false;
  }
  const { type, groupBy, hidden, widths, wrap } = value;
  return (
    isOneOf(type, VIEW_LAYOUT_TYPES) &&
    (type === 'board' ? typeof groupBy === 'string' : groupBy === undefined) &&
    (hidden === undefined || isListOf(hidden, isText)) &&
    (widths === undefined || (isRecord(widths) && Object.values(widths).every(Number.isInteger))) &&
    (wrap === undefined || typeof wrap === 'boolean')
  );
}

function isText(value: unknown): value is string {
  return typeof value === 'string';
}

function isRowFilter(value: unknown): value is RowFilter {
  return (
    isRecord(value) &&
    typeof value['prop'] === 'string' &&
    ROW_FILTER_OPS.some((op) => op === value['op']) &&
    (value['value'] === undefined || isRowFilterValue(value['value']))
  );
}

function isRowFilterValue(value: unknown): value is RowFilterValue {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    Number.isFinite(value)
  );
}

function isRowSort(value: unknown): value is RowSort {
  return (
    isRecord(value) &&
    typeof value['prop'] === 'string' &&
    ROW_SORT_ORDERS.some((order) => order === value['order'])
  );
}

function checkedFilter(filter: RowFilter): SentFilter {
  assertFields('filter', filter, ['prop', 'op', 'value']);
  const { prop, op, value } = filter;
  assertText('prop of a filter', prop);
  assertOneOf('op of a filter', op, ROW_FILTER_OPS);
  if (value === undefined) {
    return { prop, op };
  }
  if (!isRowFilterValue(value)) {
    throw invalidQuery('value of a filter must be a string, a finite number, a boolean or null');
  }
  return { prop, op, value: String(value) };
}

function checkedSort(sort: RowSort): RowSort {
  assertFields('sort', sort, ['prop', 'order']);
  const { prop, order } = sort;
  assertText('prop of a sort', prop);
  assertOneOf('order of a sort', order, ROW_SORT_ORDERS);
  return { prop, order };
}

function checkedLayout(layout: ViewLayout): ViewLayout {
  assertFields('layout', layout, ['type', 'groupBy', 'hidden', 'widths', 'wrap']);
  if (!isViewLayout(layout)) {
    throw invalidQuery(
      `layout must have a type (${VIEW_LAYOUT_TYPES.join(', ')}), a groupBy for a board only, and optionally hidden (names), widths (whole numbers by name) and wrap (a boolean)`,
    );
  }
  return layout;
}

function checkedList<T>(name: string, value: readonly T[]): readonly T[] {
  if (!Array.isArray(value)) {
    throw invalidQuery(`${name} must be a list`);
  }
  return value;
}

function checkedCount(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalidQuery(`${name} must be a whole number from 0`);
  }
  return value;
}

function assertText(name: string, value: unknown): void {
  if (typeof value !== 'string' || value === '') {
    throw invalidQuery(`${name} must be a non-empty string`);
  }
}

function assertOneOf(name: string, value: unknown, allowed: readonly string[]): void {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw invalidQuery(`${name} must be one of ${allowed.join(', ')}`);
  }
}

/** Refuses a field that would not be sent, so that nothing the caller gave is dropped silently. */
function assertFields(name: string, value: unknown, allowed: readonly string[]): void {
  if (!isRecord(value) || Object.keys(value).some((key) => !allowed.includes(key))) {
    throw invalidQuery(`${name} must be an object with only ${allowed.join(', ')}`);
  }
}

function invalidQuery(message: string): NotNoteError {
  return new NotNoteError('invalid_query', message);
}
