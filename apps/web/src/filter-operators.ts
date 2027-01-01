import type { AddColumnType } from './add-column-model.js';

export const FILTER_OPERATOR_LABELS = {
  eq: 'equals',
  neq: 'does not equal',
  contains: 'contains',
  not_contains: 'does not contain',
  starts_with: 'starts with',
  gt: 'greater than',
  gte: 'greater than or equal to',
  lt: 'less than',
  lte: 'less than or equal to',
  is_empty: 'is empty',
  is_not_empty: 'is not empty',
  within: 'within',
} as const;

export const RELATIVE_DATE_VALUES = [
  'today',
  'yesterday',
  'tomorrow',
  'this_week',
  'last_week',
  'next_week',
  'this_month',
  'last_month',
  'next_month',
  'this_year',
  'past_7_days',
  'next_7_days',
  'past_30_days',
  'next_30_days',
] as const;
export const RELATIVE_DAY_VALUES = ['today', 'yesterday', 'tomorrow'] as const;
export type RelativeDateValue = (typeof RELATIVE_DATE_VALUES)[number];

export const RELATIVE_DATE_LABELS: Readonly<Record<RelativeDateValue, string>> = {
  today: 'Today',
  yesterday: 'Yesterday',
  tomorrow: 'Tomorrow',
  this_week: 'This week',
  last_week: 'Last week',
  next_week: 'Next week',
  this_month: 'This month',
  last_month: 'Last month',
  next_month: 'Next month',
  this_year: 'This year',
  past_7_days: 'Past 7 days',
  next_7_days: 'Next 7 days',
  past_30_days: 'Past 30 days',
  next_30_days: 'Next 30 days',
};

export function isRelativeDateValue(value: string): value is RelativeDateValue {
  return RELATIVE_DATE_VALUES.some((known) => known === value);
}

export function isDateFilterType(type: string): boolean {
  return type === 'date' || type === 'created_time' || type === 'last_edited_time';
}

export function relativeDateValuesFor(type: string, op: string): readonly RelativeDateValue[] {
  if (!isDateFilterType(type)) return [];
  if (op === 'within') return RELATIVE_DATE_VALUES;
  if (op === 'eq' || op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
    return RELATIVE_DAY_VALUES;
  }
  return [];
}

export type FilterOperator = keyof typeof FILTER_OPERATOR_LABELS;
export type FilterValueControl = 'text' | 'number' | 'date' | 'boolean';
export type FilterValueResult =
  { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string };

const EMPTY_OPS = ['is_empty', 'is_not_empty'] as const;
const EQUAL_OPS = ['eq', 'neq', ...EMPTY_OPS] as const;
const TEXT_OPS = ['eq', 'neq', 'contains', 'not_contains', 'starts_with', ...EMPTY_OPS] as const;
const ORDERED_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', ...EMPTY_OPS] as const;
const DATE_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'within', ...EMPTY_OPS] as const;
const TIME_OPS = ['eq', 'gt', 'gte', 'lt', 'lte', 'within'] as const;
const RELATION_OPS = ['contains', 'is_empty', 'is_not_empty'] as const;
const NO_OPS: readonly FilterOperator[] = [];

const OPERATORS_BY_TYPE: Readonly<Record<AddColumnType, readonly FilterOperator[]>> = {
  title: TEXT_OPS,
  text: TEXT_OPS,
  url: TEXT_OPS,
  email: TEXT_OPS,
  phone: TEXT_OPS,
  select: EQUAL_OPS,
  status: EQUAL_OPS,
  number: ORDERED_OPS,
  date: DATE_OPS,
  checkbox: EQUAL_OPS,
  multi_select: EMPTY_OPS,
  created_time: TIME_OPS,
  last_edited_time: TIME_OPS,
  relation: RELATION_OPS,
  rollup: NO_OPS,
  formula: NO_OPS,
};

const HTML_NUMBER = /^-?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;
const ISO_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function filterOperatorsFor(type: AddColumnType): readonly FilterOperator[] {
  return OPERATORS_BY_TYPE[type];
}

export function filterOperatorLabel(op: FilterOperator): string {
  return FILTER_OPERATOR_LABELS[op];
}

export function operatorNeedsValue(op: string): boolean {
  return !EMPTY_OPS.some((emptyOp) => emptyOp === op);
}

export function keepOrFirstOperator(type: AddColumnType, op: string): FilterOperator {
  const ops = filterOperatorsFor(type);
  return ops.find((candidate) => candidate === op) ?? ops[0] ?? 'is_empty';
}

export function filterValueControl(type: AddColumnType): FilterValueControl {
  if (type === 'number' || type === 'date') return type;
  if (type === 'created_time' || type === 'last_edited_time') return 'date';
  return type === 'checkbox' ? 'boolean' : 'text';
}

function isCalendarDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

export function filterControlValue(type: AddColumnType, value: string): string {
  const control = filterValueControl(type);
  if (control === 'number') {
    if (value.trim() === '' || !Number.isFinite(Number(value))) return '';
    return HTML_NUMBER.test(value) ? value : String(Number(value));
  }
  if (control === 'date') return isCalendarDate(value) ? value : '';
  if (control === 'boolean') return value === 'true' || value === 'false' ? value : '';
  if (type === 'relation') return UUID_TEXT.test(value) ? value : '';
  return value;
}

export function resolveFilterValue(
  prop: string,
  type: AddColumnType,
  op: string,
  rawValue: string,
): FilterValueResult {
  const known = filterOperatorsFor(type).find((candidate) => candidate === op);
  if (known === undefined) {
    return { ok: false, message: `The property "${prop}" has no filter operator "${op}"` };
  }
  if (!operatorNeedsValue(known)) return { ok: true, value: '' };
  if (known === 'within') {
    const value = rawValue.trim();
    if (!isRelativeDateValue(value)) {
      return {
        ok: false,
        message: `The filter "${prop} ${filterOperatorLabel(known)}" needs a relative date range`,
      };
    }
    return { ok: true, value };
  }
  const relativeChoices = relativeDateValuesFor(type, known);
  if (relativeChoices.length > 0) {
    const relative = rawValue.trim();
    if (relativeChoices.some((choice) => choice === relative)) {
      return { ok: true, value: relative };
    }
  }
  const value = filterControlValue(type, rawValue);
  if (
    value === '' &&
    (known === 'starts_with' || filterValueControl(type) !== 'text' || type === 'relation')
  ) {
    const label = filterOperatorLabel(known);
    return { ok: false, message: `The filter "${prop} ${label}" needs a value` };
  }
  return { ok: true, value };
}
