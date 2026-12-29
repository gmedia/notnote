import type { DatabaseViewConfigDto, RowFilterParams } from './database-client.js';
import { operatorNeedsValue } from './filter-operators.js';

export type ViewControls = Required<RowFilterParams>;

export interface ViewControlOptions {
  readonly filterOps: ReadonlyMap<string, readonly string[]>;
  readonly sortProps: readonly string[];
}

export type ViewControlsResult =
  | { readonly ok: true; readonly controls: ViewControls }
  | { readonly ok: false; readonly message: string };

export function controlsToViewConfig(controls: ViewControls): DatabaseViewConfigDto {
  const { filterProp, op, value, sortProp, order } = controls;
  const filter = { prop: filterProp, op, ...(operatorNeedsValue(op) ? { value } : {}) };
  return {
    filters: filterProp === '' ? [] : [filter],
    sorts: sortProp === '' ? [] : [{ prop: sortProp, order }],
  };
}

export function viewConfigToControls(
  config: DatabaseViewConfigDto,
  options: ViewControlOptions,
): ViewControlsResult {
  const reject = (reason: string): ViewControlsResult => ({
    ok: false,
    message: `This view cannot be applied: ${reason}`,
  });
  const { filters, sorts } = config;
  if (filters.length > 1) {
    return reject(`it has ${filters.length} filters, but the table supports only one`);
  }
  if (sorts.length > 1) {
    return reject(`it has ${sorts.length} sorts, but the table supports only one`);
  }
  const filter = filters[0];
  const sort = sorts[0];
  if (filter !== undefined) {
    const ops = options.filterOps.get(filter.prop);
    if (ops === undefined) {
      return reject(`the table has no filter for the property "${filter.prop}"`);
    }
    if (!ops.includes(filter.op)) {
      return reject(`the table has no operator "${filter.op}" for the property "${filter.prop}"`);
    }
    if (filter.value === undefined && operatorNeedsValue(filter.op)) {
      return reject(`its filter on the property "${filter.prop}" has no value`);
    }
  }
  if (sort !== undefined && !options.sortProps.includes(sort.prop)) {
    return reject(`the table has no sort for the property "${sort.prop}"`);
  }
  return {
    ok: true,
    controls: {
      filterProp: filter?.prop ?? '',
      op: filter?.op ?? 'eq',
      value: filter?.value ?? '',
      sortProp: sort?.prop ?? '',
      order: sort?.order ?? 'asc',
    },
  };
}
