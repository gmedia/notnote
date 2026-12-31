import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../src/api.js';
import {
  BoardFailureScopes,
  boardFailureScopesFor,
  tableSaveOrigin,
} from '../src/board-failures.js';
import { CellSaves } from '../src/cell-saves.js';
import type { CellChange } from '../src/cell-saves.js';
import type { DatabaseRowDto } from '../src/database-client.js';

function change(dataSourceId: string, rowId: string, column = 'Stage'): CellChange {
  return {
    dataSourceId,
    rowId,
    rowLabel: rowId,
    column,
    value: 'Doing',
    draft: { text: '', labels: ['Doing'] },
  };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const savedRow: DatabaseRowDto = { id: 'r1', pageId: 'p1', values: { Stage: 'Doing' } };

describe('BoardFailureScopes', () => {
  it('attributes a late failed PATCH to the board that started it, not the board shown when it fails', async () => {
    const gate = deferred<DatabaseRowDto>();
    const saves = new CellSaves(() => gate.promise);
    const scopes = new BoardFailureScopes();
    const move = change('ds-1', 'r1');

    saves.save(scopes.noteSave(move, 'board-a'));
    expect(scopes.forBoard(saves.getState(), 'board-a', 'ds-1')).toHaveLength(0);

    gate.reject(new ApiClientError('Late refusal', 503, 'unavailable'));
    await saves.whenIdle();

    expect(scopes.forBoard(saves.getState(), 'board-b', 'ds-1')).toEqual([]);
    expect(scopes.forBoard(saves.getState(), 'board-a', 'ds-1')).toHaveLength(1);
  });

  it('scopes failures by dataSourceId as well as boardKey and never shows unknown origins', async () => {
    const saves = new CellSaves(async () => savedRow);
    const scopes = new BoardFailureScopes();
    const target = change('ds-other', 'r9');
    saves.report(
      scopes.noteSave({ ...target, draft: { text: 'typed', labels: [] } }, 'board-a'),
      'Other database refusal',
    );
    expect(scopes.forBoard(saves.getState(), 'board-a', 'ds-1')).toEqual([]);
    const onOther = scopes.forBoard(saves.getState(), 'board-a', 'ds-other');
    expect(onOther).toHaveLength(1);
    expect(onOther[0]?.reason).toBe('Other database refusal');

    saves.report(change('ds-other', 'r10'), 'Unknown origin refusal');
    const stillKnown = scopes.forBoard(saves.getState(), 'board-a', 'ds-other');
    expect(stillKnown).toHaveLength(1);
    expect(stillKnown[0]?.id).toBe(onOther[0]?.id);
  });

  it('does not hide failures on the current board and clears them once dismissed', async () => {
    const saves = new CellSaves(async () => {
      throw new ApiClientError('Current refusal', 400, 'invalid_value');
    });
    const scopes = new BoardFailureScopes();
    const first = change('ds-1', 'r1');
    saves.save(scopes.noteSave(first, 'board-a'));
    await saves.whenIdle();

    const visible = scopes.forBoard(saves.getState(), 'board-a', 'ds-1');
    expect(visible).toHaveLength(1);
    expect(visible[0]?.reason).toContain('Current refusal');

    const reported = { ...change('ds-1', 'r2'), draft: { text: 'lost words', labels: [] } };
    saves.report(scopes.noteSave(reported, 'board-a'), 'Too long');
    const withReport = scopes.forBoard(saves.getState(), 'board-a', 'ds-1');
    expect(withReport).toHaveLength(2);

    saves.report(change('ds-1', 'r3'), 'Unrecorded report');
    expect(scopes.forBoard(saves.getState(), 'board-a', 'ds-1')).toHaveLength(2);

    for (const failure of saves.getState().failures) saves.dismiss(failure.id);
    expect(scopes.forBoard(saves.getState(), 'board-a', 'ds-1')).toEqual([]);

    const next = change('ds-1', 'r1');
    saves.save(scopes.noteSave(next, 'board-b'));
    await saves.whenIdle();
    expect(scopes.forBoard(saves.getState(), 'board-a', 'ds-1')).toHaveLength(0);
    expect(scopes.forBoard(saves.getState(), 'board-b', 'ds-1')).toHaveLength(1);
  });

  it('never attributes an unrecorded later save on the same cell to the current or previous board', async () => {
    let fail = false;
    const saves = new CellSaves(async () => {
      if (fail) throw new ApiClientError('Refused', 400, 'invalid_value');
      return savedRow;
    });
    const scopes = new BoardFailureScopes();
    const cell = change('ds-1', 'r1');
    saves.save(scopes.noteSave(cell, 'board-a'));
    await saves.whenIdle();
    expect(scopes.forBoard(saves.getState(), 'board-b', 'ds-1')).toEqual([]);

    fail = true;
    saves.save(cell);
    await saves.whenIdle();
    expect(saves.getState().failures).toHaveLength(1);
    expect(scopes.forBoard(saves.getState(), 'board-b', 'ds-1')).toEqual([]);
    expect(scopes.forBoard(saves.getState(), 'board-a', 'ds-1')).toEqual([]);
  });

  it('keeps the origin of each queued operation on the same cell when boards switch', async () => {
    const gates: Array<ReturnType<typeof deferred<DatabaseRowDto>>> = [];
    const saves = new CellSaves(() => {
      const gate = deferred<DatabaseRowDto>();
      gates.push(gate);
      return gate.promise;
    });
    const scopes = new BoardFailureScopes();
    const waitForGates = async (count: number): Promise<void> => {
      for (let i = 0; i < 20 && gates.length < count; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    };
    const first = change('ds-1', 'r1');
    const second = change('ds-1', 'r1');
    saves.save(scopes.noteSave(first, 'board-a'));
    saves.save(scopes.noteSave(second, 'board-b'));
    await waitForGates(1);
    gates[0]?.reject(new ApiClientError('Refused on A', 503, 'unavailable'));
    await waitForGates(2);
    gates[1]?.reject(new ApiClientError('Refused on B', 503, 'unavailable'));
    await saves.whenIdle();
    expect(saves.getState().failures).toHaveLength(1);
    expect(scopes.forBoard(saves.getState(), 'board-a', 'ds-1')).toEqual([]);
    expect(scopes.forBoard(saves.getState(), 'board-b', 'ds-1')).toHaveLength(1);

    const lateA = { ...change('ds-1', 'r1'), draft: { text: 'typed on A', labels: [] } };
    const lateB = { ...change('ds-1', 'r1'), draft: { text: 'typed on B', labels: [] } };
    saves.report(scopes.noteSave(lateA, 'board-a'), 'Late A');
    saves.report(scopes.noteSave(lateB, 'board-b'), 'Late B');
    expect(
      scopes.forBoard(saves.getState(), 'board-a', 'ds-1').map((failure) => failure.reason),
    ).toEqual(['Late A']);
    expect(
      scopes.forBoard(saves.getState(), 'board-b', 'ds-1').map((failure) => failure.reason),
    ).toEqual(['Refused on B', 'Late B']);
  });

  it('keeps table-originated failures off boards even when they settle after a board switch', async () => {
    const gate = deferred<DatabaseRowDto>();
    const saves = new CellSaves(() => gate.promise);
    const scopes = boardFailureScopesFor(saves);
    expect(boardFailureScopesFor(saves)).toBe(scopes);
    expect(boardFailureScopesFor(new CellSaves(async () => savedRow))).not.toBe(scopes);

    const cell = change('ds-1', 'r1');
    saves.save(scopes.noteSave(cell, tableSaveOrigin('ds-1')));

    gate.reject(new ApiClientError('Table save refused late', 503, 'unavailable'));
    await saves.whenIdle();

    expect(saves.getState().failures).toHaveLength(1);
    expect(boardFailureScopesFor(saves).forBoard(saves.getState(), 'board-b', 'ds-1')).toEqual([]);
    expect(boardFailureScopesFor(saves).forBoard(saves.getState(), 'board-a', 'ds-1')).toEqual([]);
  });
});
