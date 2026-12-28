import { NotNoteError } from '@notnote/shared';
import { FILTER_OPERATORS } from './index.js';
import type { FilterOperator } from './index.js';

export interface ValidatedViewFilter {
  readonly propertyId: string;
  readonly operator: FilterOperator;
  readonly value?: unknown;
}

export interface ValidatedViewSort {
  readonly propertyId: string;
  readonly direction: 'asc' | 'desc';
}

export interface ValidatedViewConfig {
  readonly filters: readonly ValidatedViewFilter[];
  readonly sorts: readonly ValidatedViewSort[];
  readonly groupBy?: string;
  readonly search?: string;
}

export interface ViewRowGroup {
  readonly key: string;
  readonly label: string;
  readonly rows: readonly Record<string, unknown>[];
}

const MAX_FILTERS = 50;
const MAX_SORTS = 10;
const MAX_IDENTIFIER_LENGTH = 200;
const MAX_FILTER_STRING_LENGTH = 2000;
const MAX_OPTION_LENGTH = 200;

const ALLOWED_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'filters',
  'sorts',
  'groupBy',
  'search',
]);
const ALLOWED_FILTER_KEYS: ReadonlySet<string> = new Set(['propertyId', 'operator', 'value']);
const ALLOWED_SORT_KEYS: ReadonlySet<string> = new Set(['propertyId', 'direction']);

const UNGROUPED_KEY = '__ungrouped__';

let filterOperatorSet: ReadonlySet<string> | undefined;

function invalidView(reason: string): NotNoteError {
  return new NotNoteError('invalid_view_config', reason);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertAllowedKeys(
  item: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  if (Object.keys(item).some((key) => !allowed.has(key))) {
    throw invalidView(`${label} contains an unknown key`);
  }
}

function isFilterOperator(value: unknown): value is FilterOperator {
  if (typeof value !== 'string') {
    return false;
  }
  filterOperatorSet ??= new Set<string>(FILTER_OPERATORS);
  return filterOperatorSet.has(value);
}

function requireTrimmedIdentifier(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw invalidView(`${label} must be a string with trimmed length 1 to 200 characters`);
  }
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_IDENTIFIER_LENGTH) {
    throw invalidView(`${label} must be a string with trimmed length 1 to 200 characters`);
  }
  return trimmed;
}

function validateFilterValue(operator: FilterOperator, item: Record<string, unknown>): unknown {
  if (operator === 'within') {
    if (!Array.isArray(item.value)) {
      throw invalidView('within filter value must be an array of two finite numbers');
    }
    const bounds: readonly unknown[] = item.value;
    const min = bounds[0];
    const max = bounds[1];
    if (bounds.length !== 2) {
      throw invalidView('within filter value must contain exactly two bounds');
    }
    if (
      typeof min !== 'number' ||
      !Number.isFinite(min) ||
      typeof max !== 'number' ||
      !Number.isFinite(max)
    ) {
      throw invalidView('within bounds must be finite numbers');
    }
    if (min > max) {
      throw invalidView('within minimum must not exceed maximum');
    }
    return [min, max];
  }

  const value: unknown = item.value;
  if (value === null) {
    if (operator === 'eq' || operator === 'neq') {
      return null;
    }
    throw invalidView('null filter value is allowed only for eq and neq');
  }
  if (typeof value === 'string') {
    if (value.length > MAX_FILTER_STRING_LENGTH) {
      throw invalidView('string filter value must be at most 2000 characters');
    }
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  throw invalidView('filter value must be a string, finite number, boolean, or allowed null');
}

function validateFilter(item: unknown): ValidatedViewFilter {
  if (!isPlainObject(item)) {
    throw invalidView('each filter must be a plain object');
  }
  assertAllowedKeys(item, ALLOWED_FILTER_KEYS, 'filter');
  const propertyId = requireTrimmedIdentifier(item.propertyId, 'filter propertyId');
  const operatorValue: unknown = item.operator;
  if (!isFilterOperator(operatorValue)) {
    throw invalidView('filter operator must be one of FILTER_OPERATORS');
  }
  if (operatorValue === 'is_empty' || operatorValue === 'is_not_empty') {
    return { propertyId, operator: operatorValue };
  }
  if (!('value' in item)) {
    throw invalidView('filter value is required for this operator');
  }
  return { propertyId, operator: operatorValue, value: validateFilterValue(operatorValue, item) };
}

function validateSort(item: unknown): ValidatedViewSort {
  if (!isPlainObject(item)) {
    throw invalidView('each sort must be a plain object');
  }
  assertAllowedKeys(item, ALLOWED_SORT_KEYS, 'sort');
  const propertyId = requireTrimmedIdentifier(item.propertyId, 'sort propertyId');
  const direction: unknown = item.direction;
  if (direction !== 'asc' && direction !== 'desc') {
    throw invalidView('sort direction must be asc or desc');
  }
  return { propertyId, direction };
}

function optionalTrimmedString(value: unknown, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length < 1 || value.length > MAX_OPTION_LENGTH) {
    throw invalidView(`${label} must be a string with trimmed length 1 to 200 characters`);
  }
  return value.trim();
}

/**
 * Purely validates and normalizes an unknown view configuration (no database access).
 * `propertyId` is stored trimmed and its trimmed length must be 1..200 (surrounding whitespace
 * does not count toward 200). `groupBy`/`search` are stored trimmed with `trim().length >= 1`
 * and raw `length <= 200` per AC. `filters`/`sorts` default to `[]`. `is_empty`/`is_not_empty` omit `value`
 * in output; other operators require `'value' in item` with a finite number, boolean, string
 * (`length <= 2000`), or `within` `[min, max]` finite pair (`min <= max`, cloned); `null` only
 * for `eq`/`neq`. Optional keys are omitted when `undefined`. Every violation throws
 * `NotNoteError('invalid_view_config', reason)` and input is never mutated.
 */
export function validateViewConfig(input: unknown): ValidatedViewConfig {
  if (!isPlainObject(input)) {
    throw invalidView('view config must be a plain object');
  }
  assertAllowedKeys(input, ALLOWED_TOP_LEVEL_KEYS, 'view config');

  const rawFilters: unknown = input.filters;
  if (rawFilters !== undefined && !Array.isArray(rawFilters)) {
    throw invalidView('filters must be an array');
  }
  const filterItems: readonly unknown[] = Array.isArray(rawFilters) ? rawFilters : [];
  if (filterItems.length > MAX_FILTERS) {
    throw invalidView('filters must contain at most 50 items');
  }
  const filters = filterItems.map((item) => validateFilter(item));

  const rawSorts: unknown = input.sorts;
  if (rawSorts !== undefined && !Array.isArray(rawSorts)) {
    throw invalidView('sorts must be an array');
  }
  const sortItems: readonly unknown[] = Array.isArray(rawSorts) ? rawSorts : [];
  if (sortItems.length > MAX_SORTS) {
    throw invalidView('sorts must contain at most 10 items');
  }
  const sorts = sortItems.map((item) => validateSort(item));

  const groupBy = optionalTrimmedString(input.groupBy, 'groupBy');
  const search = optionalTrimmedString(input.search, 'search');

  return {
    filters,
    sorts,
    ...(groupBy === undefined ? {} : { groupBy }),
    ...(search === undefined ? {} : { search }),
  };
}

interface BaseBucket {
  readonly key: string;
  readonly label: string;
  readonly rows: Record<string, unknown>[];
}

interface StringBucket extends BaseBucket {
  readonly kind: 'str';
  readonly sortValue: string;
}

interface NumberBucket extends BaseBucket {
  readonly kind: 'num';
  readonly sortValue: number;
}

interface BooleanBucket extends BaseBucket {
  readonly kind: 'bool';
  readonly sortValue: boolean;
}

type NamedBucket = StringBucket | NumberBucket | BooleanBucket;
type BucketSeed =
  Omit<StringBucket, 'rows'> | Omit<NumberBucket, 'rows'> | Omit<BooleanBucket, 'rows'>;

function classifyValue(rawValue: unknown): BucketSeed | null {
  if (typeof rawValue === 'string' && rawValue.length > 0) {
    return { kind: 'str', key: `s:${rawValue}`, label: rawValue, sortValue: rawValue };
  }
  if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
    const label = String(rawValue);
    return { kind: 'num', key: `n:${label}`, label, sortValue: rawValue };
  }
  if (typeof rawValue === 'boolean') {
    const label = String(rawValue);
    return { kind: 'bool', key: `b:${label}`, label, sortValue: rawValue };
  }
  return null;
}

function kindRank(kind: NamedBucket['kind']): number {
  switch (kind) {
    case 'str':
      return 0;
    case 'num':
      return 1;
    case 'bool':
      return 2;
  }
}

function compareNamedBuckets(a: NamedBucket, b: NamedBucket): number {
  const rankDiff = kindRank(a.kind) - kindRank(b.kind);
  if (rankDiff !== 0) {
    return rankDiff;
  }
  if (a.kind === 'str' && b.kind === 'str') {
    return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
  }
  if (a.kind === 'num' && b.kind === 'num') {
    return a.sortValue < b.sortValue ? -1 : a.sortValue > b.sortValue ? 1 : 0;
  }
  if (a.kind === 'bool' && b.kind === 'bool') {
    return a.sortValue === b.sortValue ? 0 : a.sortValue ? 1 : -1;
  }
  return 0;
}

/**
 * Groups rows deterministically without mutating input or touching a database.
 * Grouping is active when `groupBy !== null && groupBy !== undefined && groupBy !== ''` (so a
 * whitespace-only `groupBy` like `' '` IS a property key); otherwise all rows form one ungrouped
 * group. Non-empty strings (`v.length > 0`, including `' '`) group by codepoint order, finite
 * numbers numerically, booleans `false` before `true` (kind order: strings, numbers, booleans,
 * no `localeCompare`). Missing keys (`groupBy in row` guard), `undefined`, `null`, `''`, `NaN`,
 * infinities, and arrays/objects merge into `'__ungrouped__'` last, omitted when empty.
 * `key` is `'s:' + v`, `'n:' + String(v)`, `'b:' + String(v)`, or `'__ungrouped__'` (unique across
 * kinds); `label` is `v`, `String(v)`, or `options?.ungroupedLabel ?? 'Ungrouped'`. Internal
 * buckets use a `Map` and every group gets a fresh `rows` array in original row order.
 */
export function groupRowsByProperty(
  rows: readonly Record<string, unknown>[],
  groupBy: string | null | undefined,
  options?: { readonly ungroupedLabel?: string },
): readonly ViewRowGroup[] {
  if (rows.length === 0) {
    return [];
  }

  const groupKey = groupBy === null || groupBy === undefined || groupBy === '' ? null : groupBy;
  const ungroupedLabel = options?.ungroupedLabel ?? 'Ungrouped';
  const buckets = new Map<string, NamedBucket>();
  const ungroupedRows: Record<string, unknown>[] = [];

  for (const row of rows) {
    if (groupKey === null) {
      ungroupedRows.push(row);
      continue;
    }
    const rawValue: unknown = groupKey in row ? row[groupKey] : undefined;
    const seed = classifyValue(rawValue);
    if (seed === null) {
      ungroupedRows.push(row);
      continue;
    }
    let bucket: NamedBucket | undefined = buckets.get(seed.key);
    if (!bucket) {
      bucket = { ...seed, rows: [] };
      buckets.set(seed.key, bucket);
    }
    bucket.rows.push(row);
  }

  const groups: ViewRowGroup[] = Array.from(buckets.values())
    .sort(compareNamedBuckets)
    .map((bucket) => ({
      key: bucket.key,
      label: bucket.label,
      rows: bucket.rows.slice(),
    }));
  if (ungroupedRows.length > 0) {
    groups.push({
      key: UNGROUPED_KEY,
      label: ungroupedLabel,
      rows: ungroupedRows.slice(),
    });
  }
  return groups;
}
