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
} as const;

export type FilterOperator = keyof typeof FILTER_OPERATOR_LABELS;
export type FilterValueControl = 'text' | 'number' | 'date' | 'boolean';
export type FilterValueResult =
  { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string };

const EMPTY_OPS = ['is_empty', 'is_not_empty'] as const;
const EQUAL_OPS = ['eq', 'neq', ...EMPTY_OPS] as const;
const TEXT_OPS = ['eq', 'neq', 'contains', 'not_contains', 'starts_with', ...EMPTY_OPS] as const;
const ORDERED_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', ...EMPTY_OPS] as const;

const OPERATORS_BY_TYPE: Readonly<Record<AddColumnType, readonly FilterOperator[]>> = {
  title: TEXT_OPS,
  text: TEXT_OPS,
  url: TEXT_OPS,
  email: TEXT_OPS,
  phone: TEXT_OPS,
  select: EQUAL_OPS,
  status: EQUAL_OPS,
  number: ORDERED_OPS,
  date: ORDERED_OPS,
  checkbox: EQUAL_OPS,
  multi_select: EMPTY_OPS,
};

const HTML_NUMBER = /^-?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;
const ISO_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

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
  const value = filterControlValue(type, rawValue);
  if (value === '' && (known === 'starts_with' || filterValueControl(type) !== 'text')) {
    const label = filterOperatorLabel(known);
    return { ok: false, message: `The filter "${prop} ${label}" needs a value` };
  }
  return { ok: true, value };
}
