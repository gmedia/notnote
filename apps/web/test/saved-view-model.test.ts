import { describe, expect, it } from 'vitest';
import { buildRowsQuery } from '../src/database-client.js';
import type { DatabaseViewConfigDto } from '../src/database-client.js';
import { controlsToViewConfig, viewConfigToControls } from '../src/saved-view-model.js';
import type { ViewControls } from '../src/saved-view-model.js';

const options = {
  filterOps: new Map([
    ['Name', ['eq', 'contains']],
    ['Score', ['eq', 'gt', 'lt']],
  ]),
  sortProps: ['Name', 'Score'],
};
const empty: ViewControls = { filterProp: '', op: 'eq', value: '', sortProp: '', order: 'asc' };
const full: ViewControls = {
  filterProp: 'Score',
  op: 'gt',
  value: '2',
  sortProp: 'Name',
  order: 'desc',
};
const nameFilter = { prop: 'Name', op: 'eq', value: 'A' };
const nameSort = { prop: 'Name', order: 'asc' } as const;

describe('controlsToViewConfig', () => {
  it('stores the filter and the sort of the controls', () => {
    expect(controlsToViewConfig(full)).toEqual({
      filters: [{ prop: 'Score', op: 'gt', value: '2' }],
      sorts: [{ prop: 'Name', order: 'desc' }],
    });
  });

  it('stores no filter without a filter property and no sort without a sort property', () => {
    expect(controlsToViewConfig({ ...full, filterProp: '' })).toEqual({
      filters: [],
      sorts: [{ prop: 'Name', order: 'desc' }],
    });
    expect(controlsToViewConfig({ ...full, sortProp: '' })).toEqual({
      filters: [{ prop: 'Score', op: 'gt', value: '2' }],
      sorts: [],
    });
  });

  it('keeps an empty filter value', () => {
    expect(controlsToViewConfig({ ...empty, filterProp: 'Name' }).filters).toEqual([
      { prop: 'Name', op: 'eq', value: '' },
    ]);
  });
});

describe('viewConfigToControls', () => {
  it.each<[string, ViewControls]>([
    ['a filter and a sort', full],
    ['only a filter', { ...full, sortProp: '', order: 'asc' }],
    ['only a sort', { ...empty, sortProp: 'Score', order: 'desc' }],
    ['neither', empty],
  ])('restores controls with %s and the same rows query', (_label, controls) => {
    const result = viewConfigToControls(controlsToViewConfig(controls), options);
    expect(result).toEqual({ ok: true, controls });
    if (!result.ok) throw new Error(result.message);
    expect(buildRowsQuery(result.controls)).toBe(buildRowsQuery(controls));
  });

  it.each(['is_empty', 'is_not_empty'])('needs no value for an offered %s filter', (op) => {
    const offered = { ...options, filterOps: new Map([['Name', ['eq', op]]]) };
    expect(viewConfigToControls({ filters: [{ prop: 'Name', op }], sorts: [] }, offered)).toEqual({
      ok: true,
      controls: { ...empty, filterProp: 'Name', op },
    });
  });

  it.each<[string, DatabaseViewConfigDto, string]>([
    [
      'two filters',
      { filters: [nameFilter, nameFilter], sorts: [] },
      'it has 2 filters, but the table supports only one',
    ],
    [
      'two sorts',
      { filters: [], sorts: [nameSort, nameSort] },
      'it has 2 sorts, but the table supports only one',
    ],
    [
      'an unknown filter property',
      { filters: [{ ...nameFilter, prop: 'Gone' }], sorts: [] },
      'the table has no filter for the property "Gone"',
    ],
    [
      'an operator the panel does not offer',
      { filters: [{ ...nameFilter, op: 'gt' }], sorts: [] },
      'the table has no operator "gt" for the property "Name"',
    ],
    [
      'an operator without a value that the panel does not offer',
      { filters: [{ prop: 'Name', op: 'is_empty' }], sorts: [] },
      'the table has no operator "is_empty" for the property "Name"',
    ],
    [
      'a filter without a value',
      { filters: [{ prop: 'Name', op: 'eq' }], sorts: [] },
      'its filter on the property "Name" has no value',
    ],
    [
      'an unknown sort property',
      { filters: [nameFilter], sorts: [{ prop: 'Gone', order: 'asc' }] },
      'the table has no sort for the property "Gone"',
    ],
  ])('rejects %s and says why', (_label, config, reason) => {
    expect(viewConfigToControls(config, options)).toEqual({
      ok: false,
      message: `This view cannot be applied: ${reason}`,
    });
  });
});
