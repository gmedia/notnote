import { useEffect, useState } from 'react';
import { formatRequestError } from './api.js';
import type { DatabaseClient, DatabaseRowDto } from './database-client.js';
import type { BoardStatus } from './components/database-board.js';

type BoardData = {
  scope: string;
  rows: readonly DatabaseRowDto[];
  status: BoardStatus;
  error: string | null;
};

/** Loads and keeps board cards for the open database, never showing a previous scope's rows. */
export function useBoardRows(
  active: boolean,
  selectedDs: string,
  scopeKey: string,
  listDatabasesLoading: boolean,
  refreshSeq: number,
  client: Pick<DatabaseClient, 'listRows'>,
) {
  const [boardData, setBoardData] = useState<BoardData>({
    scope: '',
    rows: [],
    status: 'ready',
    error: null,
  });

  useEffect(() => {
    if (!active) return;
    if (selectedDs === '') {
      setBoardData({ scope: scopeKey, rows: [], status: 'ready', error: null });
      return;
    }
    let cancelled = false;
    setBoardData({ scope: scopeKey, rows: [], status: 'loading', error: null });
    const loadBoard = async () => {
      try {
        const loaded = await client.listRows(selectedDs);
        if (cancelled) return;
        setBoardData({ scope: scopeKey, rows: loaded, status: 'ready', error: null });
      } catch (err) {
        if (cancelled) return;
        setBoardData({
          scope: scopeKey,
          rows: [],
          status: 'error',
          error: formatRequestError(err),
        });
      }
    };
    void loadBoard();
    return () => {
      cancelled = true;
    };
  }, [active, selectedDs, scopeKey, refreshSeq, client]);

  const boardScopeMatches = boardData.scope === scopeKey;
  const boardRows = boardScopeMatches ? boardData.rows : [];
  const boardStatus =
    selectedDs === ''
      ? listDatabasesLoading
        ? 'loading'
        : 'ready'
      : boardScopeMatches
        ? boardData.status
        : 'loading';
  const boardError = boardScopeMatches ? boardData.error : null;
  return { boardRows, boardStatus, boardError };
}
