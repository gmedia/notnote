import { describe, expect, it } from 'vitest';
import { groupRowsForBoard, pickBoardGroupProperty } from '../src/board-model.js';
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
