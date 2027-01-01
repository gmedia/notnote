import { describe, expect, it } from 'vitest';
import { ADD_COLUMN_TYPES } from '../src/add-column-model.js';
import type { AddColumnType } from '../src/add-column-model.js';
import {
  FILTER_OPERATOR_LABELS,
  RELATIVE_DATE_LABELS,
  RELATIVE_DATE_VALUES,
  RELATIVE_DAY_VALUES,
  filterControlValue,
  filterOperatorLabel,
  filterOperatorsFor,
  filterValueControl,
  isDateFilterType,
  isRelativeDateValue,
  keepOrFirstOperator,
  operatorNeedsValue,
  relativeDateValuesFor,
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
const date = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'within', 'is_empty', 'is_not_empty'] as const;
const time = ['eq', 'gt', 'gte', 'lt', 'lte', 'within'] as const;
const relation = ['contains', 'is_empty', 'is_not_empty'] as const;
const none: readonly string[] = [];

const expected: ReadonlyArray<[AddColumnType, readonly string[]]> = [
  ['title', text],
  ['text', text],
  ['number', ordered],
  ['checkbox', equal],
  ['select', equal],
  ['multi_select', ['is_empty', 'is_not_empty']],
  ['status', equal],
  ['date', date],
  ['url', text],
  ['email', text],
  ['phone', text],
  ['created_time', time],
  ['last_edited_time', time],
  ['relation', relation],
  ['rollup', none],
  ['formula', none],
];

const ROW_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('filterOperatorsFor', () => {
  it('is checked for every property type', () => {
    expect(expected.map(([type]) => type)).toEqual([...ADD_COLUMN_TYPES]);
    expect(expected).toHaveLength(16);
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
      within: 'within',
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
    ['created_time', 'within', 'within'],
    ['created_time', 'neq', 'eq'],
    ['relation', 'contains', 'contains'],
    ['relation', 'eq', 'contains'],
    ['rollup', 'contains', 'is_empty'],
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
      ['created_time', 'date'],
      ['last_edited_time', 'date'],
      ['relation', 'text'],
      ['rollup', 'text'],
      ['formula', 'text'],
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
    ['created_time', '2026-02-28', '2026-02-28'],
    ['created_time', 'today', ''],
    ['last_edited_time', '2026-02-30', ''],
    ['relation', ROW_ID, ROW_ID],
    ['relation', 'not-a-row-id', ''],
  ])('for %s shows %j as %j', (type, raw, shown) => {
    expect(filterControlValue(type, raw)).toBe(shown);
  });

  it.each(expected)('sends an empty value for the empty checks on %s', (type, ops) => {
    for (const op of ['is_empty', 'is_not_empty']) {
      if (!ops.includes(op)) continue;
      expect(resolveFilterValue('P', type, op, 'typed before')).toEqual({ ok: true, value: '' });
    }
  });

  it.each(expected)('refuses an empty value on %s only where it must', (type) => {
    const strict = ['number', 'date', 'checkbox', 'created_time', 'last_edited_time', 'relation'];
    for (const op of filterOperatorsFor(type).filter(operatorNeedsValue)) {
      const result = resolveFilterValue('P', type, op, '');
      if (op === 'within') {
        expect(result).toEqual({
          ok: false,
          message: 'The filter "P within" needs a relative date range',
        });
      } else if (strict.includes(type) || op === 'starts_with') {
        const message = `The filter "P ${filterOperatorLabel(op)}" needs a value`;
        expect(result).toEqual({ ok: false, message });
      } else {
        expect(result).toEqual({ ok: true, value: '' });
      }
    }
  });

  it('accepts only relative ranges for within', () => {
    expect(resolveFilterValue('P', 'created_time', 'within', 'this_week')).toEqual({
      ok: true,
      value: 'this_week',
    });
    expect(resolveFilterValue('P', 'date', 'within', 'this_week')).toEqual({
      ok: true,
      value: 'this_week',
    });
    expect(resolveFilterValue('P', 'last_edited_time', 'within', '2026-01-01').ok).toBe(false);
  });

  it('offers relative days for date filters and all ranges for within', () => {
    for (const type of ['date', 'created_time', 'last_edited_time']) {
      expect(isDateFilterType(type)).toBe(true);
      expect(relativeDateValuesFor(type, 'within')).toEqual(RELATIVE_DATE_VALUES);
      for (const op of ['eq', 'gt', 'gte', 'lt', 'lte']) {
        expect(relativeDateValuesFor(type, op)).toEqual(RELATIVE_DAY_VALUES);
        expect(resolveFilterValue('P', type, op, ' today ')).toEqual({ ok: true, value: 'today' });
        expect(resolveFilterValue('P', type, op, 'yesterday')).toEqual({
          ok: true,
          value: 'yesterday',
        });
        expect(resolveFilterValue('P', type, op, 'tomorrow')).toEqual({
          ok: true,
          value: 'tomorrow',
        });
        expect(resolveFilterValue('P', type, op, 'this_week').ok).toBe(false);
        expect(resolveFilterValue('P', type, op, 'Today').ok).toBe(false);
      }
      expect(relativeDateValuesFor(type, 'neq')).toEqual([]);
    }
    expect(isDateFilterType('text')).toBe(false);
    expect(relativeDateValuesFor('text', 'within')).toEqual([]);
    expect(relativeDateValuesFor('date', 'is_empty')).toEqual([]);
    expect(resolveFilterValue('P', 'date', 'neq', 'today').ok).toBe(false);
    expect(resolveFilterValue('P', 'date', 'eq', '2026-02-28')).toEqual({
      ok: true,
      value: '2026-02-28',
    });
  });

  it('has a readable label for every relative date value', () => {
    for (const value of RELATIVE_DATE_VALUES) {
      expect(isRelativeDateValue(value)).toBe(true);
      expect(RELATIVE_DATE_LABELS[value].length).toBeGreaterThan(0);
    }
    expect(isRelativeDateValue('soon')).toBe(false);
  });

  it('refuses a value that the control of the type cannot show', () => {
    expect(resolveFilterValue('P', 'number', 'eq', 'abc').ok).toBe(false);
    expect(resolveFilterValue('P', 'date', 'gte', 'soon').ok).toBe(false);
    expect(resolveFilterValue('P', 'checkbox', 'neq', '1').ok).toBe(false);
    expect(resolveFilterValue('P', 'relation', 'contains', 'abc').ok).toBe(false);
    expect(resolveFilterValue('P', 'created_time', 'eq', 'soon').ok).toBe(false);
  });

  it('refuses an operator that the type does not support', () => {
    expect(resolveFilterValue('Tags', 'multi_select', 'eq', 'a')).toEqual({
      ok: false,
      message: 'The property "Tags" has no filter operator "eq"',
    });
    expect(resolveFilterValue('Links', 'relation', 'eq', ROW_ID)).toEqual({
      ok: false,
      message: 'The property "Links" has no filter operator "eq"',
    });
    expect(resolveFilterValue('Total', 'rollup', 'contains', 'a').ok).toBe(false);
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
