import { NotNoteError } from '@notnote/shared';
import type { PropertyId } from '@notnote/shared';

export const PROPERTY_TYPES = [
  'title',
  'text',
  'number',
  'select',
  'multi_select',
  'status',
  'date',
  'checkbox',
  'url',
  'email',
  'phone',
  'people',
  'files',
  'relation',
  'rollup',
  'formula',
  'created_time',
  'created_by',
  'last_edited_time',
  'last_edited_by',
  'unique_id',
] as const;

export type PropertyType = (typeof PROPERTY_TYPES)[number];

/** Types that the initial release renders and stores natively. */
export const SUPPORTED_PROPERTY_TYPES: ReadonlySet<PropertyType> = new Set(PROPERTY_TYPES);

/** Types that are computed from other data and cannot be written directly. */
export const COMPUTED_PROPERTY_TYPES: ReadonlySet<PropertyType> = new Set([
  'rollup',
  'formula',
  'created_time',
  'created_by',
  'last_edited_time',
  'last_edited_by',
  'unique_id',
]);

export const FILTER_OPERATORS = [
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
  'is_empty',
  'is_not_empty',
  'before',
  'after',
  'within',
] as const;

export type FilterOperator = (typeof FILTER_OPERATORS)[number];

export interface ViewFilter {
  readonly propertyId: PropertyId;
  readonly operator: FilterOperator;
  readonly value?: unknown;
}

export interface ViewSort {
  readonly propertyId: PropertyId;
  readonly direction: 'asc' | 'desc';
}

export interface ViewConfig {
  readonly filters: readonly ViewFilter[];
  readonly sorts: readonly ViewSort[];
  readonly groupBy?: PropertyId;
  readonly search?: string;
}

export interface CompiledQuery {
  readonly sql: string;
  readonly parameters: readonly unknown[];
}

export function isComputed(type: PropertyType): boolean {
  return COMPUTED_PROPERTY_TYPES.has(type);
}

export function isSupported(type: PropertyType): boolean {
  return SUPPORTED_PROPERTY_TYPES.has(type);
}

const VALID_FILTER_OPERATORS: ReadonlySet<string> = new Set(FILTER_OPERATORS);

function invalidView(reason: string): NotNoteError {
  return new NotNoteError('invalid_view_config', reason);
}

/** Allocates a fragment-local positional placeholder `$N` and appends its value to `params`. */
function bind(params: unknown[], value: unknown): string {
  params.push(value);
  return `$${params.length}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFilterOperator(value: unknown): value is FilterOperator {
  return typeof value === 'string' && VALID_FILTER_OPERATORS.has(value);
}

/** Validates a property/group identifier and returns the original untrimmed string. */
function requireIdentifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length < 1 || value.length > 200) {
    throw invalidView(`${label} must be a string with trimmed length 1 to 200 characters`);
  }
  return value;
}

function optionalGroupBy(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return requireIdentifier(value, 'groupBy');
}

function optionalSearch(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length > 500) {
    throw invalidView('search must be a string of at most 500 characters');
  }
  return value;
}

function numericComparisonOperator(operator: FilterOperator): string {
  switch (operator) {
    case 'gt':
      return '>';
    case 'gte':
      return '>=';
    case 'lt':
      return '<';
    case 'lte':
      return '<=';
    default:
      throw invalidView('operator is not a numeric comparison');
  }
}

function compileEquality(
  params: unknown[],
  propertyId: string,
  operator: 'eq' | 'neq',
  value: unknown,
): string {
  if (typeof value === 'string') {
    if (value.length > 2000) {
      throw invalidView('string filter value must be at most 2000 characters');
    }
    const k = bind(params, propertyId);
    const v = bind(params, value);
    return operator === 'eq'
      ? `((values ->> ${k}) = ${v})`
      : `((values ->> ${k}) IS DISTINCT FROM ${v})`;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const k = bind(params, propertyId);
    const v = bind(params, value);
    return operator === 'eq'
      ? `(jsonb_typeof(values -> ${k}) = 'number' AND (values ->> ${k})::numeric = ${v})`
      : `(jsonb_typeof(values -> ${k}) = 'number' AND (values ->> ${k})::numeric <> ${v})`;
  }
  if (typeof value === 'boolean') {
    const k = bind(params, propertyId);
    const v = bind(params, String(value));
    return operator === 'eq'
      ? `(jsonb_typeof(values -> ${k}) = 'boolean' AND (values ->> ${k}) = ${v})`
      : `(jsonb_typeof(values -> ${k}) = 'boolean' AND (values ->> ${k}) <> ${v})`;
  }
  throw invalidView('eq and neq require a string, finite number, or boolean value');
}

function compileTextMatch(
  params: unknown[],
  propertyId: string,
  operator: 'contains' | 'not_contains' | 'starts_with' | 'ends_with',
  value: unknown,
): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 2000) {
    throw invalidView('text match value must be a string of 1 to 2000 characters');
  }
  const k = bind(params, propertyId);
  const v = bind(params, value);
  switch (operator) {
    case 'contains':
      return `(position(lower(${v}) in lower(coalesce(values ->> ${k}, ''))) > 0)`;
    case 'not_contains':
      return `(position(lower(${v}) in lower(coalesce(values ->> ${k}, ''))) = 0)`;
    case 'starts_with':
      return `(left(lower(coalesce(values ->> ${k}, '')), char_length(${v})) = lower(${v}))`;
    case 'ends_with':
      return `(right(lower(coalesce(values ->> ${k}, '')), char_length(${v})) = lower(${v}))`;
  }
}

function compileWithin(params: unknown[], propertyId: string, value: unknown): string {
  if (!Array.isArray(value)) {
    throw invalidView('within value must be an array of two finite numbers');
  }
  const bounds: readonly unknown[] = value;
  if (bounds.length !== 2) {
    throw invalidView('within value must contain exactly two bounds');
  }
  const min = bounds[0];
  const max = bounds[1];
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
  const k = bind(params, propertyId);
  const minParam = bind(params, min);
  const maxParam = bind(params, max);
  return `(jsonb_typeof(values -> ${k}) = 'number' AND (values ->> ${k})::numeric >= ${minParam} AND (values ->> ${k})::numeric <= ${maxParam})`;
}

function compileFilter(
  params: unknown[],
  propertyIdInput: unknown,
  operatorInput: unknown,
  value: unknown,
): string {
  const propertyId = requireIdentifier(propertyIdInput, 'propertyId');
  if (!isFilterOperator(operatorInput)) {
    throw invalidView('operator must be one of FILTER_OPERATORS');
  }
  const operator = operatorInput;
  if (operator === 'is_empty' || operator === 'is_not_empty') {
    const k = bind(params, propertyId);
    return operator === 'is_empty'
      ? `((values ->> ${k}) IS NULL OR (values ->> ${k}) = '')`
      : `((values ->> ${k}) IS NOT NULL AND (values ->> ${k}) <> '')`;
  }
  if (value === undefined) {
    throw invalidView('value is required for this filter operator');
  }

  switch (operator) {
    case 'eq':
    case 'neq':
      return compileEquality(params, propertyId, operator, value);
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw invalidView('comparison filter value must be a finite number');
      }
      const sqlOp = numericComparisonOperator(operator);
      const k = bind(params, propertyId);
      const v = bind(params, value);
      return `(jsonb_typeof(values -> ${k}) = 'number' AND (values ->> ${k})::numeric ${sqlOp} ${v})`;
    }
    case 'before':
    case 'after': {
      if (typeof value !== 'string' || value.length < 1 || value.length > 64) {
        throw invalidView('before and after values must be strings of 1 to 64 characters');
      }
      const k = bind(params, propertyId);
      const v = bind(params, value);
      return operator === 'before' ? `((values ->> ${k}) < ${v})` : `((values ->> ${k}) > ${v})`;
    }
    case 'contains':
    case 'not_contains':
    case 'starts_with':
    case 'ends_with':
      return compileTextMatch(params, propertyId, operator, value);
    case 'within':
      return compileWithin(params, propertyId, value);
    default:
      throw invalidView('operator is not supported');
  }
}

function compileSort(params: unknown[], propertyIdInput: unknown, directionInput: unknown): string {
  const propertyId = requireIdentifier(propertyIdInput, 'propertyId');
  if (directionInput !== 'asc' && directionInput !== 'desc') {
    throw invalidView('sort direction must be asc or desc');
  }
  const direction = directionInput === 'asc' ? ' ASC' : ' DESC';
  const k = bind(params, propertyId);
  return `(values ->> ${k})${direction}`;
}

/**
 * Purely compiles a `ViewConfig` into a parameterized SQL clause fragment (`CompiledQuery`).
 *
 * Parameter contract:
 * - `parameters` belongs to this fragment and corresponds 1-to-1 with `$1` through
 *   `$parameters.length` (`$1` is `parameters[0]`, etc.). `sql` uses only `values` (the row
 *   `jsonb` column); callers combine it with tenant scoping (`workspace_id` / RLS).
 * - Every placeholder is allocated solely by `bind(params, value)`, which pushes onto a fresh
 *   local `params` array per call. Where an expression repeats a parameter (`is_empty`,
 *   `is_not_empty`, `starts_with`, `ends_with`), `bind` is called once and its `$N` string is
 *   reused, so the maximum placeholder number always equals `parameters.length` and every
 *   integer `1..parameters.length` appears in `sql`.
 * - Values never appear literally in `sql`: property IDs, group/sort keys, and search/filter
 *   values are all bound parameters. `sort.direction` and comparison operators are emitted
 *   only as fixed internal literals selected after validation.
 *
 * Fragment shape:
 * - Filter predicates (in `filters` order) followed by the `search` predicate (when non-blank)
 *   are joined by `' AND '` after `'WHERE '`. Each predicate is wrapped in one outer `(...)`
 *   pair with balanced inner parentheses and safe precedence. When no predicates are produced,
 *   `sql` starts with `'WHERE TRUE'`.
 * - Sort expressions are `(values ->> $k) ASC|DESC`. `groupBy` (when defined) is validated and
 *   emitted first as ascending, followed by `sorts` entries in order. When sort expressions
 *   exist, `' ORDER BY '` plus `', '`-joined expressions is appended.
 *
 * Validation (`NotNoteError` with code `'invalid_view_config'`, static non-leaking message):
 * - `config` must be a non-null non-array object with array `filters` and `sorts`; every filter
 *   and sort entry must be a non-null non-array object.
 * - Filter/sort `propertyId` (and optional `groupBy` when `!== undefined`) must be a string with
 *   `trim().length >= 1` and `length <= 200`. The ORIGINAL untrimmed string is bound.
 * - `operator` must be in `FILTER_OPERATORS`. `sort.direction` must be `'asc'` or `'desc'`.
 * - Optional `search` (when `!== undefined`) must be a string with `length <= 500`. If
 *   `search.trim() === ''` it produces no predicate; otherwise the original string is bound.
 * - `is_empty` / `is_not_empty` never bind `value` (`value` is ignored even when provided).
 *   Every other operator rejects `value === undefined` with `'invalid_view_config'`.
 *
 * Operator semantics:
 * - `eq` / `neq`: string (`length <= 2000`, empty string allowed) uses `(values ->> $k) = $v` or
 *   `IS DISTINCT FROM $v`; finite number uses `jsonb_typeof(values -> $k) = 'number'` guard and
 *   `(values ->> $k)::numeric = $v` or `<> $v`; boolean uses `jsonb_typeof(values -> $k) =
 *   'boolean'` guard and `(values ->> $k) = $v` or `<> $v` with `String(value)` (`'true'` /
 *   `'false'`). Typed `neq` (numeric and boolean) intentionally matches cells of that jsonb
 *   type only — type-consistent filter semantics. Other types (`null`, objects, `NaN`, etc.)
 *   are rejected.
 * - `gt`, `gte`, `lt`, `lte`: finite number only; numeric comparison with fixed `>`, `>=`, `<`,
 *   `<=` mapping under `jsonb_typeof = 'number'` guard.
 * - `before`, `after`: string of length 1..64 compared as text `(values ->> $k) < $v` / `> $v`.
 * - `contains`, `not_contains`, `starts_with`, `ends_with`: string of length 1..2000 compared
 *   case-insensitively via `position`, `left`/`right` with `char_length`, and `lower` over
 *   `coalesce(values ->> $k, '')` — never `LIKE`/`ILIKE`, so `%` and `_` stay literal.
 * - `is_empty` / `is_not_empty`: `values ->> $k` null/empty-string checks (`IS [NOT] NULL`,
 *   `= ''` / `<> ''`).
 * - `within`: `[min, max]` array of two finite numbers with `min <= max`, numeric range
 *   `>= $min AND <= $max` under `jsonb_typeof = 'number'` guard.
 *
 * The function is pure: it never mutates `config` or nested arrays/objects and returns fresh
 * result objects and `parameters` arrays on every call. No database access is performed.
 */
export function compileView(config: ViewConfig): CompiledQuery {
  const raw: unknown = config;
  if (!isRecord(raw)) {
    throw invalidView('view config must be a non-null object');
  }
  if (!Array.isArray(raw.filters)) {
    throw invalidView('filters must be an array');
  }
  if (!Array.isArray(raw.sorts)) {
    throw invalidView('sorts must be an array');
  }
  const rawFilters: readonly unknown[] = raw.filters;
  const rawSorts: readonly unknown[] = raw.sorts;
  const groupBy = optionalGroupBy(raw.groupBy);
  const search = optionalSearch(raw.search);

  const params: unknown[] = [];
  const predicates: string[] = [];
  for (const item of rawFilters) {
    if (!isRecord(item)) {
      throw invalidView('each filter must be a non-null object');
    }
    predicates.push(compileFilter(params, item.propertyId, item.operator, item.value));
  }
  if (search !== undefined && search.trim() !== '') {
    const m = bind(params, search);
    predicates.push(`(position(lower(${m}) in lower(values::text)) > 0)`);
  }

  const sortExpressions: string[] = [];
  if (groupBy !== undefined) {
    const k = bind(params, groupBy);
    sortExpressions.push(`(values ->> ${k}) ASC`);
  }
  for (const item of rawSorts) {
    if (!isRecord(item)) {
      throw invalidView('each sort must be a non-null object');
    }
    sortExpressions.push(compileSort(params, item.propertyId, item.direction));
  }

  const whereClause = predicates.length > 0 ? `WHERE ${predicates.join(' AND ')}` : 'WHERE TRUE';
  const orderByClause = sortExpressions.length > 0 ? ` ORDER BY ${sortExpressions.join(', ')}` : '';
  return { sql: `${whereClause}${orderByClause}`, parameters: [...params] };
}

export {
  SCHEMA_MIGRATIONS_TABLE_SQL,
  applyMigrations,
  loadMigrations,
  parseMigrationFileNames,
  rollbackMigrations,
  runMigrations,
} from './migrations.js';
export type {
  MigrationDirection,
  MigrationFilePair,
  MigrationOptions,
  SqlMigration,
} from './migrations.js';
export { withWorkspaceTransaction } from './tenant-transaction.js';
export { groupRowsByProperty, validateViewConfig } from './view-config.js';
export type {
  ValidatedViewConfig,
  ValidatedViewFilter,
  ValidatedViewSort,
  ViewRowGroup,
} from './view-config.js';
export {
  getPageSnapshotPointer,
  normalizeBigintParam,
  readPageUpdatesSince,
  savePageSnapshotPointer,
} from './snapshot-log.js';
export type {
  DocUpdateChunk,
  PageSnapshotPointer,
  PageUpdatesBatch,
  SaveSnapshotPointerInput,
  SaveSnapshotPointerResult,
} from './snapshot-log.js';
export {
  auditWorkspaceClosure,
  computeExpectedClosure,
  diffClosure,
  readClosureDelta,
  summarizeClosureDelta,
} from './closure-audit.js';
export type {
  ClosureConsistencySummary,
  ClosureDelta,
  ClosureEdge,
  ClosurePageNode,
} from './closure-audit.js';
export { compareAndDeletePageSnapshotPointer, listPageSnapshotPointers } from './snapshot-prune.js';
export type { DeleteSnapshotPointerResult, ListedSnapshotPointer } from './snapshot-prune.js';
export { packByteBudget, readPageUpdatesByByteBudget } from './byte-budget-log.js';
export type {
  ByteBudgetBatch,
  ByteBudgetChunk,
  ByteBudgetPackResult,
  SizedUpdate,
} from './byte-budget-log.js';
export { listAncestorIds, traceAncestorIds } from './ancestry.js';
export { FORMULA_FUNCTION_NAMES, checkFormula } from './formula/check.js';
export type { CheckedFormula, FormulaCheck, FormulaColumn, FormulaIssue } from './formula/check.js';
export { evaluateFormula } from './formula/evaluate.js';
export type {
  FormulaContext,
  FormulaError,
  FormulaResult,
  FormulaRow,
} from './formula/evaluate.js';
export { FormulaSyntaxError, parseFormula } from './formula/parse.js';
export type { FormulaAst, FormulaNode } from './formula/parse.js';
export { FORMULA_ERROR_CODES, FORMULA_LIMITS, FORMULA_TYPES } from './formula/values.js';
export type { FormulaErrorCode, FormulaType } from './formula/values.js';
export { livePageSql } from './page-trash.js';
export { databaseGrantLevelSql, pageGrantLevelSql } from './grant-level.js';
