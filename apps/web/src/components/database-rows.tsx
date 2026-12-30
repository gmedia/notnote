import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { formatRequestError } from '../api.js';
import { toggleAllRows, toggleRow } from '../bulk-rows.js';
import type { RowSelection } from '../bulk-rows.js';
import type { CellFailure, CellSaves, CellSavesState } from '../cell-saves.js';
import { emptyRowValues } from '../cell-value.js';
import type { ColumnChange } from '../column-edit.js';
import type { ColumnMoveDirection } from '../column-order.js';
import type { DatabaseClient, DatabasePropertyDto, DatabaseRowDto } from '../database-client.js';
import { useCellEdits } from '../use-cell-edits.js';
import type { RowsReload } from '../use-cell-edits.js';
import { CellSaveFailures } from './cell-save-failures.js';
import { DatabaseGrid } from './database-grid.js';

export interface DatabaseRowsProps {
  readonly client: Pick<DatabaseClient, 'addRow' | 'deleteRow'>;
  readonly dataSourceId: string;
  readonly rows: readonly DatabaseRowDto[];
  readonly columns: readonly DatabasePropertyDto[];
  readonly columnChange: ColumnChange | null;
  readonly saves: CellSaves;
  readonly savesState: CellSavesState;
  readonly selection: RowSelection;
  /** While `false`, only changes that were not saved are shown. */
  readonly visible: boolean;
  /** A column is being renamed or deleted, so no request may use its name. */
  readonly locked: boolean;
  readonly bulkRunning: boolean;
  readonly loading: boolean;
  readonly headsBusy: boolean;
  readonly reloadError: string | null;
  readonly onSelect: (update: (selection: RowSelection) => RowSelection) => void;
  readonly onMoveColumn: (name: string, direction: ColumnMoveDirection) => void;
  readonly onRunningChange: (running: boolean) => void;
  /** The result puts a new row at the end, unless other rows are shown by then. */
  readonly startAddingRow: () => (row: DatabaseRowDto) => boolean;
  readonly onAddError: (message: string) => void;
  readonly reloadAfterEdit: (isWanted: () => boolean) => Promise<RowsReload>;
  readonly reloadAfterDelete: () => Promise<void>;
}

/** The rows of one database. Mount it with a key per database, workspace and user. */
export function DatabaseRows(props: DatabaseRowsProps): ReactElement {
  const { client, dataSourceId, rows, columns, saves, savesState, selection, locked } = props;
  const { bulkRunning, onSelect, onRunningChange } = props;
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const mountedRef = useRef(true);
  const edits = useCellEdits({
    dataSourceId,
    rows,
    columns,
    columnChange: props.columnChange,
    saves,
    savesState,
    locked: locked || bulkRunning || deleting,
    loading: props.loading || adding,
    reloadRows: props.reloadAfterEdit,
  });
  const running = adding || deleting;
  const deleteRow = rows.find(({ id }) => id === deleteId);
  const rowsBusy = locked || bulkRunning || deleting;

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => void (mountedRef.current = false);
  }, []);

  useEffect(() => {
    onRunningChange(running);
    return () => onRunningChange(false);
  }, [running, onRunningChange]);

  const addRow = async (): Promise<void> => {
    if (adding || rowsBusy || !edits.mayOpen()) return;
    setAdding(true);
    const showRow = props.startAddingRow();
    try {
      const row = await client.addRow(dataSourceId, emptyRowValues(columns));
      if (!mountedRef.current) return;
      if (showRow(row)) edits.startNewRow(row);
      else edits.noteHiddenRow(row);
    } catch (err) {
      if (mountedRef.current) props.onAddError(formatRequestError(err));
    } finally {
      if (mountedRef.current) setAdding(false);
    }
  };

  const confirmDelete = async (rowId: string): Promise<void> => {
    if (rowsBusy) return;
    setDeleteError(null);
    setDeleting(true);
    try {
      await saves.whenIdle();
      if (!mountedRef.current) return;
      await client.deleteRow(dataSourceId, rowId);
      if (!mountedRef.current) return;
      edits.forgetRow(rowId);
      await props.reloadAfterDelete();
      if (!mountedRef.current) return;
      setDeleteId(null);
      setFocusRequest((count) => count + 1);
    } catch (err) {
      if (mountedRef.current) setDeleteError(formatRequestError(err));
    } finally {
      if (mountedRef.current) setDeleting(false);
    }
  };

  const rowOf = ({
    dataSourceId: source,
    rowId,
    column,
  }: CellFailure): DatabaseRowDto | undefined =>
    source === dataSourceId && props.visible && columns.some(({ name }) => name === column)
      ? rows.find(({ id }) => id === rowId)
      : undefined;
  const editAgain = (failure: CellFailure): void => {
    const row = rowOf(failure);
    if (row === undefined || rowsBusy || !edits.mayOpen()) return;
    edits.open(row, failure.column, failure.draft);
    saves.dismiss(failure.id);
  };
  const failures = (
    <CellSaveFailures
      failures={savesState.failures}
      canEdit={(failure) => rowOf(failure) !== undefined}
      onEdit={editAgain}
      onDismiss={(id) => saves.dismiss(id)}
    />
  );
  const error = deleteError ?? props.reloadError;

  return (
    <>
      {failures}
      {props.visible ? (
        <>
          <DatabaseGrid
            rows={rows}
            columns={columns}
            edits={edits}
            selection={selection}
            locked={rowsBusy}
            headsBusy={props.headsBusy}
            selectionDisabled={bulkRunning}
            deleteDisabled={rowsBusy}
            focusRequest={focusRequest}
            onToggleAll={() => onSelect((prev) => toggleAllRows(rows, prev))}
            onToggleRow={(rowId) => onSelect((prev) => toggleRow(prev, rowId))}
            onDeleteRow={(rowId) => {
              setDeleteError(null);
              setDeleteId(rowId);
            }}
            onMoveColumn={props.onMoveColumn}
          />
          <button
            type="button"
            disabled={rowsBusy}
            aria-disabled={adding}
            onClick={() => void addRow()}
          >
            New
          </button>
          <div role="status" data-testid="hidden-rows-notice">
            {edits.notice}
          </div>
          {error !== null ? (
            <div role="alert" data-testid="row-mutation-error">
              {error}
            </div>
          ) : null}
          {deleteRow !== undefined ? (
            <div role="region" aria-label="Confirm delete row" data-testid="delete-confirm-bar">
              <span>Delete row {deleteRow.id}?</span>
              <button
                type="button"
                data-testid="confirm-delete-row"
                disabled={rowsBusy}
                onClick={() => void confirmDelete(deleteRow.id)}
              >
                Confirm delete row
              </button>
              <button
                type="button"
                data-testid="cancel-delete-row"
                onClick={() => {
                  setDeleteId(null);
                  setDeleteError(null);
                }}
              >
                Cancel
              </button>
            </div>
          ) : null}
        </>
      ) : null}
    </>
  );
}
