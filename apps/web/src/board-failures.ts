import type { CellChange, CellFailure, CellSaves, CellSavesState } from './cell-saves.js';

type SaveTarget = Pick<CellChange, 'dataSourceId' | 'rowId' | 'column'>;

/**
 * Associates save failures with the board (`boardKey`) whose action started them, so a failure from
 * a previous database or view never appears on the current board even when it settles late. Each
 * queued operation carries its own origin token through `CellSaves` into its failure.
 */
export class BoardFailureScopes {
  noteSave<T extends SaveTarget>(cell: T, boardKey: string): T & { readonly origin: string } {
    return { ...cell, origin: boardKey };
  }

  forBoard(savesState: CellSavesState, boardKey: string, dataSourceId: string): CellFailure[] {
    return savesState.failures.filter(
      (failure) => failure.dataSourceId === dataSourceId && failure.origin === boardKey,
    );
  }
}

export function tableSaveOrigin(dataSourceId: string): string {
  return JSON.stringify(['table', dataSourceId]);
}

const scopesBySaves = new WeakMap<CellSaves, BoardFailureScopes>();

export function boardFailureScopesFor(saves: CellSaves): BoardFailureScopes {
  let scopes = scopesBySaves.get(saves);
  if (scopes === undefined) {
    scopes = new BoardFailureScopes();
    scopesBySaves.set(saves, scopes);
  }
  return scopes;
}
