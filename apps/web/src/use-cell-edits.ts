import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isReadOnlyColumnType } from './add-column-model.js';
import { boardFailureScopesFor, tableSaveOrigin } from './board-failures.js';
import { rowLabel } from './bulk-rows.js';
import { ACTIONS_STOP, columnStop, stepCell } from './cell-grid.js';
import type { GridStop } from './cell-grid.js';
import { savesOf } from './cell-saves.js';
import type { CellSaves, CellSavesState } from './cell-saves.js';
import { cellDraftOf, isSameDraft, readCellDraft } from './cell-value.js';
import type { CellDraft } from './cell-value.js';
import type { ColumnChange } from './column-edit.js';
import type { DatabasePropertyDto, DatabaseRowDto } from './database-client.js';

/** Long enough for a click that ends the edit: a reload would disable the clicked button. */
const RELOAD_DELAY_MS = 300;
const LOCKED_MESSAGE = 'The table is being changed. Save again in a moment.';

/** Where the focus goes after an edit. `leave` means that it went elsewhere already. */
export type AfterEdit = 'stay' | 'next' | 'previous' | 'leave';

export interface OpenCell {
  readonly rowId: string;
  readonly rowLabel: string;
  readonly column: string;
  readonly draft: CellDraft;
  /** What the cell held when it was opened. */
  readonly initial: CellDraft;
  readonly error: string | null;
  /** A new number asks the editor to take the focus. */
  readonly focusRequest: number;
}

export type RowsReload =
  | { readonly status: 'loaded'; readonly rows: readonly DatabaseRowDto[] }
  | { readonly status: 'superseded' | 'failed' };

export interface CellEditsOptions {
  readonly dataSourceId: string;
  readonly rows: readonly DatabaseRowDto[];
  readonly columns: readonly DatabasePropertyDto[];
  readonly columnChange: ColumnChange | null;
  readonly saves: CellSaves;
  readonly savesState: CellSavesState;
  readonly locked: boolean;
  /** Another request loads rows, so a reload has to wait. */
  readonly loading: boolean;
  /** Loads the rows on screen again. The answer is dropped if `isWanted` says no by then. */
  readonly reloadRows: (isWanted: () => boolean) => Promise<RowsReload>;
  /** Called for every value that is sent. */
  readonly onChanged?: (row: DatabaseRowDto) => void;
  readonly saveOrigin?: string;
}

/**
 * The edits in the table of one database. The rows are loaded again only after the focus has left
 * the edited row, so a row that no longer matches a filter stays until then. Mount it with a key per
 * database, workspace and user.
 */
export function useCellEdits(options: CellEditsOptions) {
  const { dataSourceId, rows, columns, saves, savesState, locked, loading } = options;
  const [cell, setCell] = useState<OpenCell | null>(null);
  const [heldRowId, setHeldRowId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [addedRows, setAddedRows] = useState(0);
  const { running, settled } = savesOf(savesState, dataSourceId);
  const changes = settled + addedRows;
  const [reloadedChanges, setReloadedChanges] = useState(settled);
  const [reloading, setReloading] = useState(false);
  const latest = useRef(options);
  latest.current = options;
  const cellRef = useRef<OpenCell | null>(null);
  const heldRef = useRef<string | null>(null);
  const focusRef = useRef<GridStop | null>(null);
  const changedRowsRef = useRef(new Map<string, string>());

  const show = (next: OpenCell | null): void => {
    cellRef.current = next;
    setCell(next);
  };
  const hold = (rowId: string | null): void => {
    heldRef.current = rowId;
    setHeldRowId(rowId);
  };
  const labelOf = (row: DatabaseRowDto): string => rowLabel(row, latest.current.columns);
  /** A row that changed is named after the next reload if it is hidden then. */
  const noteChange = (row: DatabaseRowDto): void => {
    changedRowsRef.current.set(row.id, labelOf(row));
  };
  const noteSaveOrigin = <
    T extends { readonly dataSourceId: string; readonly rowId: string; readonly column: string },
  >(
    target: T,
  ): T & { readonly origin: string } =>
    boardFailureScopesFor(latest.current.saves).noteSave(
      target,
      latest.current.saveOrigin ?? tableSaveOrigin(target.dataSourceId),
    );
  const reportLost = (open: OpenCell, reason: string): void => {
    if (isSameDraft(open.draft, open.initial)) return;
    const { rowId, rowLabel: label, column, draft } = open;
    saves.report(noteSaveOrigin({ dataSourceId, rowId, rowLabel: label, column, draft }), reason);
  };

  /** Returns false when an invalid value keeps its cell open. */
  const mayOpen = (): boolean => {
    const open = cellRef.current;
    if (open === null) return true;
    show({ ...open, focusRequest: open.focusRequest + 1 });
    return false;
  };

  const open = (row: DatabaseRowDto, name: string, typed?: CellDraft): void => {
    const column = latest.current.columns.find((item) => item.name === name);
    if (
      column === undefined ||
      isReadOnlyColumnType(column.type) ||
      latest.current.locked ||
      !mayOpen()
    ) {
      return;
    }
    const initial = cellDraftOf(column, row.values[name]);
    const draft = typed ?? initial;
    setNotice(null);
    hold(row.id);
    const place = { rowId: row.id, rowLabel: labelOf(row), column: name };
    show({ ...place, draft, initial, error: null, focusRequest: 0 });
  };

  const save = (
    row: DatabaseRowDto,
    column: string,
    value: unknown,
    draft: CellDraft,
    shown?: unknown,
  ): void => {
    noteChange(row);
    latest.current.onChanged?.(row);
    saves.save(
      noteSaveOrigin({
        dataSourceId,
        rowId: row.id,
        rowLabel: labelOf(row),
        column,
        value,
        ...(shown === undefined ? {} : { shown }),
        draft,
      }),
    );
  };

  const toggle = (row: DatabaseRowDto, name: string): void => {
    if (latest.current.locked) return;
    setNotice(null);
    hold(row.id);
    save(row, name, row.values[name] !== true, { text: '', labels: [] });
  };

  const finish = (draft: CellDraft, after: AfterEdit, problem?: string): void => {
    const current = cellRef.current;
    if (current === null) return;
    const { rowId, column: name } = current;
    const row = latest.current.rows.find(({ id }) => id === rowId);
    const column = latest.current.columns.find((item) => item.name === name);
    if (row === undefined || column === undefined) return;
    const read = readCellDraft(column, draft, row.values[name]);
    const refused = problem ?? (read.ok ? null : read.message);
    const error = refused ?? (latest.current.locked ? LOCKED_MESSAGE : null);
    if (error !== null || !read.ok) return show({ ...current, draft, error });
    // A reload may have brought the value of somebody else into a cell that was only opened.
    const isTouched = !isSameDraft(draft, current.initial);
    if (isTouched && read.isChanged) {
      save(row, name, read.value, draft, read.shownValue);
    }
    show(null);
    if (after === 'leave') return;
    const from = { rowId, stop: columnStop(name) };
    if (after === 'stay') focusRef.current = from;
    else {
      const rowIds = latest.current.rows.map(({ id }) => id);
      const stops = latest.current.columns.map((item) => columnStop(item.name));
      focusRef.current = stepCell(rowIds, stops, from, after === 'next' ? 1 : -1) ?? from;
    }
  };

  const cancel = (): void => {
    const current = cellRef.current;
    if (current === null) return;
    show(null);
    focusRef.current = { rowId: current.rowId, stop: columnStop(current.column) };
  };

  /** Opens the title of a row that was just added. The row leaves the table like an edited one. */
  const startNewRow = (row: DatabaseRowDto): void => {
    const { columns: current } = latest.current;
    noteHiddenRow(row);
    const title = current.find(({ type }) => type === 'title') ?? current[0];
    if (title === undefined) focusRef.current = { rowId: row.id, stop: ACTIONS_STOP };
    else open(row, title.name);
  };

  /** Names a new row after the reload if other rows are shown by now. */
  const noteHiddenRow = (row: DatabaseRowDto): void => {
    noteChange(row);
    setAddedRows((count) => count + 1);
  };

  /** Call it with the row that has the focus now, or null outside of the grid. */
  const moveFocusTo = (rowId: string | null): void => {
    if (heldRef.current !== null && heldRef.current !== rowId) hold(null);
  };

  useLayoutEffect(() => {
    const current = cellRef.current;
    if (current === null) return;
    const hasRow = rows.some(({ id }) => id === current.rowId);
    const hasColumn = (name: string): boolean => columns.some((item) => item.name === name);
    if (hasRow && hasColumn(current.column)) return;
    const { columnChange } = latest.current;
    const newName = columnChange?.from === current.column ? columnChange.to : null;
    if (hasRow && newName !== null && hasColumn(newName)) {
      return show({ ...current, column: newName });
    }
    reportLost(current, hasRow ? 'the column is gone' : 'the row is no longer shown');
    show(null);
    hold(null);
  }, [rows, columns]);

  // A layout effect is cleaned up in the same commit that shows the other database.
  useLayoutEffect(
    () => () => {
      const current = cellRef.current;
      if (current !== null) reportLost(current, current.error ?? 'the table was closed');
      cellRef.current = null;
    },
    [],
  );

  const isEditing = cell !== null || heldRowId !== null || running > 0;
  const isIdle = !isEditing && !locked && !loading && !reloading;
  const isDue = changes > reloadedChanges;
  useEffect(() => {
    if (!isDue || !isIdle) return;
    let isMounted = true;
    const reload = async (): Promise<void> => {
      const changedRows = new Map(changedRowsRef.current);
      for (const row of latest.current.rows) {
        if (changedRows.has(row.id)) changedRows.set(row.id, labelOf(row));
      }
      changedRowsRef.current = new Map();
      const isWanted = (): boolean =>
        cellRef.current === null &&
        heldRef.current === null &&
        savesOf(saves.getState(), dataSourceId).running === 0;
      setReloading(true);
      const result = await latest.current.reloadRows(isWanted);
      setReloading(false);
      if (result.status === 'superseded' && !isWanted()) {
        changedRowsRef.current = new Map([...changedRows, ...changedRowsRef.current]);
        return;
      }
      setReloadedChanges((count) => Math.max(count, changes));
      if (result.status !== 'loaded') return;
      const missing = [...changedRows].filter(([id]) => !result.rows.some((row) => row.id === id));
      if (missing.length === 0) return;
      const names = missing.map(([, label]) => `"${label}"`).join(', ');
      setNotice(
        `Not in the rows shown now, because of the filter or because more rows are available: ${names}`,
      );
    };
    const timer = setTimeout(() => {
      if (isMounted) void reload();
    }, RELOAD_DELAY_MS);
    return () => {
      isMounted = false;
      clearTimeout(timer);
    };
  }, [isDue, isIdle, changes]);

  const isUnsaved = running > 0 || (cell !== null && !isSameDraft(cell.draft, cell.initial));
  useEffect(() => {
    if (!isUnsaved) return;
    const warn = (event: BeforeUnloadEvent): void => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [isUnsaved]);

  return {
    cell,
    notice,
    /** Values are being saved, or the rows have to be loaded again. */
    isBusy: running > 0 || isDue,
    focusRef,
    mayOpen,
    open,
    toggle,
    change: (draft: CellDraft): void => {
      if (cellRef.current !== null) show({ ...cellRef.current, draft, error: null });
    },
    finish,
    cancel,
    startNewRow,
    noteHiddenRow,
    noteChange,
    /** A deleted row is not named as hidden. */
    forgetRow: (rowId: string): void => void changedRowsRef.current.delete(rowId),
    moveFocusTo,
  };
}
