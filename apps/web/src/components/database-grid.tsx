import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FocusEvent, KeyboardEvent, MouseEvent, ReactElement } from 'react';
import { isReadOnlyColumnType } from '../add-column-model.js';
import {
  ACTIONS_STOP,
  HEAD_ROW,
  SELECTION_STOP,
  columnStop,
  findTabStop,
  moveInGrid,
} from '../cell-grid.js';
import type { GridStop } from '../cell-grid.js';
import { columnOptions, hasOptions } from '../cell-value.js';
import type { DatabasePropertyDto, DatabaseRowDto } from '../database-client.js';
import type { RowSelection } from '../bulk-rows.js';
import type { RelationEditorClient } from '../relation-model.js';
import type { useCellEdits } from '../use-cell-edits.js';
import { CellEditor } from './cell-editor.js';
import { isCellLeft } from './cell-editor-events.js';
import type { ColumnMenuActions } from './column-menu.js';
import { ColumnHeads } from './column-heads.js';
import { GridRow } from './database-grid-row.js';
import { SelectAllRowsHead } from './row-selection-cells.js';
import { columnWidthStyle, visibleColumnsFor } from '../view-tabs-model.js';

export interface DatabaseGridProps {
  readonly rows: readonly DatabaseRowDto[];
  readonly columns: readonly DatabasePropertyDto[];
  readonly edits: ReturnType<typeof useCellEdits>;
  readonly selection: RowSelection;
  readonly locked: boolean;
  readonly headsBusy: boolean;
  readonly selectionDisabled: boolean;
  readonly deleteDisabled: boolean;
  /** A new number asks the grid to take the focus if nothing else has it. */
  readonly focusRequest: number;
  readonly onToggleAll: () => void;
  readonly onToggleRow: (rowId: string) => void;
  readonly onDeleteRow: (rowId: string) => void;
  readonly onOpenRow: ((rowId: string) => void) | null;
  readonly columnMenu: ColumnMenuActions;
  readonly client: RelationEditorClient;
  readonly onOpenRelatedRow?: ((dataSourceId: string, rowId: string) => void) | undefined;
  hiddenColumns?: readonly string[] | undefined;
  columnWidths?: Readonly<Record<string, number>> | undefined;
  onResizeColumn?: ((name: string, width: number) => void) | undefined;
}

const NO_LABELS: readonly string[] = [];
const WIDGETS = 'button:not(:disabled), input:not(:disabled), [role="separator"]';

function stopOf(target: EventTarget): { readonly cell: HTMLElement; readonly at: GridStop } | null {
  const cell = target instanceof Element ? target.closest<HTMLElement>('[data-stop]') : null;
  const row = cell?.closest('tr');
  const stop = cell?.dataset['stop'];
  if (cell === null || row === null || row === undefined || stop === undefined) return null;
  return { cell, at: { rowId: row.dataset['rowId'] ?? HEAD_ROW, stop } };
}

function focusCell(cell: HTMLElement): void {
  const widget = 'cell' in cell.dataset ? null : cell.querySelector<HTMLElement>(WIDGETS);
  (widget ?? cell).focus();
}

function focusStop(table: HTMLElement, { rowId, stop }: GridStop): void {
  const row = [...table.querySelectorAll('tr')].find(
    ({ dataset }) => (dataset['rowId'] ?? HEAD_ROW) === rowId,
  );
  const cells = [...(row?.querySelectorAll<HTMLElement>('[data-stop]') ?? [])];
  const cell = cells.find(({ dataset }) => dataset['stop'] === stop);
  if (cell !== undefined) focusCell(cell);
}

/** A table with the keyboard of a grid: arrow keys move, Enter edits, and Tab leaves it. */
export function DatabaseGrid({
  rows,
  columns: allColumns,
  edits,
  selection,
  locked,
  headsBusy,
  selectionDisabled,
  deleteDisabled,
  focusRequest,
  onToggleAll,
  onToggleRow,
  onDeleteRow,
  onOpenRow,
  columnMenu,
  client,
  onOpenRelatedRow,
  hiddenColumns,
  columnWidths,
  onResizeColumn,
}: DatabaseGridProps): ReactElement {
  const columns = useMemo(
    () => visibleColumnsFor(allColumns, hiddenColumns ?? []),
    [allColumns, hiddenColumns],
  );
  const tableRef = useRef<HTMLTableElement>(null);
  const hasFocusRef = useRef(false);
  const [active, setActive] = useState<{ readonly at: GridStop; readonly index: number } | null>(
    null,
  );
  const { cell, focusRef } = edits;
  const rowIds = useMemo(() => rows.map(({ id }) => id), [rows]);
  const stops = useMemo(
    () => [SELECTION_STOP, ...columns.map(({ name }) => columnStop(name)), ACTIONS_STOP],
    [columns],
  );
  const tabStop = findTabStop(rowIds, stops, active?.at ?? null, active?.index ?? 0);
  const tabStopRef = useRef(tabStop);
  tabStopRef.current = tabStop;

  useLayoutEffect(() => {
    const table = tableRef.current;
    const target = focusRef.current;
    if (table === null || target === null) return;
    focusRef.current = null;
    focusStop(table, target);
  });

  // The browser drops the focus from a row that was moved or removed.
  useLayoutEffect(() => {
    const table = tableRef.current;
    if (table === null || !hasFocusRef.current || document.activeElement !== document.body) return;
    if (tabStopRef.current !== null) focusStop(table, tabStopRef.current);
  }, [rows]);

  useLayoutEffect(() => {
    const table = tableRef.current;
    if (table === null || focusRequest === 0 || document.activeElement !== document.body) return;
    if (tabStopRef.current !== null) focusStop(table, tabStopRef.current);
    else table.querySelector<HTMLElement>(WIDGETS)?.focus();
  }, [focusRequest]);

  const openColumn = columns.find(({ name }) => name === cell?.column);
  const initialLabels = cell?.initial.labels ?? NO_LABELS;
  const options = useMemo(
    () =>
      openColumn !== undefined && hasOptions(openColumn.type)
        ? columnOptions(rows, openColumn.name, initialLabels)
        : [],
    [rows, openColumn, initialLabels],
  );
  const editedRow = cell === null ? undefined : rows.find(({ id }) => id === cell.rowId);
  const storedValue =
    cell === null || openColumn === undefined ? undefined : editedRow?.values[openColumn.name];
  const editor =
    cell === null || openColumn === undefined ? null : (
      <CellEditor
        key={JSON.stringify([cell.rowId, cell.column])}
        column={openColumn}
        cell={cell}
        client={client}
        storedValue={storedValue}
        options={[...new Set([...options, ...cell.draft.labels])]}
        onDraft={edits.change}
        onFinish={edits.finish}
        onCancel={edits.cancel}
      />
    );

  const use = ({ rowId, stop }: GridStop): boolean => {
    const row = rows.find(({ id }) => id === rowId);
    const column = columns.find(({ name }) => columnStop(name) === stop);
    if (row === undefined || column === undefined) return false;
    if (isReadOnlyColumnType(column.type)) return false;
    if (cell?.rowId === rowId && cell.column === column.name) return false;
    if (column.type === 'checkbox') edits.toggle(row, column.name);
    else edits.open(row, column.name);
    return true;
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTableElement>): void => {
    const found = stopOf(event.target);
    if (found === null || event.altKey || event.shiftKey) return;
    const { cell: element, at } = found;
    const { key } = event;
    const withCtrl = event.ctrlKey || event.metaKey;
    const isCell = 'cell' in element.dataset;
    const control =
      isCell && event.target instanceof Element
        ? event.target.closest<HTMLElement>('a[href], button, input, select, textarea')
        : null;
    const ownControl = control !== null && control !== element ? control : null;
    const focusedLink =
      ownControl === null
        ? null
        : ownControl.closest<HTMLElement>('a[href], [data-open-row], [data-relation-row]');
    const link = isCell
      ? (focusedLink ??
        element.querySelector<HTMLElement>('a[href], [data-open-row], [data-relation-row]'))
      : null;
    if (withCtrl && key === 'Enter' && link !== null) {
      event.preventDefault();
      return link.click();
    }
    if (ownControl !== null && !withCtrl && (key === 'Enter' || key === ' ')) return;
    const isSpace = key === ' ' && element.dataset['type'] === 'checkbox';
    if (isCell && !withCtrl && (key === 'Enter' || key === 'F2' || isSpace)) {
      if (use(at)) event.preventDefault();
      return;
    }
    const widgets = isCell ? [] : [...element.querySelectorAll<HTMLElement>(WIDGETS)];
    const step = key === 'ArrowRight' ? 1 : key === 'ArrowLeft' ? -1 : 0;
    const widget =
      step === 0 ? undefined : widgets[widgets.indexOf(event.target as HTMLElement) + step];
    if (widget !== undefined && !withCtrl) {
      event.preventDefault();
      return widget.focus();
    }
    const next = moveInGrid([HEAD_ROW, ...rowIds], stops, at, key, withCtrl);
    if (next === null) return;
    event.preventDefault();
    focusStop(event.currentTarget, next);
  };

  const handleClick = (event: MouseEvent<HTMLTableElement>): void => {
    const found = stopOf(event.target);
    if (found === null || !('cell' in found.cell.dataset)) return;
    if (event.target instanceof Element && event.target.closest('a, button') !== null) return;
    use(found.at);
  };

  const handleFocus = (event: FocusEvent<HTMLTableElement>): void => {
    hasFocusRef.current = true;
    const at = stopOf(event.target)?.at ?? null;
    edits.moveFocusTo(at?.rowId ?? null);
    if (at === null || at.rowId === HEAD_ROW) return;
    const isSame = active?.at.rowId === at.rowId && active.at.stop === at.stop;
    if (!isSame) setActive({ at, index: rowIds.indexOf(at.rowId) });
  };

  const handleBlur = (event: FocusEvent<HTMLTableElement>): void => {
    if (!isCellLeft(event)) return;
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) {
      return;
    }
    hasFocusRef.current = false;
    edits.moveFocusTo(null);
  };

  const handlers = useRef({ onToggleRow, onDeleteRow, onOpenRow });
  handlers.current = { onToggleRow, onDeleteRow, onOpenRow };
  const toggleRow = useCallback((rowId: string) => handlers.current.onToggleRow(rowId), []);
  const deleteRow = useCallback((rowId: string) => handlers.current.onDeleteRow(rowId), []);
  const openRow = useCallback((rowId: string) => handlers.current.onOpenRow?.(rowId), []);

  return (
    <div className="nn-grid-scroll">
      <table
        ref={tableRef}
        role="grid"
        className="nn-grid"
        aria-label="Database rows"
        aria-busy={edits.isBusy}
        onKeyDown={handleKeyDown}
        onClick={handleClick}
        onFocus={handleFocus}
        onBlur={handleBlur}
      >
        <colgroup>
          <col />
          {columns.map(({ name }) => (
            <col key={name} style={columnWidthStyle(columnWidths?.[name])} />
          ))}
        </colgroup>
        <ColumnHeads
          widths={columnWidths}
          onResize={onResizeColumn}
          leading={
            <SelectAllRowsHead
              rows={rows}
              selection={selection}
              disabled={selectionDisabled}
              onToggle={onToggleAll}
            />
          }
          columns={columns}
          busy={headsBusy}
          hasTabStop={rows.length === 0}
          actions={columnMenu}
        />
        <tbody>
          {rows.map((row) => {
            const isOpen = cell?.rowId === row.id;
            return (
              <GridRow
                key={row.id}
                row={row}
                columns={columns}
                tabStop={tabStop?.rowId === row.id ? tabStop.stop : null}
                openColumn={isOpen ? cell.column : null}
                editor={isOpen ? editor : null}
                selected={selection.has(row.id)}
                locked={locked}
                selectionDisabled={selectionDisabled}
                deleteDisabled={deleteDisabled}
                onToggle={toggleRow}
                onDelete={deleteRow}
                onOpen={onOpenRow === null ? null : openRow}
                onOpenRelatedRow={onOpenRelatedRow}
              />
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
