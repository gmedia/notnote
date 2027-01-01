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

function changeOf(value: unknown, more: Partial<CellChange> = {}): CellChange {
  return {
    dataSourceId: 'ds',
    rowId: 'r1',
    rowLabel: 'One',
    column: 'Score',
    value,
    draft: { text: String(value), labels: [] },
    ...more,
  };
}

function rowWith(values: Record<string, unknown>) {
  return [{ id: 'r1', pageId: 'p1', values }];
}

function deferredSaves() {
  let answer: (value: unknown) => void = () => {};
  let started: () => void = () => {};
  const requestStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const saves = new CellSaves(
    () =>
      new Promise<unknown>((resolve) => {
        answer = resolve;
        started();
      }),
  );
  return { saves, requestStarted, change: changeOf, answer: (value: unknown) => answer(value) };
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

  it('shows computed values from the saved row and keeps the edited cell', async () => {
    const saves = new CellSaves(async () => ({
      id: 'r1',
      pageId: 'p1',
      values: {
        Name: 'One',
        Score: 99,
        Total: { type: 'number', value: 10 },
      },
    }));
    saves.save({
      dataSourceId: 'ds',
      rowId: 'r1',
      rowLabel: 'One',
      column: 'Score',
      value: 5,
      draft: { text: '5', labels: [] },
    });
    await saves.whenIdle();
    expect(showNewerValues(ROWS, saves.getState().values)[0]?.values).toEqual({
      Name: 'One',
      Score: 5,
      Total: { type: 'number', value: 10 },
    });
  });

  it('does not overlay computed values from a save answered after a newer reload', async () => {
    const { saves, requestStarted, change, answer } = deferredSaves();
    saves.save(change(5));
    await requestStarted;
    saves.startLoad('ds')();
    answer({
      id: 'r1',
      pageId: 'p1',
      values: { Name: 'One', Score: 5, Total: { type: 'number', value: 99 } },
    });
    await saves.whenIdle();
    expect(showNewerValues(ROWS, saves.getState().values)[0]?.values).toEqual({
      Name: 'One',
      Score: 5,
    });
  });

  it('keeps newer values from a reload that began before the save was sent', async () => {
    const { saves, requestStarted, change, answer } = deferredSaves();
    const newerLinks = { items: [{ rowId: 'r9', title: 'Newer' }], hiddenCount: 0 };
    const reloaded = rowWith({
      Name: 'Newer title',
      Score: 1,
      Links: newerLinks,
      Total: { type: 'number', value: 99 },
    });
    const finishLoad = saves.startLoad('ds');
    saves.save(change(5));
    await requestStarted;
    finishLoad();
    answer({
      id: 'r1',
      pageId: 'p1',
      values: {
        Name: 'One',
        Score: 5,
        Links: { items: [{ rowId: 'r2', title: 'Two' }], hiddenCount: 0 },
        Total: { type: 'number', value: 10 },
      },
    });
    await saves.whenIdle();
    expect(showNewerValues(reloaded, saves.getState().values)[0]?.values).toEqual({
      Name: 'Newer title',
      Score: 5,
      Links: newerLinks,
      Total: { type: 'number', value: 99 },
    });
  });

  it('does not overlay computed values while a reload is still running', async () => {
    const { saves, requestStarted, change, answer } = deferredSaves();
    const finishLoad = saves.startLoad('ds');
    saves.save(change(5));
    await requestStarted;
    answer({
      id: 'r1',
      pageId: 'p1',
      values: { Name: 'One', Score: 5, Total: { type: 'number', value: 10 } },
    });
    await saves.whenIdle();
    finishLoad();
    expect(showNewerValues(ROWS, saves.getState().values)[0]?.values.Total).toBeUndefined();
  });

  it('clears a computed value that the save answer returns as null', async () => {
    const saves = new CellSaves(
      async () => ({ id: 'r1', pageId: 'p1', values: { Name: 'One', Score: 5, Average: null } }),
      (_dataSourceId, column) => column === 'Average',
    );
    saves.save(changeOf(5));
    await saves.whenIdle();
    const loaded = rowWith({ Name: 'One', Score: 1, Average: { type: 'number', value: 10 } });
    expect(showNewerValues(loaded, saves.getState().values)[0]?.values).toEqual({
      Name: 'One',
      Score: 5,
    });
  });

  it('waits for a pending save before starting a load so its fresh answer is kept', async () => {
    const { saves, requestStarted, change, answer } = deferredSaves();
    const links = [{ rowId: 'r2', title: 'Two' }];
    saves.save(
      change(['r2'], {
        column: 'Links',
        shown: { items: links, hiddenCount: 0 },
        draft: { text: '', labels: [], links },
      }),
    );
    await requestStarted;
    let loadReady = false;
    const pendingLoad = saves.startLoadAfterSaves('ds').then((finish) => {
      loadReady = true;
      return finish;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(loadReady).toBe(false);
    answer({
      id: 'r1',
      pageId: 'p1',
      values: {
        Name: 'One',
        Links: { items: links, hiddenCount: 0 },
        Total: { type: 'number', value: 30 },
      },
    });
    const finishLoad = await pendingLoad;
    expect(loadReady).toBe(true);
    expect(showNewerValues(ROWS, saves.getState().values)[0]?.values).toMatchObject({
      Links: { items: links, hiddenCount: 0 },
      Total: { type: 'number', value: 30 },
    });
    finishLoad();
    expect(showNewerValues(ROWS, saves.getState().values)[0]?.values).toEqual({
      Name: 'One',
      Score: 1,
    });
  });

  it('waits only for the saves of the database that is being loaded', async () => {
    const { saves, change, answer } = deferredSaves();
    saves.save(change(5));
    const otherLoad = await saves.startLoadAfterSaves('other');
    otherLoad();
    let ready = false;
    const sameLoad = saves.startLoadAfterSaves('ds').then((finish) => {
      ready = true;
      return finish;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ready).toBe(false);
    answer({ id: 'r1', pageId: 'p1', values: { Name: 'One', Score: 5 } });
    const finish = await sameLoad;
    expect(ready).toBe(true);
    finish();
  });

  it('shows a relation object while saving instead of its row IDs', async () => {
    const { saves, sent, change, shown, answer } = setUp();
    const links = [{ rowId: 'r2', title: 'Two' }];
    saves.save(
      change(['r2'], {
        column: 'Links',
        shown: { items: links, hiddenCount: 0 },
        draft: { text: '', labels: [], links },
      }),
    );
    expect(shown()).toEqual({
      Name: 'One',
      Score: 1,
      Links: { items: links, hiddenCount: 0 },
    });
    await answer(0);
    expect(sent[0]?.values).toEqual({ Links: ['r2'] });
    expect(shown()?.Links).toEqual({ items: links, hiddenCount: 0 });
  });

  it('takes the relation value from the saved row, including hidden links', async () => {
    const { saves, requestStarted, change, answer } = deferredSaves();
    const links = [{ rowId: 'r2', title: 'Two' }];
    saves.save(
      change(['r2'], {
        column: 'Links',
        shown: { items: links, hiddenCount: 2 },
        draft: { text: '', labels: [], links },
      }),
    );
    await requestStarted;
    answer({
      id: 'r1',
      pageId: 'p1',
      values: { Name: 'One', Links: { items: links, hiddenCount: 1 } },
    });
    await saves.whenIdle();
    expect(showNewerValues(ROWS, saves.getState().values)[0]?.values.Links).toEqual({
      items: links,
      hiddenCount: 1,
    });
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
