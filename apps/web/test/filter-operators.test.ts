import { describe, expect, it } from 'vitest';
import { ADD_COLUMN_TYPES } from '../src/add-column-model.js';
import type { AddColumnType } from '../src/add-column-model.js';
import {
  FILTER_OPERATOR_LABELS,
  filterControlValue,
  filterOperatorLabel,
  filterOperatorsFor,
  filterValueControl,
  keepOrFirstOperator,
  operatorNeedsValue,
  resolveFilterValue,
} from '../src/filter-operators.js';
import { controlsToViewConfig, viewConfigToControls } from '../src/saved-view-model.js';

const text = [
  'eq',
  'neq',
  'contains',
  'not_contains',
  'starts_with',
  'is_empty',
  'is_not_empty',
] as const;
const equal = ['eq', 'neq', 'is_empty', 'is_not_empty'] as const;
const ordered = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty'] as const;

const expected: ReadonlyArray<[AddColumnType, readonly string[]]> = [
  ['title', text],
  ['text', text],
  ['number', ordered],
  ['checkbox', equal],
  ['select', equal],
  ['multi_select', ['is_empty', 'is_not_empty']],
  ['status', equal],
  ['date', ordered],
  ['url', text],
  ['email', text],
  ['phone', text],
];

describe('filterOperatorsFor', () => {
  it('is checked for every property type', () => {
    expect(expected.map(([type]) => type)).toEqual([...ADD_COLUMN_TYPES]);
    expect(expected).toHaveLength(11);
  });

  it.each(expected)('offers the operators of the API for %s', (type, ops) => {
    expect(filterOperatorsFor(type)).toEqual(ops);
  });
});

describe('labels', () => {
  it('has one readable label for each operator', () => {
    expect(FILTER_OPERATOR_LABELS).toEqual({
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
    });
    expect(filterOperatorLabel('gte')).toBe('greater than or equal to');
  });
});

describe('keepOrFirstOperator', () => {
  it.each<[AddColumnType, string, string]>([
    ['date', 'gte', 'gte'],
    ['multi_select', 'is_not_empty', 'is_not_empty'],
    ['text', 'gt', 'eq'],
    ['number', 'contains', 'eq'],
    ['multi_select', 'eq', 'is_empty'],
    ['text', 'unknown', 'eq'],
  ])('for %s turns %s into %s', (type, op, result) => {
    expect(keepOrFirstOperator(type, op)).toBe(result);
  });
});

describe('value rules', () => {
  it('only the empty checks need no value', () => {
    const withoutValue = Object.keys(FILTER_OPERATOR_LABELS).filter(
      (op) => !operatorNeedsValue(op),
    );
    expect(withoutValue).toEqual(['is_empty', 'is_not_empty']);
  });

  it('picks the value control from the type', () => {
    expect(ADD_COLUMN_TYPES.map((type) => [type, filterValueControl(type)])).toEqual([
      ['title', 'text'],
      ['text', 'text'],
      ['number', 'number'],
      ['checkbox', 'boolean'],
      ['select', 'text'],
      ['multi_select', 'text'],
      ['status', 'text'],
      ['date', 'date'],
      ['url', 'text'],
      ['email', 'text'],
      ['phone', 'text'],
    ]);
  });

  it.each<[AddColumnType, string, string]>([
    ['text', ' any text ', ' any text '],
    ['number', '-1.5e3', '-1.5e3'],
    ['number', '.5', '.5'],
    ['number', '+5', '5'],
    ['number', '5.', '5'],
    ['number', 'abc', ''],
    ['number', '  ', ''],
    ['number', '1e999', ''],
    ['date', '2026-02-28', '2026-02-28'],
    ['date', '2026-02-30', ''],
    ['date', '2026-2-3', ''],
    ['date', '2026-13-01', ''],
    ['checkbox', 'true', 'true'],
    ['checkbox', 'false', 'false'],
    ['checkbox', 'yes', ''],
  ])('for %s shows %j as %j', (type, raw, shown) => {
    expect(filterControlValue(type, raw)).toBe(shown);
  });

  it.each(expected)('sends an empty value for the empty checks on %s', (type) => {
    for (const op of ['is_empty', 'is_not_empty']) {
      expect(resolveFilterValue('P', type, op, 'typed before')).toEqual({ ok: true, value: '' });
    }
  });

  it.each(expected)('refuses an empty value on %s only where it must', (type) => {
    const strict = ['number', 'date', 'checkbox'].includes(type);
    for (const op of filterOperatorsFor(type).filter(operatorNeedsValue)) {
      const result = resolveFilterValue('P', type, op, '');
      if (strict || op === 'starts_with') {
        const message = `The filter "P ${filterOperatorLabel(op)}" needs a value`;
        expect(result).toEqual({ ok: false, message });
      } else {
        expect(result).toEqual({ ok: true, value: '' });
      }
    }
  });

  it('refuses a value that the control of the type cannot show', () => {
    expect(resolveFilterValue('P', 'number', 'eq', 'abc').ok).toBe(false);
    expect(resolveFilterValue('P', 'date', 'gte', 'soon').ok).toBe(false);
    expect(resolveFilterValue('P', 'checkbox', 'neq', '1').ok).toBe(false);
  });

  it('refuses an operator that the type does not support', () => {
    expect(resolveFilterValue('Tags', 'multi_select', 'eq', 'a')).toEqual({
      ok: false,
      message: 'The property "Tags" has no filter operator "eq"',
    });
  });
});

describe('saved views', () => {
  const options = {
    filterOps: new Map(ADD_COLUMN_TYPES.map((type) => [type, filterOperatorsFor(type)] as const)),
    sortProps: [],
  };

  it.each(expected)('applies every operator of a %s filter', (type, ops) => {
    for (const op of ops) {
      const controls = {
        filterProp: type,
        op,
        value: operatorNeedsValue(op) ? 'v' : '',
        sortProp: '',
        order: 'asc',
      } as const;
      const config = controlsToViewConfig(controls);
      expect(Object.hasOwn(config.filters[0] ?? {}, 'value')).toBe(operatorNeedsValue(op));
      expect(viewConfigToControls(config, options)).toEqual({ ok: true, controls });
    }
  });
});
