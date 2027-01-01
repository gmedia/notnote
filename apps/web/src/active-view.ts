import { ApiClientError, formatRequestError } from './api.js';
import type {
  DatabasePropertyDto,
  DatabaseViewConfigDto,
  DatabaseViewDto,
  DatabaseViewFilterDto,
  DatabaseViewSortDto,
} from './database-client.js';
import {
  FILTER_OPERATOR_LABELS,
  RELATIVE_DATE_LABELS,
  isDateFilterType,
  isRelativeDateValue,
  operatorNeedsValue,
  relativeDateValuesFor,
  resolveFilterValue,
} from './filter-operators.js';
import type { RowsSource } from './rows-source.js';
import { viewConfigToControls } from './saved-view-model.js';
import type { ViewControlOptions, ViewControls } from './saved-view-model.js';
import { isViewNotFound } from './saved-view-edit.js';

export type FilterRequest =
  | { readonly ok: true; readonly params: ViewControls }
  | { readonly ok: false; readonly message: string };

/** `controls` are shown in the table, `params` are sent; only the filter value can differ. */
export type ViewPlan =
  | { readonly way: 'controls'; readonly controls: ViewControls; readonly params: ViewControls }
  | { readonly way: 'server' };

export function filterRequestFor(
  props: readonly DatabasePropertyDto[],
  controls: ViewControls,
): FilterRequest {
  const { filterProp, op, value } = controls;
  if (filterProp === '') return { ok: true, params: controls };
  const type = props.find((p) => p.name === filterProp)?.type;
  if (type === undefined)
    return { ok: false, message: `The table has no property "${filterProp}" to filter` };
  const resolved = resolveFilterValue(filterProp, type, op, value);
  return resolved.ok ? { ok: true, params: { ...controls, value: resolved.value } } : resolved;
}

/** A view that the controls cannot show completely is left to the server, never shown in part. */
export function planView(
  config: DatabaseViewConfigDto,
  options: ViewControlOptions,
  props: readonly DatabasePropertyDto[],
): ViewPlan {
  const shown = viewConfigToControls(config, options);
  if (!shown.ok) return { way: 'server' };
  const request = filterRequestFor(props, shown.controls);
  if (!request.ok) return { way: 'server' };
  return { way: 'controls', controls: shown.controls, params: request.params };
}

type DescribeColumn = { readonly name: string; readonly type: string };

function relativeFilterValue(
  filter: DatabaseViewFilterDto,
  columns: readonly DescribeColumn[] | undefined,
): string | null {
  const { op, prop, value } = filter;
  if (value === undefined || !isRelativeDateValue(value)) return null;
  if (op === 'within') return RELATIVE_DATE_LABELS[value];
  const type = columns?.find((column) => column.name === prop)?.type;
  if (type === undefined || !isDateFilterType(type)) return null;
  return relativeDateValuesFor(type, op).some((choice) => choice === value)
    ? RELATIVE_DATE_LABELS[value]
    : null;
}

function describeFilter(
  filter: DatabaseViewFilterDto,
  columns: readonly DescribeColumn[] | undefined,
): string {
  const { prop, op, value = '' } = filter;
  const label = new Map<string, string>(Object.entries(FILTER_OPERATOR_LABELS)).get(op) ?? op;
  if (!operatorNeedsValue(op)) return `${prop} ${label}`;
  const relative = relativeFilterValue(filter, columns);
  if (relative !== null) return `${prop} ${label} ${relative}`;
  return `${prop} ${label} "${value}"`;
}

function describeSort({ prop, order }: DatabaseViewSortDto): string {
  return `${prop} ${order === 'desc' ? 'descending' : 'ascending'}`;
}

export function describeConfig(
  config: DatabaseViewConfigDto,
  columns?: readonly DescribeColumn[],
): string {
  const filters =
    config.filters.map((filter) => describeFilter(filter, columns)).join(' and ') || 'none';
  const sorts = config.sorts.map(describeSort).join(', then ') || 'none';
  return `Filters: ${filters}. Sorts: ${sorts}.`;
}

export function describeView(
  { name, config }: DatabaseViewDto,
  columns?: readonly DescribeColumn[],
): string {
  return `View "${name}" is active. ${describeConfig(config, columns)}`;
}

export function hasRelativeDateFilter(
  config: DatabaseViewConfigDto,
  columns?: readonly DescribeColumn[],
): boolean {
  return config.filters.some((filter) => relativeFilterValue(filter, columns) !== null);
}

/** After such an answer the rows on screen are no longer rows of the view, so they must go. */
export function isViewRefused(source: RowsSource, error: unknown): boolean {
  return (
    source.view !== undefined &&
    error instanceof ApiClientError &&
    (error.status === 400 || error.status === 404)
  );
}

export function rowsErrorMessage(source: RowsSource, error: unknown): string {
  const reason = formatRequestError(error);
  if (source.view === undefined || !isViewRefused(source, error)) return reason;
  const why = isViewNotFound(error) ? 'it was deleted' : `the server refused it: ${reason}`;
  return `The view "${source.view.name}" cannot be shown: ${why}`;
}
