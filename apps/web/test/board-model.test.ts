import { describe, expect, it } from 'vitest';
import {
  NO_VALUE_LABEL,
  UNGROUPED_COLUMN_KEY,
  boardCardItemForRow,
  boardGroupSelection,
  boardOptionNames,
  boardValueForColumnKey,
  buildBoardColumns,
  groupRowsForBoard,
  pickBoardGroupProperty,
} from '../src/board-model.js';
import type { BoardRowLike } from '../src/board-model.js';

function row(id: string, values: Record<string, unknown>): BoardRowLike {
  return { id, values };
}

function deepFreezeRows(rows: BoardRowLike[]): readonly BoardRowLike[] {
  for (const r of rows) {
    Object.freeze(r.values);
    Object.freeze(r);
  }
  return Object.freeze(rows);
}

describe('groupRowsForBoard', () => {
  it('groups string values in codepoint label order with v: keys', () => {
    const rows = [
      row('1', { Stage: 'Todo' }),
      row('2', { Stage: 'Done' }),
      row('3', { Stage: 'Todo' }),
    ];
    const columns = groupRowsForBoard(rows, 'Stage');
    expect(columns.map((c) => c.key)).toEqual(['v:Done', 'v:Todo']);
    expect(columns.map((c) => c.label)).toEqual(['Done', 'Todo']);
    expect(columns.map((c) => c.rows.map((r) => r.id))).toEqual([['2'], ['1', '3']]);
  });

  it('merges duplicate group values into one column preserving input order inside', () => {
    const rows = [
      row('a', { Stage: 'Todo' }),
      row('b', { Stage: 'Done' }),
      row('c', { Stage: 'Todo' }),
      row('d', { Stage: 'Todo' }),
    ];
    const columns = groupRowsForBoard(rows, 'Stage');
    expect(columns).toHaveLength(2);
    expect(columns[1]?.label).toBe('Todo');
    expect(columns[1]?.rows).toEqual([rows[0], rows[2], rows[3]]);
  });

  it('collects missing, blank, null, and non-finite values in one last Ungrouped column', () => {
    const rows = [
      row('blank', { Stage: '' }),
      row('todo', { Stage: 'Todo' }),
      row('space', { Stage: '   ' }),
      row('missing', {}),
      row('null', { Stage: null }),
      row('undef', { Stage: undefined }),
      row('nan', { Stage: NaN }),
      row('inf', { Stage: Number.POSITIVE_INFINITY }),
      row('obj', { Stage: { label: 'Todo' } }),
      row('arr', { Stage: ['Todo'] }),
    ];
    const columns = groupRowsForBoard(rows, 'Stage');
    expect(columns.map((c) => c.key)).toEqual(['v:Todo', '__ungrouped__']);
    expect(columns.map((c) => c.label)).toEqual(['Todo', 'Ungrouped']);
    expect(columns.map((c) => c.rows.map((r) => r.id))).toEqual([
      ['todo'],
      ['blank', 'space', 'missing', 'null', 'undef', 'nan', 'inf', 'obj', 'arr'],
    ]);
  });

  it('omits the Ungrouped column when no row is ungrouped', () => {
    const columns = groupRowsForBoard(
      [row('1', { Stage: 'Done' }), row('2', { Stage: 'Todo' })],
      'Stage',
    );
    expect(columns.every((c) => c.key !== '__ungrouped__')).toBe(true);
    expect(columns.map((c) => c.label)).toEqual(['Done', 'Todo']);
  });

  it('groups finite numbers and booleans by String label in codepoint order', () => {
    const numeric = groupRowsForBoard(
      [row('two', { P: 2 }), row('ten', { P: 10 }), row('two-str', { P: '2' })],
      'P',
    );
    expect(numeric.map((c) => c.label)).toEqual(['10', '2']);
    expect(numeric.map((c) => c.key)).toEqual(['v:10', 'v:2']);
    expect(numeric[1]?.rows.map((r) => r.id)).toEqual(['two', 'two-str']);

    const booleans = groupRowsForBoard([row('t', { P: true }), row('f', { P: false })], 'P');
    expect(booleans.map((c) => c.label)).toEqual(['false', 'true']);
  });

  it('uses the exact untrimmed string as label and merges equal labels', () => {
    const columns = groupRowsForBoard(
      [row('1', { Stage: ' Todo ' }), row('2', { Stage: 'Todo' })],
      'Stage',
    );
    expect(columns.map((c) => c.label)).toEqual([' Todo ', 'Todo']);
    expect(columns.map((c) => c.key)).toEqual(['v: Todo ', 'v:Todo']);
  });

  it('handles inherited names like toString safely via Map keys', () => {
    const columns = groupRowsForBoard(
      [row('1', { Stage: 'toString' }), row('2', { Stage: 'valueOf' })],
      'Stage',
    );
    expect(columns.map((c) => c.key)).toEqual(['v:toString', 'v:valueOf']);
    expect(columns.map((c) => c.label)).toEqual(['toString', 'valueOf']);
  });

  it('returns an empty array for empty rows and sorts labels by codepoint not locale', () => {
    expect(groupRowsForBoard([], 'Stage')).toEqual([]);
    const columns = groupRowsForBoard(
      [row('a', { Stage: 'a' }), row('b', { Stage: 'B' })],
      'Stage',
    );
    expect(columns.map((c) => c.label)).toEqual(['B', 'a']);
  });

  it('never mutates input rows array or row values and keeps title values unchanged', () => {
    const original = [
      row('r1', { Name: 'Task A', Stage: 'Todo' }),
      row('r2', { Name: 'Task B', Stage: 'Done' }),
      row('r3', { Name: 'Task C', Stage: '' }),
    ];
    const snapshot = structuredClone(original);
    const frozen = deepFreezeRows(original);
    const columns = groupRowsForBoard(frozen, 'Stage');
    expect(original).toEqual(snapshot);
    expect(original.map((r) => r.id)).toEqual(['r1', 'r2', 'r3']);
    const cards = columns.flatMap((c) => c.rows.map((r) => r.values['Name']));
    expect(cards).toHaveLength(3);
    expect(new Set(cards)).toEqual(new Set(['Task A', 'Task B', 'Task C']));
  });
});

describe('pickBoardGroupProperty', () => {
  it('prefers select over status and text regardless of property order', () => {
    const props = [
      { name: 'Owner', type: 'text' },
      { name: 'State', type: 'status' },
      { name: 'Stage', type: 'select' },
      { name: 'Stage2', type: 'select' },
    ];
    expect(pickBoardGroupProperty(props)).toBe('Stage');
  });

  it('falls back to status when no select exists, then text, then empty string', () => {
    expect(
      pickBoardGroupProperty([
        { name: 'Owner', type: 'text' },
        { name: 'State', type: 'status' },
      ]),
    ).toBe('State');
    expect(
      pickBoardGroupProperty([
        { name: 'Name', type: 'title' },
        { name: 'Owner', type: 'text' },
      ]),
    ).toBe('Owner');
    expect(
      pickBoardGroupProperty([
        { name: 'Name', type: 'title' },
        { name: 'Score', type: 'number' },
      ]),
    ).toBe('');
    expect(pickBoardGroupProperty([])).toBe('');
  });
});

describe('boardOptionNames', () => {
  it('reads config option names in API order and dedupes them', () => {
    const prop = {
      name: 'Stage',
      type: 'select',
      config: {
        options: [
          { name: 'Doing', color: 'blue' },
          { name: 'Todo', color: 'gray' },
          { name: 'Doing', color: 'gray' },
          { name: '', color: 'gray' },
        ],
      },
    };
    expect(boardOptionNames(prop, 'Stage')).toEqual(['Doing', 'Todo']);
  });

  it('returns checkbox values for checkbox and nothing for another column or missing config', () => {
    expect(boardOptionNames({ name: 'Done', type: 'checkbox' }, 'Done')).toEqual(['false', 'true']);
    expect(boardOptionNames({ name: 'Stage', type: 'select' }, 'Stage')).toEqual([]);
    expect(boardOptionNames({ name: 'Stage', type: 'select', config: {} }, 'Stage')).toEqual([]);
    expect(boardOptionNames(undefined, 'Stage')).toEqual([]);
    expect(boardOptionNames({ name: 'Other', type: 'select' }, 'Stage')).toEqual([]);
  });
});

describe('buildBoardColumns', () => {
  it('orders option columns first even when empty, then other values, then No value last', () => {
    const rows = [
      row('r1', { Stage: 'Done' }),
      row('r2', { Stage: 'Extra B' }),
      row('r3', { Stage: '' }),
      row('r4', { Stage: 'Todo' }),
      row('r5', { Stage: 'Extra A' }),
      row('r6', {}),
    ];
    const columns = buildBoardColumns(rows, 'Stage', { optionNames: ['Todo', 'Doing', 'Done'] });
    expect(columns.map((c) => c.label)).toEqual([
      'Todo',
      'Doing',
      'Done',
      'Extra A',
      'Extra B',
      NO_VALUE_LABEL,
    ]);
    expect(columns.map((c) => c.key)).toEqual([
      'v:Todo',
      'v:Doing',
      'v:Done',
      'v:Extra A',
      'v:Extra B',
      UNGROUPED_COLUMN_KEY,
    ]);
    expect(columns[1]?.rows).toEqual([]);
    expect(columns[2]?.rows.map((r) => r.id)).toEqual(['r1']);
    expect(columns.at(-1)?.rows.map((r) => r.id)).toEqual(['r3', 'r6']);
  });

  it('keeps input order inside columns and never mutates frozen inputs', () => {
    const rows = deepFreezeRows([
      row('a', { Stage: 'Todo' }),
      row('b', { Stage: 'Todo' }),
      row('c', { Stage: 'Done' }),
    ]);
    const columns = buildBoardColumns(rows, 'Stage', { optionNames: ['Todo', 'Done'] });
    expect(columns[0]?.rows.map((r) => r.id)).toEqual(['a', 'b']);
    expect(columns[1]?.rows.map((r) => r.id)).toEqual(['c']);
  });

  it('omits an empty No value column when alwaysShowUngrouped is false and there are none', () => {
    const columns = buildBoardColumns([row('a', { Stage: 'Todo' })], 'Stage', {
      optionNames: ['Todo'],
      alwaysShowUngrouped: false,
    });
    expect(columns.map((c) => c.label)).toEqual(['Todo']);
  });

  it('writes the right group value for named columns and No value', () => {
    expect(boardValueForColumnKey('select', 'v:Doing')).toBe('Doing');
    expect(boardValueForColumnKey('select', UNGROUPED_COLUMN_KEY)).toBeNull();
    expect(boardValueForColumnKey('text', UNGROUPED_COLUMN_KEY)).toBeNull();
    expect(boardValueForColumnKey('title', UNGROUPED_COLUMN_KEY)).toBe('');
    expect(boardValueForColumnKey('checkbox', 'v:true')).toBe(true);
    expect(boardValueForColumnKey('checkbox', 'v:false')).toBe(false);
    expect(boardValueForColumnKey('checkbox', UNGROUPED_COLUMN_KEY)).toBe(false);
  });

  it('converts numeric group column keys back to finite numbers, never label strings or NaN', () => {
    expect(boardValueForColumnKey('number', 'v:2')).toBe(2);
    expect(typeof boardValueForColumnKey('number', 'v:2')).toBe('number');
    expect(boardValueForColumnKey('number', 'v:-3.5')).toBe(-3.5);
    expect(boardValueForColumnKey('number', 'v:0')).toBe(0);
    expect(boardValueForColumnKey('number', UNGROUPED_COLUMN_KEY)).toBeNull();
    expect(boardValueForColumnKey('number', 'v:not-a-number')).toBeNull();
    expect(boardValueForColumnKey('number', 'v:')).toBeNull();
  });
});

describe('boardGroupSelection and boardCardItemForRow', () => {
  it('follows layout groupBy and falls back to select then status then text', () => {
    const props = [
      { name: 'Name', type: 'title' },
      { name: 'Stage', type: 'select' },
      { name: 'Owner', type: 'text' },
    ];
    expect(boardGroupSelection(props, [], undefined)).toEqual({
      names: ['Name', 'Stage', 'Owner'],
      groupBy: 'Stage',
    });
    expect(boardGroupSelection(props, [], 'Owner')).toEqual({
      names: ['Name', 'Stage', 'Owner'],
      groupBy: 'Owner',
    });
    expect(boardGroupSelection(props, [], 'Missing')).toEqual({
      names: ['Name', 'Stage', 'Owner'],
      groupBy: 'Stage',
    });
  });

  it('shows the title and up to four non-empty values of visible columns, never hidden ones', () => {
    const visible = [
      { name: 'Name', type: 'title' },
      { name: 'A', type: 'text' },
      { name: 'Empty', type: 'text' },
      { name: 'B', type: 'number' },
      { name: 'C', type: 'select' },
      { name: 'D', type: 'checkbox' },
      { name: 'E', type: 'text' },
    ];
    const item = boardCardItemForRow(
      row('r1', { Name: 'Card title', A: 'one', Empty: '', B: 2, C: 'three', D: false, E: 'five' }),
      visible,
      'Name',
    );
    expect(item.title).toBe('Card title');
    expect(item.values).toEqual([
      { column: 'A', text: 'one' },
      { column: 'B', text: '2' },
      { column: 'C', text: 'three', labels: [{ name: 'three', color: 'default' }] },
      { column: 'D', text: 'false' },
    ]);
  });
});
