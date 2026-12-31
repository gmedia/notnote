import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../src/api.js';
import { CellSaves, showNewerValues } from '../src/cell-saves.js';
import type { CellSavesState } from '../src/cell-saves.js';
import { boardNewRowValues, planBoardColumnMove, planBoardTitleSave } from '../src/board-moves.js';
import { UNGROUPED_COLUMN_KEY, buildBoardColumns } from '../src/board-model.js';
import type { BoardRowLike } from '../src/board-model.js';
import type { DatabaseRowDto, RowValues } from '../src/database-client.js';

type SaveGate = ReturnType<typeof deferred<DatabaseRowDto>>;

function deferred<T>() {
  let resolve: (value: T | PromiseLike<T>) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function gateAt(gates: readonly SaveGate[], index: number): SaveGate {
  const gate = gates[index];
  if (gate === undefined) throw new Error(`Missing save gate ${index}`);
  return gate;
}

async function tick(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

function makeRow(id: string, title: string, stage: string | null): DatabaseRowDto {
  return {
    id,
    pageId: `page-${id}`,
    values: stage === null ? { Name: title } : { Name: title, Stage: stage },
  };
}

function mustMove(row: BoardRowLike, targetKey: string) {
  const change = planMove(row, targetKey);
  if (change === null) throw new Error('Expected a move to be planned');
  return change;
}

function planMove(row: BoardRowLike, targetKey: string) {
  return planBoardColumnMove({
    dataSourceId: 'ds-1',
    row,
    groupBy: 'Stage',
    groupType: 'select',
    targetKey,
    rowLabel: String(row.values['Name'] ?? row.id),
  });
}

function shownIn(
  rows: readonly DatabaseRowDto[],
  values: CellSavesState['values'],
  stage: string | null,
): string[] {
  const shown = showNewerValues(rows, values);
  const key = stage === null ? UNGROUPED_COLUMN_KEY : `v:${stage}`;
  const columns = buildBoardColumns(shown, 'Stage', { optionNames: ['Todo', 'Doing', 'Done'] });
  return columns.find((column) => column.key === key)?.rows.map((row) => row.id) ?? [];
}

describe('planBoardColumnMove', () => {
  it('plans a save with the target label and returns null for a move to the same column', () => {
    const row = makeRow('r1', 'Task A', 'Todo');
    const move = planMove(row, 'v:Done');
    expect(move).not.toBeNull();
    expect(move?.value).toBe('Done');
    expect(move?.column).toBe('Stage');
    expect(move?.rowLabel).toBe('Task A');
    expect(planMove(row, 'v:Todo')).toBeNull();
  });

  it('clears a select value with null when moving to No value', () => {
    const move = planMove(makeRow('r1', 'Task A', 'Todo'), UNGROUPED_COLUMN_KEY);
    expect(move?.value).toBeNull();
    expect(planMove(makeRow('r2', 'Empty', null), UNGROUPED_COLUMN_KEY)).toBeNull();
  });
});

describe('board move model with CellSaves rollback and quick moves', () => {
  it('moves at once and rolls back to the source column with a reason when saving fails', async () => {
    const base = [makeRow('r1', 'Task A', 'Todo')];
    const firstRow = base[0];
    if (firstRow === undefined) throw new Error('Missing row');
    const gates: SaveGate[] = [];
    const sent: Array<{ rowId: string; values: RowValues }> = [];
    let released = false;
    const saves = new CellSaves(async (_ds, rowId, values) => {
      sent.push({ rowId, values });
      if (released) return makeRow(rowId, 'Task A', 'Done');
      const gate = deferred<DatabaseRowDto>();
      gates.push(gate);
      return gate.promise;
    });

    try {
      saves.save(mustMove(firstRow, 'v:Doing'));
      expect(shownIn(base, saves.getState().values, 'Doing')).toEqual(['r1']);
      expect(shownIn(base, saves.getState().values, 'Todo')).toEqual([]);

      await tick();
      expect(sent).toEqual([{ rowId: 'r1', values: { Stage: 'Doing' } }]);
      gateAt(gates, 0).reject(new ApiClientError('Status value refused', 400, 'invalid_value'));
      await saves.whenIdle();

      expect(shownIn(base, saves.getState().values, 'Todo')).toEqual(['r1']);
      expect(shownIn(base, saves.getState().values, 'Doing')).toEqual([]);
      expect(saves.getState().failures).toHaveLength(1);
      expect(saves.getState().failures[0]?.reason).toContain('Status value refused');
    } finally {
      released = true;
      for (const gate of gates) gate.resolve(makeRow('r1', 'Task A', 'Done'));
      await saves.whenIdle();
    }
  });

  it('ends several quick moves in the last column and sends one row writes in order', async () => {
    const base = [makeRow('r1', 'Task A', 'Todo')];
    const firstRow = base[0];
    if (firstRow === undefined) throw new Error('Missing row');
    const serverStore = new Map<string, RowValues>([['r1', { Name: 'Task A', Stage: 'Todo' }]]);
    const gates: SaveGate[] = [];
    const sent: RowValues[] = [];
    let released = false;
    const saves = new CellSaves(async (_ds, rowId, values) => {
      sent.push(values);
      if (released) return makeRow(rowId, 'Task A', 'Done');
      const gate = deferred<DatabaseRowDto>();
      gates.push(gate);
      return gate.promise.then((row) => {
        serverStore.set(rowId, { ...values });
        return row;
      });
    });

    try {
      saves.save(mustMove(firstRow, 'v:Doing'));
      saves.save(mustMove(makeRow('r1', 'Task A', 'Doing'), 'v:Done'));
      expect(shownIn(base, saves.getState().values, 'Done')).toEqual(['r1']);

      await tick();
      expect(sent).toEqual([{ Stage: 'Doing' }]);
      gateAt(gates, 0).resolve(makeRow('r1', 'Task A', 'Doing'));
      await tick();
      expect(sent).toEqual([{ Stage: 'Doing' }, { Stage: 'Done' }]);
      expect(shownIn(base, saves.getState().values, 'Done')).toEqual(['r1']);

      gateAt(gates, 1).resolve(makeRow('r1', 'Task A', 'Done'));
      await saves.whenIdle();
      expect(serverStore.get('r1')?.['Stage']).toBe('Done');
      expect(saves.getState().failures).toEqual([]);
      expect(shownIn(base, saves.getState().values, 'Done')).toEqual(['r1']);
    } finally {
      released = true;
      for (const gate of gates) gate.resolve(makeRow('r1', 'Task A', 'Done'));
      await saves.whenIdle();
    }
  });

  it('keeps the newer target when an earlier save fails and last saved value when last fails', async () => {
    const base = [makeRow('r1', 'Task A', 'Todo')];
    const firstRow = base[0];
    if (firstRow === undefined) throw new Error('Missing row');
    const gates: SaveGate[] = [];
    let released = false;
    const saves = new CellSaves(async () => {
      if (released) return makeRow('r1', 'Task A', 'Done');
      const gate = deferred<DatabaseRowDto>();
      gates.push(gate);
      return gate.promise;
    });

    try {
      saves.save(mustMove(firstRow, 'v:Doing'));
      saves.save(mustMove(makeRow('r1', 'Task A', 'Doing'), 'v:Done'));
      await tick();
      gateAt(gates, 0).reject(new ApiClientError('First refused', 500, 'internal'));
      await tick();
      gateAt(gates, 1).resolve(makeRow('r1', 'Task A', 'Done'));
      await saves.whenIdle();
      expect(shownIn(base, saves.getState().values, 'Done')).toEqual(['r1']);
      expect(saves.getState().failures).toEqual([]);

      saves.save(mustMove(makeRow('r1', 'Task A', 'Done'), 'v:Todo'));
      saves.save(mustMove(makeRow('r1', 'Task A', 'Todo'), 'v:Doing'));
      await tick();
      expect(gates).toHaveLength(3);
      gateAt(gates, 2).resolve(makeRow('r1', 'Task A', 'Todo'));
      await tick();
      expect(gates).toHaveLength(4);
      gateAt(gates, 3).reject(new ApiClientError('Second refused', 503, 'unavailable'));
      await saves.whenIdle();
      expect(shownIn(base, saves.getState().values, 'Todo')).toEqual(['r1']);
      expect(shownIn(base, saves.getState().values, 'Doing')).toEqual([]);
      expect(saves.getState().failures[0]?.reason).toContain('Second refused');
    } finally {
      released = true;
      for (const gate of gates) gate.resolve(makeRow('r1', 'Task A', 'Done'));
      await saves.whenIdle();
    }
  });
});

describe('planBoardTitleSave and boardNewRowValues', () => {
  it('plans a non-empty title change and rejects an over-long title with a message', () => {
    const ok = planBoardTitleSave({
      dataSourceId: 'ds-1',
      rowId: 'r1',
      titleName: 'Name',
      draftText: 'Fresh card',
      storedTitle: undefined,
      rowLabel: 'r1',
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.change?.value).toBe('Fresh card');

    const same = planBoardTitleSave({
      dataSourceId: 'ds-1',
      rowId: 'r1',
      titleName: 'Name',
      draftText: '',
      storedTitle: undefined,
      rowLabel: 'r1',
    });
    expect(same).toEqual({ ok: true, change: null });

    const tooLong = planBoardTitleSave({
      dataSourceId: 'ds-1',
      rowId: 'r1',
      titleName: 'Name',
      draftText: 'x'.repeat(501),
      storedTitle: undefined,
      rowLabel: 'r1',
    });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.message).toContain('500');
  });

  it('builds New row values with the column value and checkbox defaults', () => {
    const columns = [
      { name: 'Done', type: 'checkbox' },
      { name: 'Name', type: 'title' },
    ];
    expect(boardNewRowValues(columns, 'Stage', 'select', 'v:Todo')).toEqual({
      Done: false,
      Stage: 'Todo',
    });
    expect(boardNewRowValues(columns, 'Stage', 'select', UNGROUPED_COLUMN_KEY)).toEqual({
      Done: false,
    });
  });

  it('builds numeric values for New in a numeric group column', () => {
    const columns = [
      { name: 'Score', type: 'number' },
      { name: 'Name', type: 'title' },
    ];
    const values = boardNewRowValues(columns, 'Score', 'number', 'v:2');
    expect(values).toEqual({ Score: 2 });
    expect(typeof values['Score']).toBe('number');
    expect(boardNewRowValues(columns, 'Score', 'number', UNGROUPED_COLUMN_KEY)).toEqual({});
  });
});

describe('numeric group moves with CellSaves', () => {
  function numericRow(id: string, score: number | null): DatabaseRowDto {
    return {
      id,
      pageId: `page-${id}`,
      values: score === null ? { Name: id } : { Name: id, Score: score },
    };
  }

  it('sends numbers (not label strings) for numeric moves and rolls back to the numeric column', async () => {
    const row = numericRow('r1', 2);
    const same = planBoardColumnMove({
      dataSourceId: 'ds-1',
      row,
      groupBy: 'Score',
      groupType: 'number',
      targetKey: 'v:2',
      rowLabel: 'r1',
    });
    expect(same).toBeNull();

    const change = planBoardColumnMove({
      dataSourceId: 'ds-1',
      row,
      groupBy: 'Score',
      groupType: 'number',
      targetKey: 'v:10',
      rowLabel: 'r1',
    });
    expect(change).not.toBeNull();
    expect(change?.value).toBe(10);
    expect(typeof change?.value).toBe('number');

    const sentValues: RowValues[] = [];
    let refuse = true;
    const saves = new CellSaves(async (_ds, _rowId, values) => {
      sentValues.push(values);
      if (refuse) throw new ApiClientError('Number refused', 400, 'invalid_value');
      return numericRow('r1', Number(values['Score']));
    });
    const base = [row];
    try {
      if (change !== null) saves.save(change);
      const optimistic = showNewerValues(base, saves.getState().values);
      expect(
        buildBoardColumns(optimistic, 'Score').find((c) => c.key === 'v:10')?.rows,
      ).toHaveLength(1);
      await saves.whenIdle();
      expect(sentValues).toEqual([{ Score: 10 }]);
      expect(sentValues[0]?.['Score']).toBeTypeOf('number');
      const rolledBack = showNewerValues(base, saves.getState().values);
      expect(
        buildBoardColumns(rolledBack, 'Score').find((c) => c.key === 'v:2')?.rows,
      ).toHaveLength(1);
      expect(saves.getState().failures[0]?.reason).toContain('Number refused');
    } finally {
      refuse = false;
      await saves.whenIdle();
    }
  });
});
