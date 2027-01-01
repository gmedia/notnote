import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ADD_COLUMN_TYPES,
  MAX_FILTER_LINES,
  MAX_SORT_LINES,
  MoreFiltersAndSorts,
  NO_LINES,
  changeFilterLineColumn,
  filterOperatorsFor,
  linesStatus,
  linesToViewConfig,
  moveLineUp,
  operatorNeedsValue,
  sortLineColumns,
  storedViewRefusal,
  viewConfigToLines,
} from '../src/index.js';
import type { AddColumnType, DatabaseViewConfigDto, ViewLines } from '../src/index.js';

const VALUES: Readonly<Record<AddColumnType, string>> = {
  title: 'A "quoted" title',
  text: ' 50% & more ',
  number: '-2.5',
  checkbox: 'false',
  select: 'Open',
  multi_select: '',
  status: 'Done',
  date: '2026-02-28',
  url: 'https://example.com/?a=1',
  email: 'a@example.com',
  phone: '+62 21 555',
  created_time: '2026-02-28',
  last_edited_time: '2026-02-28',
  relation: '550e8400-e29b-41d4-a716-446655440000',
  rollup: '',
  formula: '',
};
const SORT_TYPES: readonly AddColumnType[] = ['title', 'text', 'number'];
const columns = ADD_COLUMN_TYPES.map((type, position) => ({ name: `My ${type}`, type, position }));
const score = (op: string, value: string) => ({ prop: 'My number', op, value });
const byTitle = { prop: 'My title', order: 'asc' } as const;
const byNumber = { prop: 'My number', order: 'desc' } as const;
const range = { filters: [score('gt', '2'), score('lt', '8')], sorts: [byNumber, byTitle] };
const view = (config: DatabaseViewConfigDto) => ({
  id: 'v1',
  dataSourceId: 'ds',
  name: 'Range',
  config,
  position: 0,
});

describe('lines and a view config', () => {
  it.each(columns)('convert in both directions for $type', ({ name, type }) => {
    const ops = filterOperatorsFor(type);
    const value = (op: string) => {
      if (!operatorNeedsValue(op)) return '';
      return op === 'within' ? 'this_week' : VALUES[type];
    };
    const lines: ViewLines = {
      filters: ops.map((op) => ({ prop: name, op, value: value(op) })),
      sorts: SORT_TYPES.includes(type) ? [{ prop: name, order: 'desc' }, byTitle] : [byTitle],
    };
    const config = {
      filters: ops.map((op) => ({
        prop: name,
        op,
        ...(operatorNeedsValue(op) ? { value: value(op) } : {}),
      })),
      sorts: lines.sorts,
    };
    expect(linesToViewConfig(lines, columns)).toEqual({ ok: true, config });
    expect(viewConfigToLines(config, columns)).toEqual({ ok: true, lines });
  });

  it('keep relative dates in several filters and saved views', () => {
    const lines: ViewLines = {
      filters: [
        { prop: 'My date', op: 'within', value: 'this_week' },
        { prop: 'My date', op: 'eq', value: 'today' },
        { prop: 'My created_time', op: 'lte', value: 'tomorrow' },
      ],
      sorts: [],
    };
    const config: DatabaseViewConfigDto = { filters: lines.filters, sorts: [] };
    expect(linesToViewConfig(lines, columns)).toEqual({ ok: true, config });
    expect(viewConfigToLines(config, columns)).toEqual({ ok: true, lines });
  });

  it('keep the order and an empty text, and write a number like the input does', () => {
    const filters = [score('gt', '+2'), { prop: 'My text', op: 'eq', value: '' }];
    const opened = viewConfigToLines({ filters, sorts: [byNumber, byTitle] }, columns);
    expect(opened).toEqual({
      ok: true,
      lines: { filters: [score('gt', '2'), filters[1]], sorts: [byNumber, byTitle] },
    });
    expect(linesToViewConfig(NO_LINES, columns)).toEqual({ ok: true, config: NO_LINES });
  });

  it('drop a typed value that the operator does not use', () => {
    const lines = { filters: [score('is_empty', '5')], sorts: [] };
    expect(linesToViewConfig(lines, columns)).toEqual({
      ok: true,
      config: { filters: [{ prop: 'My number', op: 'is_empty' }], sorts: [] },
    });
  });

  it.each<[string, ViewLines, string]>([
    [
      'a filter without a column',
      { filters: [score('gt', '1'), { prop: '', op: 'eq', value: '' }], sorts: [] },
      'Filter 2 needs a column',
    ],
    [
      'a filter without a value',
      { filters: [score('gt', '')], sorts: [] },
      'Filter 1: The filter "My number greater than" needs a value',
    ],
    [
      'a sort without a column',
      { filters: [], sorts: [byNumber, { prop: '', order: 'asc' }] },
      'Sort 2 needs a column',
    ],
    [
      'an unknown filter column',
      { filters: [{ prop: 'Gone', op: 'eq', value: '' }], sorts: [] },
      'Filter 1: the table has no column "Gone"',
    ],
  ])('name %s', (_label, lines, message) => {
    expect(linesToViewConfig(lines, columns)).toEqual({ ok: false, message });
    expect(viewConfigToLines(lines, columns)).toEqual({ ok: false, message });
  });

  it.each(columns.filter(({ type }) => !SORT_TYPES.includes(type)))(
    'leave a view that sorts by $type to the server',
    ({ name }) => {
      const config = { ...range, sorts: [byTitle, { prop: name, order: 'desc' as const }] };
      const message = `Sort 2: the table cannot sort by the column "${name}"`;
      expect(viewConfigToLines(config, columns)).toEqual({ ok: false, message });
      expect(linesStatus(NO_LINES, columns, { view: view(config) })).toMatchObject({
        editable: false,
        config: null,
      });
      expect(storedViewRefusal(config, columns, config)).toContain(message);
    },
  );

  it('open and save a view that is exactly at the limits, also after a line was removed', () => {
    const full = {
      filters: Array.from({ length: MAX_FILTER_LINES }, (_, i) => score('gt', String(i))),
      sorts: Array.from({ length: MAX_SORT_LINES }, () => byTitle),
    };
    const less = { filters: full.filters.slice(1), sorts: full.sorts.slice(1) };
    for (const config of [full, less]) {
      const opened = viewConfigToLines(config, columns);
      expect(opened).toEqual({ ok: true, lines: config });
      expect(linesToViewConfig(config, columns)).toEqual({ ok: true, config });
    }
  });

  it.each<[string, DatabaseViewConfigDto]>([
    ['an unknown operator', { filters: [score('gt', '1'), score('within', '1')], sorts: [] }],
    ['a missing value', { filters: [{ prop: 'My text', op: 'eq' }], sorts: [] }],
    ['a value of another type', { filters: [score('gt', 'high')], sorts: [] }],
    [
      'too many filters',
      { filters: Array.from({ length: MAX_FILTER_LINES + 1 }, () => score('gt', '1')), sorts: [] },
    ],
    [
      'too many sorts',
      { filters: [], sorts: Array.from({ length: MAX_SORT_LINES + 1 }, () => byTitle) },
    ],
  ])('do not open a view with %s', (_label, config) => {
    expect(viewConfigToLines(config, columns).ok).toBe(false);
  });
});

describe('editing lines', () => {
  it('offers the columns of the single sort for a sort', () => {
    expect(sortLineColumns(columns)).toEqual(['My title', 'My text', 'My number']);
  });

  it('keeps the operator of another column when it has it, and always the value', () => {
    const line = score('gte', '5');
    const moved = changeFilterLineColumn(line, 'My date', columns);
    expect(moved).toEqual({ ...line, prop: 'My date' });
    expect(changeFilterLineColumn(line, 'My text', columns)).toMatchObject({ op: 'eq' });
    expect(changeFilterLineColumn(line, 'My multi_select', columns)).toMatchObject({
      op: 'is_empty',
      value: '5',
    });
  });

  it('moves a line up and leaves the first one', () => {
    expect(moveLineUp(['a', 'b', 'c'], 2)).toEqual(['a', 'c', 'b']);
    expect(moveLineUp(['a', 'b'], 0)).toEqual(['a', 'b']);
    expect(moveLineUp(['a', 'b'], 2)).toEqual(['a', 'b']);
  });
});

describe('linesStatus', () => {
  const lines: ViewLines = range;
  const unknown = { filters: [score('gt', '2'), score('within', '8')], sorts: [] };

  it('leaves saving to the controls without lines', () => {
    const status = { editable: true, config: null, error: null };
    expect(linesStatus(NO_LINES, columns, {})).toEqual(status);
  });

  it.each([
    ['a query', { query: range }],
    ['an opened view', { view: view(range) }],
    [
      'a view with another way to write a number',
      { view: view({ ...range, filters: [score('gt', '+2'), score('lt', '8')] }) },
    ],
  ])('saves the lines of %s', (_label, source) => {
    expect(linesStatus(lines, columns, source)).toEqual({
      editable: true,
      config: range,
      error: null,
    });
  });

  it.each<[string, ViewLines, Parameters<typeof linesStatus>[2]]>([
    ['typed lines without a request', lines, {}],
    ['a changed line', { ...lines, sorts: [byTitle, byNumber] }, { query: range }],
    ['a changed line of a view', { ...lines, sorts: [] }, { view: view(range) }],
    ['removed lines', NO_LINES, { query: range }],
  ])('refuses to save %s', (_label, typed, source) => {
    const status = linesStatus(typed, columns, source);
    expect(status).toMatchObject({ editable: true, config: null });
    expect(status.error).toContain('are not applied');
  });

  it('names an incomplete line', () => {
    const typed = { ...lines, filters: [score('gt', '')] };
    expect(linesStatus(typed, columns, { query: range }).error).toContain('needs a value');
  });

  it('blocks the lines while a view is active that they cannot show', () => {
    const status = linesStatus(NO_LINES, columns, { view: view(unknown) });
    expect(status).toMatchObject({ editable: false, config: null });
    expect(status.error).toContain('The view "Range" is active. Use Clear view');
  });
});

describe('storedViewRefusal', () => {
  it('allows a view that is still as it was loaded', () => {
    expect(storedViewRefusal(range, columns, structuredClone(range))).toBeNull();
    expect(storedViewRefusal(range, columns)).toBeNull();
  });

  it('refuses a view that was changed meanwhile or that the table cannot show', () => {
    const known = { ...range, sorts: [] };
    expect(storedViewRefusal(range, columns, known)).toContain('it was changed meanwhile');
    const unknown = { filters: [score('within', '8')], sorts: [] };
    const message = 'the table cannot show it: Filter 1: The property "My number" has no filter';
    expect(storedViewRefusal(unknown, columns, unknown)).toContain(message);
    expect(storedViewRefusal(unknown, columns)).toContain(message);
  });
});

describe('MoreFiltersAndSorts', () => {
  const render = (lines: ViewLines, editable = true): string =>
    renderToStaticMarkup(
      h(MoreFiltersAndSorts, {
        columns,
        lines,
        active: lines,
        editable,
        locked: false,
        onChange: () => {},
        onApply: () => {},
        onClear: () => {},
      }),
    );

  it('shows the active lines and the input of each type', () => {
    const html = render(range);
    expect(html).toContain('<legend>More filters and sorts</legend>');
    expect(html).toContain('Sorts: My number descending, then My title ascending.');
    expect(html).toContain('aria-label="Value of filter 2" type="number"');
    expect(html).toContain('<button type="button" disabled="">Move sort 1 up</button>');
    expect(html).toContain('<button type="button">Move sort 2 up</button>');
  });

  it('stops at the limits of the API and is disabled as a whole', () => {
    const full = {
      filters: Array.from({ length: MAX_FILTER_LINES }, () => score('gt', '1')),
      sorts: Array.from({ length: MAX_SORT_LINES }, () => byTitle),
    };
    expect(render(full)).toContain('<button type="button" disabled="">Add filter</button>');
    expect(render(full)).toContain('<button type="button" disabled="">Add sort</button>');
    expect(render(NO_LINES, false)).toContain('<fieldset disabled="">');
  });
});
