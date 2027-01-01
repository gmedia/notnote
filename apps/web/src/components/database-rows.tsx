import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { createPortal } from 'react-dom';
import { formatRequestError } from '../api.js';
import { ACTIONS_STOP, columnStop } from '../cell-grid.js';
import { toggleAllRows, toggleRow } from '../bulk-rows.js';
import type { RowSelection } from '../bulk-rows.js';
import type { CellFailure, CellSaves, CellSavesState } from '../cell-saves.js';
import { emptyRowValues } from '../cell-value.js';
import type { ColumnChange } from '../column-edit.js';
import { contentSaveOutbox } from '../content-save-outbox.js';
import type { DatabaseClient, DatabasePropertyDto, DatabaseRowDto } from '../database-client.js';
import { neighbourRows } from '../open-row-model.js';
import type { RowHost } from '../open-row-model.js';
import { useCellEdits } from '../use-cell-edits.js';
import type { RowsReload } from '../use-cell-edits.js';
import { CellSaveFailures } from './cell-save-failures.js';
import type { ColumnMenuActions } from './column-menu.js';
import { DatabaseGrid } from './database-grid.js';
import { DatabaseListLayout } from './database-list-layout.js';
import type { NamedColumn } from '../view-tabs-model.js';
import { RowPanel } from './row-panel.js';

export interface DatabaseRowsProps {
  readonly client: Pick<
    DatabaseClient,
    'addRow' | 'deleteRow' | 'getRow' | 'listDatabases' | 'listRowsPage'
  >;
  readonly onOpenRelatedRow: (targetDataSourceId: string, rowId: string) => Promise<string | null>;
  readonly workspaceId: string;
  readonly subject: string;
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
  readonly columnMenu: ColumnMenuActions;
  readonly onRunningChange: (running: boolean) => void;
  /** The result puts a new row at the end, unless other rows are shown by then. */
  readonly startAddingRow: () => (row: DatabaseRowDto) => boolean;
  readonly onAddError: (message: string) => void;
  readonly reloadAfterEdit: (isWanted: () => boolean) => Promise<RowsReload>;
  readonly reloadAfterDelete: () => Promise<void>;
  /** Without it, rows cannot be opened as pages. */
  readonly rowHost: RowHost | undefined;
  hiddenColumns?: readonly string[] | undefined;
  columnWidths?: Readonly<Record<string, number>> | undefined;
  onResizeColumn?: ((name: string, width: number) => void) | undefined;
  listColumns?: readonly NamedColumn[] | undefined;
  /** Set when the board shows and renders the shared save failures beside its cards. */
  readonly hideFailures?: boolean;
  readonly onSideRowChange?: ((rowId: string | null) => void) | undefined;
}

const ROW_GONE = 'The open row was closed. It was deleted, or you no longer have access to it.';
const PAGE_NOT_OPENED = 'The row could not be opened as a full page. Try again.';

/** The rows of one database. Mount it with a key per database, workspace and user. */
export function DatabaseRows(props: DatabaseRowsProps): ReactElement {
  const { client, dataSourceId, rows, columns, saves, savesState, selection, locked } = props;
  const { bulkRunning, onSelect, onRunningChange, rowHost } = props;
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [relatedError, setRelatedError] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const [openRow, setOpenRow] = useState<DatabaseRowDto | null>(null);
  const [openNotice, setOpenNotice] = useState<string | null>(null);
  const openRowRef = useRef(openRow);
  openRowRef.current = openRow;
  const setShownRow = (row: DatabaseRowDto | null): void => {
    openRowRef.current = row;
    setOpenRow(row);
    props.onSideRowChange?.(row?.id ?? null);
  };
  const openPlaceRef = useRef(0);
  const mountedRef = useRef(true);
  const edits = useCellEdits({
    dataSourceId,
    rows,
    columns,
    columnChange: props.columnChange,
    saves,
    savesState,
    locked: locked || bulkRunning || deleting,
    loading: props.loading || adding || (!props.visible && props.listColumns === undefined),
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
    const deleted = rows.find(({ id }) => id === rowId);
    try {
      await saves.whenIdle();
      if (!mountedRef.current) return;
      await client.deleteRow(dataSourceId, rowId);
      if (!mountedRef.current) return;
      edits.forgetRow(rowId);
      if (deleted !== undefined) {
        const { workspaceId, subject } = props;
        contentSaveOutbox.discardPage({ workspaceId, pageId: deleted.pageId, subject });
      }
      if (openRowRef.current?.id === rowId) setShownRow(null);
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

  const showRow = (row: DatabaseRowDto | null, notice: string | null = null): void => {
    setShownRow(row);
    setOpenNotice(notice);
  };
  const closeRow = (rowId: string, notice: string | null = null): void => {
    const title = columns.find(({ type }) => type === 'title');
    edits.focusRef.current = {
      rowId,
      stop: title === undefined ? ACTIONS_STOP : columnStop(title.name),
    };
    showRow(null, notice);
    // For a row that is no longer in the table.
    setFocusRequest((count) => count + 1);
  };
  const openRelated = (targetDataSourceId: string, rowId: string): void => {
    void props.onOpenRelatedRow(targetDataSourceId, rowId).then((message) => {
      if (mountedRef.current) setRelatedError(message);
    });
  };
  const openFullPage = async (row: DatabaseRowDto): Promise<void> => {
    const isWanted = (): boolean => mountedRef.current && openRowRef.current?.id === row.id;
    const isOpened = await rowHost?.onOpenPage({ dataSourceId, row }, isWanted);
    if (isWanted())
      showRow(isOpened === true ? null : row, isOpened === true ? null : PAGE_NOT_OPENED);
  };
  const openIndex = rows.findIndex(({ id }) => id === openRow?.id);
  if (openIndex !== -1) openPlaceRef.current = openIndex;
  const listView = props.listColumns !== undefined;
  const sideSlot = props.visible || listView ? (rowHost?.sideSlot ?? null) : null;
  const shownRow = sideSlot === null ? null : openRow;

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
  const failures =
    props.hideFailures === true ? null : (
      <CellSaveFailures
        failures={savesState.failures.filter(({ rowId }) => rowId !== shownRow?.id)}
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
            onOpenRow={
              rowHost === undefined
                ? null
                : (rowId) => showRow(rows.find(({ id }) => id === rowId) ?? null)
            }
            columnMenu={props.columnMenu}
            client={client}
            onOpenRelatedRow={openRelated}
            hiddenColumns={props.hiddenColumns}
            columnWidths={props.columnWidths}
            onResizeColumn={props.onResizeColumn}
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
            {[openNotice, edits.notice].filter((text) => text !== null).join(' ')}
          </div>
          {error !== null ? (
            <div role="alert" data-testid="row-mutation-error">
              {error}
            </div>
          ) : null}
          {relatedError !== null ? (
            <div role="alert" data-testid="relation-open-error">
              {relatedError}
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
      {props.listColumns !== undefined ? (
        <DatabaseListLayout
          rows={rows}
          columns={props.listColumns}
          notice={openNotice}
          onOpen={rowHost === undefined ? null : showRow}
        />
      ) : null}
      {sideSlot !== null && shownRow !== null && rowHost !== undefined
        ? createPortal(
            <RowPanel
              client={client}
              workspaceId={props.workspaceId}
              subject={props.subject}
              dataSourceId={dataSourceId}
              opened={shownRow}
              rows={rows}
              columns={columns}
              columnChange={props.columnChange}
              saves={saves}
              savesState={savesState}
              locked={rowsBusy}
              neighbours={neighbourRows(rows, shownRow.id, openPlaceRef.current)}
              onChanged={edits.noteChange}
              onMove={showRow}
              onClose={() => closeRow(shownRow.id)}
              onGone={() => closeRow(shownRow.id, ROW_GONE)}
              onOpenPage={(row) => void openFullPage(row)}
              onOpenRelatedRow={props.onOpenRelatedRow}
              onAccessEnded={rowHost.onAccessEnded}
            />,
            sideSlot,
          )
        : null}
    </>
  );
}
