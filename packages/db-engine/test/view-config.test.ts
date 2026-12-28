import { describe, expect, it } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import { FILTER_OPERATORS, groupRowsByProperty, validateViewConfig } from '../src/index';
import type {
  ValidatedViewConfig,
  ValidatedViewFilter,
  ValidatedViewSort,
  ViewRowGroup,
} from '../src/index';

const NON_EMPTY_OPERATORS = FILTER_OPERATORS.filter(
  (op) => op !== 'is_empty' && op !== 'is_not_empty',
);

function expectInvalidViewConfig(input: unknown): NotNoteError {
  let thrown: unknown;
  try {
    validateViewConfig(input);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(NotNoteError);
  if (!(thrown instanceof NotNoteError)) {
    throw new Error('expected validateViewConfig to throw NotNoteError');
  }
  expect(thrown).not.toBeInstanceOf(TypeError);
  expect(thrown.code).toBe('invalid_view_config');
  expect(typeof thrown.message).toBe('string');
  expect(thrown.message.length).toBeGreaterThan(0);
  return thrown;
}

function validFilterItem(index: number): Record<string, unknown> {
  return { propertyId: `p${index}`, operator: 'eq', value: index };
}

function validSortItem(index: number): Record<string, unknown> {
  return { propertyId: `p${index}`, direction: 'asc' };
}

describe('validateViewConfig valid normalization', () => {
  it('exports the documented config types and defaults filters/sorts to [] with omitted keys absent', () => {
    const result: ValidatedViewConfig = validateViewConfig({});
    expect(result).toEqual({ filters: [], sorts: [] });
    expect(Array.isArray(result.filters)).toBe(true);
    expect(Array.isArray(result.sorts)).toBe(true);
    expect('groupBy' in result).toBe(false);
    expect('search' in result).toBe(false);

    const explicitUndefined = validateViewConfig({
      filters: undefined,
      sorts: undefined,
      groupBy: undefined,
      search: undefined,
    });
    expect(explicitUndefined).toEqual({ filters: [], sorts: [] });
    expect('groupBy' in explicitUndefined).toBe(false);
    expect('search' in explicitUndefined).toBe(false);
  });

  it('normalizes a full config to fresh canonical arrays and objects with trimmed strings', () => {
    const typedFilter: ValidatedViewFilter = { propertyId: 'status', operator: 'eq', value: 1 };
    const typedSort: ValidatedViewSort = { propertyId: 'created', direction: 'asc' };
    expect(typedFilter.propertyId).toBe('status');
    expect(typedSort.direction).toBe('asc');
    const input = {
      filters: [
        { propertyId: '  title_prop  ', operator: 'contains', value: 'abc' },
        { propertyId: 'range', operator: 'within', value: [1, 9] },
      ],
      sorts: [{ propertyId: '  created  ', direction: 'desc' }],
      groupBy: '  status_prop  ',
      search: '  hello world  ',
    };
    const result = validateViewConfig(input);
    expect(result).toEqual({
      filters: [
        { propertyId: 'title_prop', operator: 'contains', value: 'abc' },
        { propertyId: 'range', operator: 'within', value: [1, 9] },
      ],
      sorts: [{ propertyId: 'created', direction: 'desc' }],
      groupBy: 'status_prop',
      search: 'hello world',
    });
    expect(result).not.toBe(input);
    expect(result.filters).not.toBe(input.filters);
    expect(result.filters[0]).not.toBe(input.filters[0]);
    expect(result.sorts).not.toBe(input.sorts);
    expect(result.filters[1]?.value).not.toBe(input.filters[1]?.value);
  });

  it('omits value on is_empty and is_not_empty even when caller supplies arbitrary value', () => {
    const suppliedValues: unknown[] = [123, null, { nested: true }, 'ignored', undefined];
    for (const operator of ['is_empty', 'is_not_empty'] as const) {
      for (const supplied of suppliedValues) {
        const result = validateViewConfig({
          filters: [{ propertyId: ' p ', operator, value: supplied }],
        });
        expect(result.filters).toHaveLength(1);
        const f = result.filters[0];
        expect(f !== undefined && 'value' in f).toBe(false);
        expect(f).toEqual({ propertyId: 'p', operator });
      }
      const withoutValue = validateViewConfig({ filters: [{ propertyId: 'p', operator }] });
      const f = withoutValue.filters[0];
      expect(f !== undefined && 'value' in f).toBe(false);
    }
  });

  it('deep-clones within bounds and never mutates input arrays or objects', () => {
    const bounds = [2, 10];
    const filterObj: Record<string, unknown> = {
      propertyId: ' n ',
      operator: 'within',
      value: bounds,
    };
    const sortObj: Record<string, unknown> = { propertyId: ' s ', direction: 'asc' };
    const filters: Record<string, unknown>[] = [filterObj];
    const sorts: Record<string, unknown>[] = [sortObj];
    const input = { filters, sorts, groupBy: ' g ', search: ' q ' };

    const result = validateViewConfig(input);
    bounds[0] = 999;
    bounds.push(1234);
    filterObj.propertyId = 'mutated';
    sortObj.propertyId = 'mutated';
    filters.push(validFilterItem(99));
    sorts.length = 0;

    expect(result.filters).toHaveLength(1);
    expect(result.filters[0]).toEqual({ propertyId: 'n', operator: 'within', value: [2, 10] });
    expect(result.filters[0]?.value).not.toBe(bounds);
    expect(result.sorts).toEqual([{ propertyId: 's', direction: 'asc' }]);
    expect(result.groupBy).toBe('g');
    expect(result.search).toBe('q');
  });

  it('accepts every FILTER_OPERATORS operator with its valid value shape', () => {
    for (const operator of FILTER_OPERATORS) {
      const value = operator === 'within' ? [-3, -3] : 'ok';
      const result = validateViewConfig({ filters: [{ propertyId: 'prop', operator, value }] });
      expect(result.filters[0]?.operator).toBe(operator);
    }
  });

  it('accepts boundary scalar values and trims identifiers at exact length 200', () => {
    const longString = 'x'.repeat(2000);
    const id200 = 'a'.repeat(200);
    const paddedId = ` ${'a'.repeat(198)} `;
    const result = validateViewConfig({
      filters: [
        { propertyId: id200, operator: 'eq', value: '' },
        { propertyId: 'p2', operator: 'eq', value: longString },
        { propertyId: 'p3', operator: 'eq', value: -12.5 },
        { propertyId: 'p4', operator: 'eq', value: 0 },
        { propertyId: 'p5', operator: 'eq', value: false },
        { propertyId: 'p6', operator: 'neq', value: true },
        { propertyId: paddedId, operator: 'eq', value: null },
      ],
      groupBy: paddedId,
      search: paddedId,
    });
    expect(result.filters).toHaveLength(7);
    expect(result.filters[6]?.propertyId).toBe('a'.repeat(198));
    expect(result.groupBy).toBe('a'.repeat(198));
    expect(result.search).toBe('a'.repeat(198));
    expect(result.filters[0]?.value).toBe('');
    expect(result.filters[6]?.value).toBeNull();
  });

  it('validates propertyId by trimmed length 1..200 even when padded beyond 200 raw characters', () => {
    const inner200 = 'a'.repeat(200);
    const padded200 = `  ${inner200}\t `;
    expect(padded200.length).toBeGreaterThan(200);
    const result = validateViewConfig({
      filters: [{ propertyId: padded200, operator: 'eq', value: 1 }],
      sorts: [{ propertyId: padded200, direction: 'desc' }],
    });
    expect(result.filters[0]).toEqual({ propertyId: inner200, operator: 'eq', value: 1 });
    expect(result.sorts[0]).toEqual({ propertyId: inner200, direction: 'desc' });

    const singleChar = validateViewConfig({
      filters: [{ propertyId: ' \t x \n ', operator: 'eq', value: true }],
      sorts: [{ propertyId: '  y  ', direction: 'asc' }],
    });
    expect(singleChar.filters[0]?.propertyId).toBe('x');
    expect(singleChar.sorts[0]?.propertyId).toBe('y');
  });

  it('stores groupBy and search trimmed and keeps raw length <= 200 per AC wording', () => {
    const raw200 = ` ${'g'.repeat(198)} `;
    expect(raw200.length).toBe(200);
    const ok = validateViewConfig({ groupBy: raw200, search: raw200 });
    expect(ok.groupBy).toBe('g'.repeat(198));
    expect(ok.search).toBe('g'.repeat(198));
  });

  it('allows value null ONLY for eq and neq (documented canonical rule)', () => {
    for (const operator of ['eq', 'neq'] as const) {
      const result = validateViewConfig({ filters: [{ propertyId: 'p', operator, value: null }] });
      expect(result.filters[0]).toEqual({ propertyId: 'p', operator, value: null });
    }
    for (const operator of NON_EMPTY_OPERATORS) {
      if (operator === 'eq' || operator === 'neq') continue;
      expectInvalidViewConfig({ filters: [{ propertyId: 'p', operator, value: null }] });
    }
    expectInvalidViewConfig({ filters: [{ propertyId: 'p', operator: 'within', value: null }] });
  });

  it('accepts at most 50 filters and at most 10 sorts', () => {
    const ok = validateViewConfig({
      filters: Array.from({ length: 50 }, (_, i) => validFilterItem(i)),
      sorts: Array.from({ length: 10 }, (_, i) => validSortItem(i)),
    });
    expect(ok.filters).toHaveLength(50);
    expect(ok.sorts).toHaveLength(10);
  });

  it('accepts null-prototype plain objects for config, filter, and sort entries', () => {
    const filterItem = Object.create(null) as Record<string, unknown>;
    filterItem.propertyId = '  np_filter ';
    filterItem.operator = 'eq';
    filterItem.value = 'v';
    const sortItem = Object.create(null) as Record<string, unknown>;
    sortItem.propertyId = 'np_sort';
    sortItem.direction = 'desc';
    const input = Object.create(null) as Record<string, unknown>;
    input.filters = [filterItem];
    input.sorts = [sortItem];
    input.groupBy = ' np_group ';

    const result = validateViewConfig(input);
    expect(result).toEqual({
      filters: [{ propertyId: 'np_filter', operator: 'eq', value: 'v' }],
      sorts: [{ propertyId: 'np_sort', direction: 'desc' }],
      groupBy: 'np_group',
    });
  });
});

describe('validateViewConfig invalid input rejection', () => {
  it('rejects null, array, and non-object or non-plain inputs with invalid_view_config', () => {
    const badInputs: unknown[] = [
      null,
      undefined,
      [],
      [{ propertyId: 'p' }],
      'view',
      42,
      true,
      false,
      new Date(),
      new Map(),
    ];
    for (const bad of badInputs) {
      expectInvalidViewConfig(bad);
    }
  });

  it('rejects unknown top-level keys', () => {
    for (const bad of [{ filters: [], sorts: [], unknownKey: 1 }, { filter: [] }, { limit: 10 }]) {
      expectInvalidViewConfig(bad);
    }
  });

  it('rejects non-array filters and >50 filters', () => {
    for (const filters of [null, {}, 'eq', 5, true]) {
      expectInvalidViewConfig({ filters });
    }
    const tooMany = Array.from({ length: 51 }, (_, i) => validFilterItem(i));
    expectInvalidViewConfig({ filters: tooMany });
  });

  it('rejects non-plain filter items and filter items with unknown keys', () => {
    for (const item of [null, [], 'eq', 42, new Date()]) {
      expectInvalidViewConfig({ filters: [item] });
    }
    expectInvalidViewConfig({
      filters: [{ propertyId: 'p', operator: 'eq', value: 1, extra: true }],
    });
  });

  it('rejects missing, empty, whitespace-only, non-string, or >200 length propertyId on filters and sorts', () => {
    const badIds: unknown[] = [
      '',
      '   ',
      '\t\n',
      123,
      null,
      'a'.repeat(201),
      ` ${'a'.repeat(201)} `,
      `${'a'.repeat(201)} `,
    ];
    for (const propertyId of badIds) {
      expectInvalidViewConfig({ filters: [{ propertyId, operator: 'eq', value: 1 }] });
      expectInvalidViewConfig({ sorts: [{ propertyId, direction: 'asc' }] });
    }
    expectInvalidViewConfig({ filters: [{ operator: 'eq', value: 1 }] });
    expectInvalidViewConfig({ sorts: [{ direction: 'asc' }] });
  });

  it('rejects operators outside FILTER_OPERATORS or non-string operators', () => {
    for (const operator of ['in', 'EQ', '', 'like', undefined, null, 1, true]) {
      expectInvalidViewConfig({ filters: [{ propertyId: 'p', operator, value: 'x' }] });
    }
    expectInvalidViewConfig({ filters: [{ propertyId: 'p', value: 'x' }] });
  });

  it('requires value key and rejects undefined value for every operator other than is_empty/is_not_empty', () => {
    for (const operator of NON_EMPTY_OPERATORS) {
      expectInvalidViewConfig({ filters: [{ propertyId: 'p', operator }] });
      expectInvalidViewConfig({ filters: [{ propertyId: 'p', operator, value: undefined }] });
    }
  });

  it('rejects invalid within values: bad length, min>max, non-finite or non-number bounds, non-array', () => {
    const badWithin: unknown[] = [
      [],
      [1],
      [1, 2, 3],
      [5, 1],
      [1.0001, 1],
      [NaN, 2],
      [1, NaN],
      [1, Infinity],
      [-Infinity, 0],
      ['1', 2],
      [1, '2'],
      [null, 2],
      'range',
      5,
      { 0: 1, 1: 2 },
    ];
    for (const value of badWithin) {
      expectInvalidViewConfig({ filters: [{ propertyId: 'p', operator: 'within', value }] });
    }
  });

  it('rejects NaN, Infinity, and -Infinity values on scalar operators', () => {
    for (const operator of NON_EMPTY_OPERATORS) {
      if (operator === 'within') continue;
      for (const value of [NaN, Infinity, -Infinity]) {
        expectInvalidViewConfig({ filters: [{ propertyId: 'p', operator, value }] });
      }
    }
  });

  it('rejects strings longer than 2000 characters', () => {
    for (const operator of ['contains', 'eq']) {
      expectInvalidViewConfig({
        filters: [{ propertyId: 'p', operator, value: 'x'.repeat(2001) }],
      });
    }
  });

  it('rejects non-JSON-safe values: objects, arrays on scalar ops, functions, symbols, bigints', () => {
    const badValues: unknown[] = [
      { a: 1 },
      [1, 2],
      [
        [1, 2],
        [3, 4],
      ],
      () => 1,
      Symbol('value'),
      10n,
    ];
    for (const value of badValues) {
      expectInvalidViewConfig({ filters: [{ propertyId: 'p', operator: 'eq', value }] });
    }
  });

  it('rejects non-array sorts, >10 sorts, non-plain sort items, and extra keys on sorts', () => {
    for (const sorts of [null, {}, 'asc', 1, true]) {
      expectInvalidViewConfig({ sorts });
    }
    const tooMany = Array.from({ length: 11 }, (_, i) => validSortItem(i));
    expectInvalidViewConfig({ sorts: tooMany });
    for (const item of [null, [], 'asc', 9, new Map()]) {
      expectInvalidViewConfig({ sorts: [item] });
    }
    expectInvalidViewConfig({ sorts: [{ propertyId: 'p', direction: 'asc', extra: 'no' }] });
  });

  it('rejects invalid sort directions including missing direction and wrong case', () => {
    for (const direction of ['ASC', 'DESC', 'up', '', undefined, null, 1, true]) {
      expectInvalidViewConfig({ sorts: [{ propertyId: 'p', direction }] });
    }
    expectInvalidViewConfig({ sorts: [{ propertyId: 'p' }] });
  });

  it('rejects empty, whitespace-only, non-string, or >200 raw length groupBy and search', () => {
    const raw201Trimmed199 = ` ${'g'.repeat(199)} `;
    expect(raw201Trimmed199.trim().length).toBe(199);
    const bad: unknown[] = [
      '',
      '   ',
      '\t\n ',
      123,
      null,
      true,
      {},
      'a'.repeat(201),
      raw201Trimmed199,
    ];
    for (const groupBy of bad) {
      expectInvalidViewConfig({ groupBy });
    }
    for (const search of bad) {
      expectInvalidViewConfig({ search });
    }
  });
});

describe('groupRowsByProperty', () => {
  it('returns [] for empty rows regardless of groupBy or options', () => {
    expect(groupRowsByProperty([], 'g')).toEqual([]);
    expect(groupRowsByProperty([], null)).toEqual([]);
    expect(groupRowsByProperty([], undefined)).toEqual([]);
    expect(groupRowsByProperty([], '')).toEqual([]);
    expect(groupRowsByProperty([], 'g', { ungroupedLabel: 'None' })).toEqual([]);
  });

  it('sorts string groups in codepoint order (Z before a, z before non-ASCII é, no localeCompare)', () => {
    const rows = ['b', 'a', 'Z', 'é', 'z', 'aa', 'A'].map((g, i) => ({ id: i, g }));
    const groups: readonly ViewRowGroup[] = groupRowsByProperty(rows, 'g');
    expect(groups.map((g) => g.label)).toEqual(['A', 'Z', 'a', 'aa', 'b', 'z', 'é']);
    expect(groups.map((g) => g.key)).toEqual(['s:A', 's:Z', 's:a', 's:aa', 's:b', 's:z', 's:é']);
    expect(groups.every((g) => g.key !== '__ungrouped__')).toBe(true);
  });

  it('sorts number groups numerically ascending with String(v) labels (2 before 10)', () => {
    const rows = [10, 2, -3, 0, 2.5].map((g, i) => ({ id: i, g }));
    const groups = groupRowsByProperty(rows, 'g');
    expect(groups.map((g) => g.label)).toEqual(['-3', '0', '2', '2.5', '10']);
    expect(groups.map((g) => g.key)).toEqual(['n:-3', 'n:0', 'n:2', 'n:2.5', 'n:10']);
    const twoIndex = groups.findIndex((g) => g.label === '2');
    const tenIndex = groups.findIndex((g) => g.label === '10');
    expect(twoIndex).toBeGreaterThanOrEqual(0);
    expect(twoIndex).toBeLessThan(tenIndex);
  });

  it('sorts boolean groups with false before true', () => {
    const rows = [{ g: true }, { g: false }, { g: true }];
    const groups = groupRowsByProperty(rows, 'g');
    expect(groups.map((g) => g.label)).toEqual(['false', 'true']);
    expect(groups.map((g) => g.key)).toEqual(['b:false', 'b:true']);
    expect(groups.map((g) => g.rows.length)).toEqual([1, 2]);
  });

  it('orders mixed kinds as all strings, then numbers, then booleans, then ungrouped last', () => {
    const specs: [number, unknown][] = [
      [1, true],
      [2, 10],
      [3, 'b'],
      [4, null],
      [5, false],
    ];
    specs.push([6, 2], [7, 'a'], [8, undefined], [9, '10'], [10, 10]);
    const rows = specs.map(([id, g]) => (id === 8 ? { id } : { id, g }));
    const groups = groupRowsByProperty(rows, 'g');
    const keys = ['s:10', 's:a', 's:b', 'n:2', 'n:10', 'b:false', 'b:true', '__ungrouped__'];
    const labels = ['10', 'a', 'b', '2', '10', 'false', 'true', 'Ungrouped'];
    expect(groups.map((g) => g.key)).toEqual(keys);
    expect(groups.map((g) => g.label)).toEqual(labels);
    expect(groups[groups.length - 1]?.rows).toEqual([rows[3], rows[7]]);
  });

  it('merges missing, null, empty-string, undefined, NaN, Infinity, and object/array values into one last ungrouped', () => {
    const rest: unknown[] = [null, '', undefined, NaN, Infinity, -Infinity, ['a'], { nested: 1 }];
    const head: Record<string, unknown>[] = [{ id: 1, g: 'x' }, { id: 2, g: null }, { id: 3 }];
    const rows: Record<string, unknown>[] = [...head, ...rest.map((g, i) => ({ id: i + 4, g }))];
    const groups = groupRowsByProperty(rows, 'g', { ungroupedLabel: 'No group' });
    expect(groups).toHaveLength(2);
    expect(groups[0]).toEqual({ key: 's:x', label: 'x', rows: [rows[0]] });
    const last = groups[1];
    expect(last?.key).toBe('__ungrouped__');
    expect(last?.label).toBe('No group');
    expect(last?.rows).toEqual(rows.slice(1));
  });

  it('uses default Ungrouped label when option omitted and honors custom or empty ungroupedLabel', () => {
    const rows = [{ g: null }];
    expect(groupRowsByProperty(rows, 'g')[0]?.label).toBe('Ungrouped');
    expect(groupRowsByProperty(rows, 'g', {})[0]?.label).toBe('Ungrouped');
    expect(groupRowsByProperty(rows, 'g', { ungroupedLabel: '' })[0]?.label).toBe('');
  });

  it('omits ungrouped bucket entirely when there are 0 ungrouped rows', () => {
    const groups = groupRowsByProperty([{ g: 'a' }, { g: 'b' }, { g: 1 }, { g: false }], 'g');
    expect(groups).toHaveLength(4);
    expect(groups.some((g) => g.key === '__ungrouped__')).toBe(false);
  });

  it('puts all rows into one ungrouped group when groupBy is null, undefined, or empty string', () => {
    const rows = [{ g: 'a', id: 1 }, { g: 'b', id: 2 }, { id: 3 }];
    for (const groupBy of [null, undefined, ''] as const) {
      const groups = groupRowsByProperty(rows, groupBy, { ungroupedLabel: 'All' });
      expect(groups).toHaveLength(1);
      expect(groups[0]).toEqual({ key: '__ungrouped__', label: 'All', rows });
      expect(groups[0]?.rows).not.toBe(rows);
    }
  });

  it('treats whitespace-only groupBy and whitespace-only string cell values by length > 0 (documented)', () => {
    const rows = [{ '  ': 'val', id: 1 }, { id: 2 }, { '  ': '  ', id: 3 }];
    const groups = groupRowsByProperty(rows, '  ');
    expect(groups.map((g) => g.key)).toEqual(['s:  ', 's:val', '__ungrouped__']);
    expect(groups.map((g) => g.label)).toEqual(['  ', 'val', 'Ungrouped']);

    const spaceGroup = groupRowsByProperty([{ g: ' ', id: 1 }], 'g');
    expect(spaceGroup).toEqual([{ key: 's: ', label: ' ', rows: [{ g: ' ', id: 1 }] }]);
  });

  it('keeps prefixed keys collision-free and prototype-safe for any string value using Map', () => {
    const stringValues = '__ungrouped__ toString hasOwnProperty s:x x n:1 true b:false'.split(' ');
    const scalars = [
      { id: 'n1', g: 1 },
      { id: 'btrue', g: true },
      { id: 'bf', g: false },
      { id: 'u', g: null },
    ];
    const rows: Record<string, unknown>[] = [
      ...stringValues.map((g, i) => ({ id: `s${i}`, g })),
      ...scalars,
    ];
    const groups = groupRowsByProperty(rows, 'g');
    const keys = groups.map((g) => g.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const expectedKey of [
      's:__ungrouped__',
      '__ungrouped__',
      's:n:1',
      'n:1',
      's:true',
      'b:true',
    ]) {
      expect(keys).toContain(expectedKey);
    }
    expect(groups.find((g) => g.key === 's:__ungrouped__')?.label).toBe('__ungrouped__');
    expect(groups.find((g) => g.key === '__ungrouped__')?.rows.map((r) => r.id)).toEqual(['u']);
  });

  it('handles groupBy names inherited from Object.prototype without throwing', () => {
    const rows: Record<string, unknown>[] = [{ id: 1 }, { id: 2, valueOf: 'custom' }];
    const groups = groupRowsByProperty(rows, 'toString');
    expect(groups).toHaveLength(1);
    expect(groups[0]?.key).toBe('__ungrouped__');
    expect(groups[0]?.rows).toEqual(rows);
  });

  it('preserves row order inside groups, never mutates frozen input rows/array, and returns fresh arrays', () => {
    const r1 = Object.freeze({ id: 'r1', g: 'b' });
    const r2 = Object.freeze({ id: 'r2', g: 'a' });
    const r3 = Object.freeze({ id: 'r3', g: 'b' });
    const r4 = Object.freeze({ id: 'r4', g: null });
    const r5 = Object.freeze({ id: 'r5', g: 'a' });
    const rows = Object.freeze([r1, r2, r3, r4, r5]);
    const snapshot = rows.map((r) => r.id);

    const groups = groupRowsByProperty(rows, 'g');
    expect(groups.map((g) => g.rows.map((r) => r.id))).toEqual([
      ['r2', 'r5'],
      ['r1', 'r3'],
      ['r4'],
    ]);
    expect(groups[0]?.rows[0]).toBe(r2);
    expect(groups[1]?.rows).not.toBe(rows);
    expect(rows.map((r) => r.id)).toEqual(snapshot);
    expect(Object.isFrozen(rows)).toBe(true);
    expect(rows.every((r) => Object.isFrozen(r))).toBe(true);
  });

  it('leaves a mutable input rows array deep-equal and in original order', () => {
    const rows = [
      { id: 1, g: 'z' },
      { id: 2, g: 'a' },
      { id: 3, g: 'z' },
    ];
    const snapshot = structuredClone(rows);
    groupRowsByProperty(rows, 'g');
    expect(rows).toEqual(snapshot);
    expect(rows[0]).toEqual(snapshot[0]);
  });
});
