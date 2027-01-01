import { describe, expect, it } from 'vitest';
import {
  ROLLUP_FUNCTIONS,
  formatComputedValue,
  formatFormulaValue,
  formatRelationText,
  formatRollupValue,
  formatTimeCell,
  formatTimestamp,
  rollupConfigOf,
  rollupFunctionLabel,
  rollupFunctionsFor,
} from '../src/computed-values.js';

describe('rollupFunctionsFor', () => {
  it('offers every function that fits a number', () => {
    expect(rollupFunctionsFor('number')).toEqual([
      'count',
      'count_values',
      'count_unique',
      'sum',
      'average',
      'min',
      'max',
      'show_values',
    ]);
  });

  it('offers count, unique and show for text and option columns', () => {
    for (const type of [
      'title',
      'text',
      'select',
      'status',
      'multi_select',
      'url',
      'email',
      'phone',
    ]) {
      expect(rollupFunctionsFor(type)).toEqual([
        'count',
        'count_values',
        'count_unique',
        'show_values',
      ]);
    }
  });

  it('offers min and max for dates and times, and percent_checked for checkboxes', () => {
    for (const type of ['date', 'created_time', 'last_edited_time']) {
      expect(rollupFunctionsFor(type)).toEqual([
        'count',
        'count_values',
        'count_unique',
        'min',
        'max',
        'show_values',
      ]);
    }
    expect(rollupFunctionsFor('checkbox')).toEqual([
      'count',
      'count_values',
      'count_unique',
      'percent_checked',
      'show_values',
    ]);
  });

  it('offers nothing for computed or unknown column types', () => {
    for (const type of ['relation', 'rollup', 'formula', 'mystery', '']) {
      expect(rollupFunctionsFor(type)).toEqual([]);
    }
  });

  it('labels every function', () => {
    for (const name of ROLLUP_FUNCTIONS) {
      expect(rollupFunctionLabel(name).length).toBeGreaterThan(0);
    }
    expect(rollupFunctionLabel('sum')).toBe('Sum');
  });
});

describe('formatRollupValue', () => {
  it('shows a computed zero as 0 and numbers without grouping', () => {
    expect(formatRollupValue({ type: 'number', value: 0 })).toEqual({ text: '0', reason: null });
    expect(formatRollupValue({ type: 'number', value: 1234.5 }, 'en-US')).toEqual({
      text: '1234.5',
      reason: null,
    });
  });

  it('shows a missing value as a dash with a reason, never as 0', () => {
    const missing = formatRollupValue(null);
    expect(missing.text).toBe('-');
    expect(missing.reason).not.toBeNull();
    expect(missing.reason).not.toBe('');
  });

  it('formats dates, times and lists readably', () => {
    expect(formatRollupValue({ type: 'date', value: '2026-03-01' }, 'en-US')).toEqual({
      text: 'Mar 1, 2026',
      reason: null,
    });
    expect(
      formatRollupValue({ type: 'date', value: '2026-03-01T23:59:59.999Z' }, 'en-US').text,
    ).toBe('Mar 1, 2026, 11:59:59 PM UTC');
    expect(formatRollupValue({ type: 'list', value: ['a', 2, true] }, 'en-US')).toEqual({
      text: 'a, 2, true',
      reason: null,
    });
    expect(formatRollupValue({ type: 'list', value: [] })).toEqual({ text: '', reason: null });
  });

  it('marks malformed rollup values with a reason', () => {
    for (const bad of [
      { type: 'number', value: 'x' },
      { type: 'date', value: '' },
      { type: 'date', value: 'bad' },
      { type: 'date', value: '2026-13-01' },
      { type: 'list', value: 'x' },
      { type: 'other', value: 1 },
      'nope',
    ]) {
      const formatted = formatRollupValue(bad);
      expect(formatted.text).toBe('-');
      expect(formatted.reason).not.toBeNull();
    }
  });
});

describe('formatFormulaValue and times', () => {
  it('formats formula values and errors', () => {
    expect(formatFormulaValue({ type: 'number', value: 0 })).toEqual({ text: '0', reason: null });
    expect(formatFormulaValue({ type: 'text', value: 'hello' })).toEqual({
      text: 'hello',
      reason: null,
    });
    expect(formatFormulaValue({ type: 'checkbox', value: true }).text).toBe('true');
    expect(formatFormulaValue({ type: 'list', value: ['a', 'b'] }).text).toBe('a, b');
    expect(
      formatFormulaValue({ type: 'date', value: '2026-03-01T00:00:00.000Z' }, 'en-US').text,
    ).toBe('Mar 1, 2026, 12:00:00 AM UTC');
    const failed = formatFormulaValue({ type: 'error', code: 'division_by_zero' });
    expect(failed.text).toBe('Error: The formula divided by zero');
    expect(failed.reason).toContain('divided by zero');
    expect(formatFormulaValue({ type: 'error', code: 'invalid_formula' })).toEqual({
      text: 'Error: The formula is not valid',
      reason: 'The formula is not valid',
    });
    expect(formatFormulaValue({ type: 'error', code: 'mystery' }).text).toBe(
      'Error: The formula could not be computed (mystery)',
    );
    expect(formatFormulaValue({ type: 'error', code: 'division_by_zero' }).text).not.toBe('0');
    expect(formatFormulaValue({ type: 'error', code: 'division_by_zero' }).text).not.toBe('');
  });

  it('shows null formula values as a dash with a reason', () => {
    expect(formatFormulaValue({ type: 'number', value: null })).toMatchObject({ text: '-' });
    expect(formatFormulaValue(null).reason).not.toBeNull();
  });

  it('formats timestamps in UTC and shows invalid text as a dash with a reason', () => {
    expect(formatTimestamp('2026-03-01T23:59:59.999Z', 'en-US')).toBe(
      'Mar 1, 2026, 11:59:59 PM UTC',
    );
    expect(formatTimestamp('not a time')).toBeNull();
    expect(formatTimeCell('2026-03-01T23:59:59.999Z', 'en-US')).toEqual({
      text: 'Mar 1, 2026, 11:59:59 PM UTC',
      reason: null,
    });
    for (const bad of ['bad', '2026-03-01', '2026-03-01T25:00:00Z']) {
      expect(formatTimeCell(bad)).toEqual({
        text: '-',
        reason: 'The time is not a valid timestamp',
      });
    }
    expect(formatTimeCell('').text).toBe('-');
  });

  it('shows invalid formula dates as a dash with a reason', () => {
    for (const bad of ['bad', '2026-13-01']) {
      const formatted = formatFormulaValue({ type: 'date', value: bad });
      expect(formatted.text).toBe('-');
      expect(formatted.reason).not.toBeNull();
    }
  });

  it('dispatches computed cells by type', () => {
    expect(formatComputedValue('rollup', { type: 'number', value: 2 }).text).toBe('2');
    expect(formatComputedValue('formula', { type: 'text', value: 'x' }).text).toBe('x');
    expect(formatComputedValue('created_time', '2026-03-01T00:00:00.000Z', 'en-US').text).toBe(
      'Mar 1, 2026, 12:00:00 AM UTC',
    );
  });
});

describe('relation formatting and config', () => {
  it('joins titles and only mentions hidden links when the API reports them', () => {
    expect(
      formatRelationText({
        items: [
          { rowId: 'r1', title: 'One' },
          { rowId: 'r2', title: 'Two' },
        ],
        hiddenCount: 0,
      }),
    ).toBe('One, Two');
    expect(
      formatRelationText({
        items: [{ rowId: 'r1', title: 'One' }],
        hiddenCount: 2,
      }),
    ).toBe('One +2 hidden');
    expect(formatRelationText({ items: [], hiddenCount: 3 })).toBe('+3 hidden');
    expect(
      formatRelationText({ items: [{ rowId: 'r1', title: 'One' }], hiddenCount: 2 }, false),
    ).toBe('One');
  });

  it('reads rollup configs with all three keys', () => {
    expect(rollupConfigOf({ relation: 'Links', property: 'Amount', function: 'sum' })).toEqual({
      relation: 'Links',
      property: 'Amount',
      function: 'sum',
    });
    expect(rollupConfigOf({ relation: 'Links', property: 'Amount', function: 'nope' })).toBeNull();
    expect(rollupConfigOf({ relation: 'Links', property: 'Amount' })).toBeNull();
  });
});
