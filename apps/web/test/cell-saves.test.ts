import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../src/api.js';
import { CellSaves, savesOf, showNewerValues, valuesForOrigin } from '../src/cell-saves.js';
import type { CellChange } from '../src/cell-saves.js';

const ROWS = [
  { id: 'r1', pageId: 'p1', values: { Name: 'One', Score: 1 } },
  { id: 'r2', pageId: 'p2', values: { Name: 'Two', Score: 2 } },
];

function setUp() {
  const sent: { rowId: string; values: unknown; answer: (error?: unknown) => void }[] = [];
  const saves = new CellSaves(
    (_dataSourceId, rowId, values) =>
      new Promise<void>((resolve, reject) => {
        const answer = (error?: unknown): void => (error === undefined ? resolve() : reject(error));
        sent.push({ rowId, values, answer });
      }),
  );
  const change = (value: unknown, more: Partial<CellChange> = {}): CellChange => ({
    dataSourceId: 'ds',
    rowId: 'r1',
    rowLabel: 'One',
    column: 'Score',
    value,
    draft: { text: String(value), labels: [] },
    ...more,
  });
  const shown = (row = 0) => showNewerValues(ROWS, saves.getState().values)[row]?.values;
  const answer = async (index: number, error?: unknown): Promise<void> => {
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(index));
    sent[index]?.answer(error);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { saves, sent, change, shown, answer };
}

const down = new ApiClientError('Down', 503, 'unavailable');

describe('CellSaves', () => {
  it('shows a value at once and leaves other rows as they are', async () => {
    const { saves, sent, change, shown, answer } = setUp();
    saves.save(change(5));
    expect(shown()).toEqual({ Name: 'One', Score: 5 });
    expect(showNewerValues(ROWS, saves.getState().values)[1]).toBe(ROWS[1]);
    await answer(0);
    expect(sent).toMatchObject([{ rowId: 'r1', values: { Score: 5 } }]);
    expect(shown()).toEqual({ Name: 'One', Score: 5 });
    expect(savesOf(saves.getState(), 'ds')).toEqual({ running: 0, settled: 1 });
  });

  it('sends the changes of a row in order, and other rows do not wait', async () => {
    const { saves, sent, change, shown, answer } = setUp();
    saves.save(change(5));
    saves.save(change(6));
    saves.save(change('New', { column: 'Name' }));
    saves.save(change(9, { rowId: 'r2' }));
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map(({ rowId, values }) => [rowId, values])).toEqual([
      ['r1', { Score: 5 }],
      ['r2', { Score: 9 }],
    ]);
    expect(shown()).toEqual({ Name: 'New', Score: 6 });
    await answer(0);
    expect(shown()).toEqual({ Name: 'New', Score: 6 });
    await answer(2);
    await answer(3);
    await answer(1);
    expect(sent.slice(2).map(({ values }) => values)).toEqual([{ Score: 6 }, { Name: 'New' }]);
    expect(savesOf(saves.getState(), 'ds')).toEqual({ running: 0, settled: 4 });
  });

  it('shows the old value after a failure and keeps the typed text', async () => {
    const { saves, change, shown, answer } = setUp();
    saves.save(change(5));
    await answer(0, down);
    expect(shown()).toEqual({ Name: 'One', Score: 1 });
    const [failure] = saves.getState().failures;
    expect(failure).toMatchObject({ rowLabel: 'One', column: 'Score', reason: 'Down' });
    expect(failure?.draft.text).toBe('5');
    saves.save(change(7));
    expect(saves.getState().failures).toEqual([]);
  });

  it('goes back to the last saved value and reports only the newest change', async () => {
    const { saves, change, shown, answer } = setUp();
    saves.save(change(5));
    await answer(0);
    saves.save(change(6));
    saves.save(change(7));
    await answer(1, down);
    expect(shown()).toMatchObject({ Score: 7 });
    expect(saves.getState().failures).toEqual([]);
    await answer(2, down);
    expect(shown()).toMatchObject({ Score: 5 });
    expect(saves.getState().failures.map(({ draft }) => draft.text)).toEqual(['7']);
  });

  it('removes a value with null, also in a column with a special name', () => {
    const { saves, change, shown } = setUp();
    saves.save(change(null));
    expect(shown()).toEqual({ Name: 'One' });
    saves.save(change('x', { column: 'toString' }));
    expect(Object.keys(shown() ?? {})).toEqual(['Name', 'toString']);
  });

  it('drops only values that a load of the same database must contain', async () => {
    const { saves, change, shown, answer } = setUp();
    saves.save(change(5));
    await answer(0);
    const early = saves.startLoad('ds');
    saves.save(change('New', { column: 'Name' }));
    await answer(1);
    saves.startLoad('other')();
    expect(shown()).toEqual({ Name: 'New', Score: 5 });
    early();
    expect(shown()).toEqual({ Name: 'New', Score: 1 });
    saves.startLoad('ds')();
    expect(saves.getState().values.size).toBe(0);
  });

  it('follows a renamed column', async () => {
    const { saves, change, shown, answer } = setUp();
    saves.save(change(5));
    await answer(0);
    saves.save(change(6, { rowId: 'r2' }));
    await answer(1, down);
    await saves.whenIdle();
    saves.changeColumn('ds', { from: 'Score', to: 'Points' });
    expect(shown()).toMatchObject({ Points: 5 });
    expect(saves.getState().failures).toMatchObject([{ rowId: 'r2', column: 'Points' }]);
    saves.changeColumn('ds', { from: 'Points', to: null });
    expect(saves.getState().values.size).toBe(0);
  });

  it('follows option renames and removals in newer values', async () => {
    const { saves, change, shown, answer } = setUp();
    saves.save(change('Todo', { column: 'Stage', draft: { text: '', labels: ['Todo'] } }));
    await answer(0);
    saves.save(
      change(['Todo', 'Done'], {
        rowId: 'r2',
        column: 'Stage',
        draft: { text: '', labels: ['Todo', 'Done'] },
      }),
    );
    await answer(1);
    saves.changeOptions('ds', {
      propertyName: 'Stage',
      renames: [{ from: 'Todo', to: 'Doing' }],
      removed: ['Done'],
    });
    expect(shown(0)).toMatchObject({ Name: 'One', Stage: 'Doing' });
    expect(shown(1)).toMatchObject({ Name: 'Two', Stage: ['Doing'] });
  });

  it('keeps newer values scoped to the origin that saved them', async () => {
    const { saves, change, answer } = setUp();
    saves.save(change(5, { origin: 'board-a' }));
    await answer(0);
    saves.save(change(7, { origin: 'board-b' }));
    const state = saves.getState();
    expect(showNewerValues(ROWS, valuesForOrigin(state, 'board-a'))[0]?.values).toEqual({
      Name: 'One',
      Score: 5,
    });
    expect(showNewerValues(ROWS, valuesForOrigin(state, 'board-b'))[0]?.values).toEqual({
      Name: 'One',
      Score: 7,
    });
    expect(showNewerValues(ROWS, state.values)[0]?.values).toEqual({ Name: 'One', Score: 7 });
    expect(valuesForOrigin(state, 'other').size).toBe(0);
    await answer(1, down);
    expect(showNewerValues(ROWS, valuesForOrigin(saves.getState(), 'board-a'))[0]?.values).toEqual({
      Name: 'One',
      Score: 5,
    });
    expect(valuesForOrigin(saves.getState(), 'board-b').size).toBe(0);
  });

  it('tells the app about lost text when nobody shows failures any more', async () => {
    const { saves, change, answer } = setUp();
    const onLost = vi.fn();
    saves.save(change(5));
    saves.close(onLost);
    await answer(0, down);
    saves.report(change('typed'), 'the table was closed');
    expect(onLost).toHaveBeenCalledTimes(2);
    expect(saves.getState().failures).toEqual([]);
  });
});
