import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ActiveViewStatus,
  ApiClientError,
  describeView,
  filterOperatorsFor,
  hasRelativeDateFilter,
  isViewRefused,
  planView,
  rowsErrorMessage,
} from '../src/index.js';
import type { DatabasePropertyDto, DatabaseViewConfigDto, DatabaseViewDto } from '../src/index.js';

const props: readonly DatabasePropertyDto[] = [
  { name: 'Name', type: 'title', position: 0 },
  { name: 'Score', type: 'number', position: 1 },
  { name: 'Due', type: 'date', position: 2 },
  { name: 'Tags', type: 'multi_select', position: 3 },
];
const options = {
  filterOps: new Map(props.map((p) => [p.name, filterOperatorsFor(p.type)] as const)),
  sortProps: ['Name', 'Score'],
};
const view = (config: DatabaseViewConfigDto): DatabaseViewDto => ({
  id: 'v1',
  dataSourceId: 'ds',
  name: 'Range',
  config,
  position: 0,
});
const above = { prop: 'Score', op: 'gt', value: '2' };
const below = { prop: 'Score', op: 'lt', value: '5' };
const byName = { prop: 'Name', order: 'asc' } as const;
const byScore = { prop: 'Score', order: 'desc' } as const;

describe('planView', () => {
  const shown = { filterProp: 'Score', op: 'gt', value: '2', sortProp: 'Name', order: 'asc' };
  const none = { filterProp: '', op: 'eq', value: '', sortProp: '', order: 'asc' };

  it.each<[string, DatabaseViewConfigDto, unknown, unknown]>([
    ['one filter and one sort', { filters: [above], sorts: [byName] }, shown, shown],
    ['no filter and no sort', { filters: [], sorts: [] }, none, none],
    [
      'a number that the input writes in another way',
      { filters: [{ ...above, value: '+2' }], sorts: [byName] },
      { ...shown, value: '+2' },
      shown,
    ],
    [
      'a relative date range',
      { filters: [{ prop: 'Due', op: 'within', value: 'this_week' }], sorts: [] },
      { ...none, filterProp: 'Due', op: 'within', value: 'this_week' },
      { ...none, filterProp: 'Due', op: 'within', value: 'this_week' },
    ],
    [
      'a relative date day',
      { filters: [{ prop: 'Due', op: 'eq', value: 'today' }], sorts: [] },
      { ...none, filterProp: 'Due', op: 'eq', value: 'today' },
      { ...none, filterProp: 'Due', op: 'eq', value: 'today' },
    ],
  ])('uses the controls for %s', (_label, config, controls, params) => {
    expect(planView(config, options, props)).toEqual({ way: 'controls', controls, params });
  });

  it.each<[string, DatabaseViewConfigDto]>([
    ['two filters', { filters: [above, below], sorts: [] }],
    ['two sorts', { filters: [], sorts: [byName, byScore] }],
    [
      'a sort that the table does not offer',
      { filters: [], sorts: [{ prop: 'Due', order: 'asc' }] },
    ],
    ['an unknown property', { filters: [{ ...above, prop: 'Gone' }], sorts: [] }],
    ['an operator of another type', { filters: [{ ...above, op: 'contains' }], sorts: [] }],
    ['a value of another type', { filters: [{ ...above, value: 'high' }], sorts: [] }],
  ])('leaves %s to the server', (_label, config) => {
    expect(planView(config, options, props)).toEqual({ way: 'server' });
  });
});

describe('describeView', () => {
  it('lists every filter and sort in the stored order', () => {
    const config = { filters: [above, { prop: 'Tags', op: 'is_empty' }], sorts: [byScore, byName] };
    expect(describeView(view(config))).toBe(
      'View "Range" is active. Filters: Score greater than "2" and Tags is empty. ' +
        'Sorts: Score descending, then Name ascending.',
    );
  });

  it('says when there is none and keeps an unknown operator and an empty value', () => {
    expect(describeView(view({ filters: [], sorts: [] }))).toBe(
      'View "Range" is active. Filters: none. Sorts: none.',
    );
    const filters = [
      { prop: 'Name', op: 'within', value: 'x' },
      { prop: 'Name', op: 'eq', value: '' },
    ];
    expect(describeView(view({ filters, sorts: [] }))).toContain(
      'Filters: Name within "x" and Name equals "".',
    );
  });

  it('uses readable relative date names in view descriptions', () => {
    const relative = view({
      filters: [
        { prop: 'Due', op: 'within', value: 'this_week' },
        { prop: 'Due', op: 'eq', value: 'today' },
        { prop: 'Name', op: 'eq', value: 'today' },
      ],
      sorts: [],
    });
    expect(describeView(relative, props)).toContain(
      'Filters: Due within This week and Due equals Today and Name equals "today".',
    );
    expect(
      describeView(
        view({ filters: [{ prop: 'Due', op: 'within', value: 'this_week' }], sorts: [] }),
      ),
    ).toContain('Due within This week');
    const html = renderToStaticMarkup(
      h(ActiveViewStatus, { view: relative, columns: props, onClear: () => {} }),
    );
    expect(html).toContain('Due within This week');
    expect(hasRelativeDateFilter(relative.config, props)).toBe(true);
    expect(
      hasRelativeDateFilter(
        { filters: [{ prop: 'Name', op: 'eq', value: 'today' }], sorts: [] },
        props,
      ),
    ).toBe(false);
    expect(
      hasRelativeDateFilter(
        { filters: [{ prop: 'Score', op: 'gt', value: '2' }], sorts: [] },
        props,
      ),
    ).toBe(false);
  });

  it('is shown as a status with a button to clear the view', () => {
    const active = view({ filters: [above, below], sorts: [] });
    const html = renderToStaticMarkup(h(ActiveViewStatus, { view: active, onClear: () => {} }));
    expect(html).toContain('role="status"');
    expect(html).toContain('Score less than &quot;5&quot;');
    expect(html).toContain('<button type="button">Clear view</button>');
  });
});

describe('a view that the server refuses', () => {
  const source = { view: view({ filters: [above, below], sorts: [] }) };
  const deleted = new ApiClientError('View not found', 404, 'view_not_found');
  const invalid = new ApiClientError('Bad number value', 400, 'invalid_query');

  it('is told apart from a failed request and from the plain list', () => {
    expect(isViewRefused(source, deleted)).toBe(true);
    expect(isViewRefused(source, invalid)).toBe(true);
    expect(isViewRefused(source, new ApiClientError('Down', 503, null))).toBe(false);
    expect(isViewRefused(source, new Error('Broken'))).toBe(false);
    expect(isViewRefused({ params: {} }, invalid)).toBe(false);
  });

  it.each([
    [deleted, 'The view "Range" cannot be shown: it was deleted'],
    [invalid, 'The view "Range" cannot be shown: the server refused it: Bad number value'],
    [new ApiClientError('Down', 503, null), 'Down'],
  ])('has a message that says why: %s', (error, message) => {
    expect(rowsErrorMessage(source, error)).toBe(message);
    expect(rowsErrorMessage({}, error)).toBe(error.message);
  });
});
