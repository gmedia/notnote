import { themes } from '@notnote/ui';
import { describe, expect, it } from 'vitest';
import {
  OPTION_COLORS,
  OPTION_COLOR_PALETTE,
  changeOptionControls,
  changeOptionLines,
  changeOptionRows,
  changeOptionRowsSource,
  changeOptionViews,
  colorNewOptions,
  draftItemsFromProperty,
  hiddenUsageRemovalMessage,
  nextOptionColor,
  optionColorOf,
  optionLabelsFor,
  optionNameProblem,
  optionUsageCounts,
  planOptionsChange,
  propertyOptions,
  usedRemovalMessage,
} from '../src/property-config.js';
import type { OptionDraftItem, OptionChange } from '../src/property-config.js';
import type { DatabaseViewDto } from '../src/database-client.js';

const property = {
  name: 'Stage',
  type: 'select',
  config: {
    options: [
      { name: 'Todo', color: 'gray' },
      { name: 'Doing', color: 'blue' },
      { name: 'Done', color: 'green' },
    ],
  },
};

describe('option labels and colors', () => {
  it('reads stored options and gives labels their stored color', () => {
    expect(propertyOptions(property)).toEqual([
      { name: 'Todo', color: 'gray' },
      { name: 'Doing', color: 'blue' },
      { name: 'Done', color: 'green' },
    ]);
    expect(optionColorOf(property, 'Doing')).toBe('blue');
    expect(optionColorOf(property, 'Missing')).toBe('default');
    expect(optionLabelsFor(property, 'Todo')).toEqual([{ name: 'Todo', color: 'gray' }]);
    expect(optionLabelsFor(property, ['Todo', 'Done'])).toEqual([
      { name: 'Todo', color: 'gray' },
      { name: 'Done', color: 'green' },
    ]);
    expect(optionLabelsFor({ name: 'Tags', type: 'multi_select' }, ['a', 'b'])).toEqual([
      { name: 'a', color: 'default' },
      { name: 'b', color: 'default' },
    ]);
    expect(optionLabelsFor({ name: 'Notes', type: 'text' }, 'a')).toEqual([]);
    expect(optionLabelsFor(property, '')).toEqual([]);
  });

  it('cycles through the palette after the last colored option', () => {
    expect(nextOptionColor([])).toBe(OPTION_COLOR_PALETTE[0]);
    expect(nextOptionColor([{ color: 'default' }])).toBe('gray');
    expect(nextOptionColor([{ color: 'gray' }])).toBe('brown');
    expect(nextOptionColor([{ color: 'red' }])).toBe('gray');
    expect(nextOptionColor([{ color: 'blue' }])).toBe('purple');
    const colored = colorNewOptions(
      [
        { name: 'A', color: 'blue' },
        { name: 'B', color: 'default' },
        { name: 'C', color: 'default' },
      ],
      ['B', 'C'],
    );
    expect(colored).toEqual([
      { name: 'A', color: 'blue' },
      { name: 'B', color: 'purple' },
      { name: 'C', color: 'pink' },
    ]);
    expect(colorNewOptions([{ name: 'A', color: 'default' }], ['A'])[0]?.color).toBe('gray');
  });

  it('keeps text contrast at least 4.5:1 for every option color in light and dark', () => {
    const luminance = (hex: string): number => {
      const value = hex.slice(1);
      const channels = [0, 2, 4].map((at) => {
        const channel = parseInt(value.slice(at, at + 2), 16) / 255;
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return (
        0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0)
      );
    };
    const contrast = (a: string, b: string): number => {
      const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
    };
    const mix = (a: string, b: string, weight: number): string => {
      const channels = (hex: string) =>
        [0, 2, 4].map((at) => parseInt(hex.slice(1).slice(at, at + 2), 16));
      const left = channels(a);
      const right = channels(b);
      const mixed = left.map((value, index) =>
        Math.round(value * weight + (right[index] ?? 0) * (1 - weight)),
      );
      return `#${mixed.map((value) => value.toString(16).padStart(2, '0')).join('')}`;
    };
    for (const theme of [themes.light, themes.dark]) {
      for (const color of OPTION_COLORS) {
        if (color === 'default') continue;
        const background = theme[`${color}Background`];
        expect(contrast(theme.text, background), color).toBeGreaterThanOrEqual(4.5);
      }
      expect(
        contrast(theme.text, mix(theme.text, theme.background, 0.1)),
        'default',
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('option drafts and config plans', () => {
  it('validates option names like the API', () => {
    expect(optionNameProblem('')).toBe('must not be empty');
    expect(optionNameProblem('  ')).toBe('must not be empty');
    expect(optionNameProblem('x'.repeat(201))).toBe('must have at most 200 characters');
    expect(optionNameProblem('a' + String.fromCharCode(0))).toBe(
      'must not contain a NUL character',
    );
    expect(optionNameProblem('a\ud800')).toBe('must not contain an unpaired surrogate');
    expect(optionNameProblem('Done')).toBeNull();
  });

  it('builds renames, removed options and order from edited drafts', () => {
    const original = propertyOptions(property);
    const items: OptionDraftItem[] = [
      { key: '1', originalName: 'Done', name: 'Finished', color: 'green' },
      { key: '2', originalName: 'Todo', name: 'Todo', color: 'red' },
      { key: '3', originalName: null, name: 'Later', color: 'purple' },
    ];
    expect(planOptionsChange(original, items)).toEqual({
      ok: true,
      plan: {
        config: {
          options: [
            { name: 'Finished', color: 'green' },
            { name: 'Todo', color: 'red' },
            { name: 'Later', color: 'purple' },
          ],
        },
        renames: [{ from: 'Done', to: 'Finished' }],
        removed: ['Doing'],
      },
    });
  });

  it('supports swapping two option names', () => {
    const original = propertyOptions(property);
    const items = draftItemsFromProperty(property).map((item) => {
      if (item.originalName === 'Todo') return { ...item, name: 'Doing' };
      if (item.originalName === 'Doing') return { ...item, name: 'Todo' };
      return item;
    });
    const result = planOptionsChange(original, items);
    expect(result).toMatchObject({
      ok: true,
      plan: {
        renames: [
          { from: 'Todo', to: 'Doing' },
          { from: 'Doing', to: 'Todo' },
        ],
        removed: [],
      },
    });
  });

  it('rejects blank, duplicate and too many options', () => {
    const original = propertyOptions(property);
    expect(
      planOptionsChange(original, [{ key: '1', originalName: 'Todo', name: ' ', color: 'gray' }]),
    ).toEqual({ ok: false, message: 'Option 1 name must not be empty' });
    expect(
      planOptionsChange(original, [
        { key: '1', originalName: 'Todo', name: 'Same', color: 'gray' },
        { key: '2', originalName: 'Doing', name: 'Same', color: 'blue' },
      ]),
    ).toEqual({ ok: false, message: 'Option name "Same" is used twice' });
    const many = Array.from({ length: 201 }, (_, index) => ({
      key: String(index),
      originalName: null,
      name: `o${index}`,
      color: 'gray' as const,
    }));
    expect(planOptionsChange(original, many)).toMatchObject({ ok: false });
  });

  it('counts rows that use removed options and describes the effect', () => {
    const rows = [
      { values: { Stage: 'Done', Tags: ['a', 'b'] } },
      { values: { Stage: 'Todo' } },
      { values: { Stage: 'Done', Tags: ['a'] } },
      { values: {} },
    ];
    expect(optionUsageCounts(rows, 'Stage', ['Done', 'Todo', 'Later'])).toEqual(
      new Map([
        ['Done', 2],
        ['Todo', 1],
        ['Later', 0],
      ]),
    );
    expect(optionUsageCounts(rows, 'Tags', ['a', 'b'])).toEqual(
      new Map([
        ['a', 2],
        ['b', 1],
      ]),
    );
    const counts = optionUsageCounts(rows, 'Stage', ['Done']);
    expect(usedRemovalMessage(['Done'], counts)).toBe(
      '"Done" is used by 2 rows. Removing "Done" takes it out of every row, also rows that are not shown. This cannot be undone.',
    );
    expect(
      usedRemovalMessage(['Done', 'Todo'], optionUsageCounts(rows, 'Stage', ['Done', 'Todo'])),
    ).toBe(
      '"Done" is used by 2 rows and "Todo" is used by 1 row. Removing "Done", "Todo" takes them out of every row, also rows that are not shown. This cannot be undone.',
    );
    expect(hiddenUsageRemovalMessage(['Done'])).toContain(
      'Rows that are not shown still use "Done"',
    );
  });
});

describe('applying option changes to rows, filters and views', () => {
  const change: OptionChange = {
    propertyName: 'Stage',
    renames: [
      { from: 'Todo', to: 'Doing' },
      { from: 'Doing', to: 'Todo' },
    ],
    removed: ['Done'],
  };

  it('swaps names and removes options in row values', () => {
    const rows = [
      { id: '1', pageId: 'p1', values: { Name: 'A', Stage: 'Todo', Tags: ['Done', 'Keep'] } },
      { id: '2', pageId: 'p2', values: { Name: 'B', Stage: 'Done' } },
      { id: '3', pageId: 'p3', values: { Name: 'C' } },
    ];
    expect(changeOptionRows(rows, change).map((row) => row.values)).toEqual([
      { Name: 'A', Stage: 'Doing', Tags: ['Done', 'Keep'] },
      { Name: 'B' },
      { Name: 'C' },
    ]);
    expect(
      changeOptionRows(rows, { ...change, propertyName: 'Tags' }).map((row) => row.values),
    ).toEqual([
      { Name: 'A', Stage: 'Todo', Tags: ['Keep'] },
      { Name: 'B', Stage: 'Done' },
      { Name: 'C' },
    ]);
  });

  it('updates active filter values, lines and saved views without touching other columns', () => {
    const controls = {
      filterProp: 'Stage',
      op: 'eq',
      value: 'Todo',
      sortProp: 'Stage',
      order: 'asc' as const,
    };
    expect(changeOptionControls(controls, change).value).toBe('Doing');
    expect(changeOptionControls({ ...controls, filterProp: 'Other' }, change)).toEqual({
      ...controls,
      filterProp: 'Other',
    });
    const lines = {
      filters: [
        { prop: 'Stage', op: 'eq', value: 'Todo' },
        { prop: 'Stage', op: 'eq', value: 'Done' },
        { prop: 'Other', op: 'eq', value: 'Todo' },
      ],
      sorts: [{ prop: 'Stage', order: 'desc' as const }],
    };
    expect(changeOptionLines(lines, change)).toEqual({
      filters: [
        { prop: 'Stage', op: 'eq', value: 'Doing' },
        { prop: 'Stage', op: 'eq', value: 'Done' },
        { prop: 'Other', op: 'eq', value: 'Todo' },
      ],
      sorts: [{ prop: 'Stage', order: 'desc' }],
    });
    const view: DatabaseViewDto = {
      id: 'v',
      dataSourceId: 'ds',
      name: 'View',
      position: 0,
      config: {
        filters: [{ prop: 'Stage', op: 'eq', value: 'Todo' }],
        sorts: [],
        layout: { type: 'table', hidden: [], widths: {} },
      },
    };
    expect(changeOptionViews([view], change)).toEqual([
      {
        ...view,
        config: { ...view.config, filters: [{ prop: 'Stage', op: 'eq', value: 'Doing' }] },
      },
    ]);
    expect(changeOptionRowsSource({ params: controls, view }, change)).toMatchObject({
      params: { value: 'Doing' },
      view: { config: { filters: [{ prop: 'Stage', op: 'eq', value: 'Doing' }] } },
    });
  });
});
