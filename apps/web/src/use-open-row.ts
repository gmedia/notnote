import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { formatRequestError } from './api.js';
import { columnStop } from './cell-grid.js';
import { savesOf, showNewerValues, valuesForOrigin } from './cell-saves.js';
import type { CellSaves, CellSavesState } from './cell-saves.js';
import type { ColumnChange } from './column-edit.js';
import type { DatabaseClient, DatabasePropertyDto, DatabaseRowDto } from './database-client.js';
import { isRowGone } from './open-row-model.js';
import { useCellEdits } from './use-cell-edits.js';

export interface OpenRowOptions {
  readonly client: Pick<DatabaseClient, 'getRow' | 'listDatabases' | 'listRowsPage'>;
  readonly dataSourceId: string;
  /** The row as it was when it was opened. */
  readonly opened: DatabaseRowDto;
  /** The rows of the table with their newest values. The open row can be missing. */
  readonly rows: readonly DatabaseRowDto[];
  readonly columns: readonly DatabasePropertyDto[];
  readonly columnChange: ColumnChange | null;
  readonly saves: CellSaves;
  readonly savesState: CellSavesState;
  readonly locked: boolean;
  readonly onChanged?: (row: DatabaseRowDto) => void;
  readonly saveOrigin?: string;
  /** The row was deleted, or the user may no longer read it. */
  readonly onGone: () => void;
}

/**
 * One row outside of the table, with the same saves as the table. It stays when a filter hides the
 * row from the table: then this hook keeps the row itself.
 */
export function useOpenRow(options: OpenRowOptions) {
  const { client, dataSourceId, opened, rows, columns, saves, savesState } = options;
  const { id } = opened;
  const [loaded, setLoaded] = useState(opened);
  const [failure, setFailure] = useState<{ readonly id: string; readonly reason: string } | null>(
    null,
  );
  const [attempt, setAttempt] = useState(0);
  const keptRef = useRef(opened);
  const listed = rows.find((item) => item.id === id);
  const isListed = listed !== undefined;
  const { running } = savesOf(savesState, dataSourceId);
  if (keptRef.current.id !== id) keptRef.current = opened;
  const newerValues =
    options.saveOrigin === undefined
      ? savesState.values
      : valuesForOrigin(savesState, options.saveOrigin);
  const row = useMemo(
    () => listed ?? showNewerValues([keptRef.current], newerValues)[0] ?? keptRef.current,
    [listed, newerValues, loaded, id],
  );
  const onGoneRef = useRef(options.onGone);
  onGoneRef.current = options.onGone;

  // While a save runs, `row` holds a value that is taken back if the save fails.
  useLayoutEffect(() => {
    if (running === 0) keptRef.current = row;
  }, [row, running]);

  useEffect(() => {
    setFailure(null);
    if (isListed) return;
    let isCurrent = true;
    client.getRow(dataSourceId, id).then(
      (fresh) => {
        if (!isCurrent) return;
        keptRef.current = fresh;
        setLoaded(fresh);
      },
      (error: unknown) => {
        if (!isCurrent) return;
        if (isRowGone(error)) onGoneRef.current();
        // The row stays as it was shown last, and the user is told so.
        else setFailure({ id, reason: formatRequestError(error) });
      },
    );
    return () => void (isCurrent = false);
  }, [client, dataSourceId, id, isListed, columns, attempt]);

  const shownRows = useMemo(() => [row], [row]);
  const edits = useCellEdits({
    dataSourceId,
    rows: shownRows,
    columns,
    columnChange: options.columnChange,
    saves,
    savesState,
    locked: options.locked,
    // The table loads the rows again, not this row.
    loading: true,
    reloadRows: () => Promise.resolve({ status: 'superseded' }),
    ...(options.onChanged === undefined ? {} : { onChanged: options.onChanged }),
    ...(options.saveOrigin === undefined ? {} : { saveOrigin: options.saveOrigin }),
  });

  /** Saves an open cell. False means that its value is refused, so the cell stays open. */
  const leave = (): boolean => {
    if (edits.cell !== null && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    return edits.mayOpen();
  };

  /** Loads the row again. The button for it goes away, so the title takes the focus. */
  const retryLoad = (): void => {
    const title = columns.find(({ type }) => type === 'title');
    if (title !== undefined) {
      edits.focusRef.current = { rowId: id, stop: columnStop(title.name) };
    }
    setAttempt((count) => count + 1);
  };

  const loadError = failure?.id === id && !isListed ? failure.reason : null;
  return { row, edits, leave, loadError, retryLoad };
}

export type OpenRow = ReturnType<typeof useOpenRow>;
