import { memo } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { isReadOnlyColumnType } from '../add-column-model.js';
import { rowLabel } from '../bulk-rows.js';
import { ACTIONS_STOP, SELECTION_STOP, columnStop } from '../cell-grid.js';
import { renderCellValue } from '../database-client.js';
import type { DatabasePropertyDto, DatabaseRowDto } from '../database-client.js';
import { CellContent } from './cell-content.js';
import { Icon } from './icons.js';
import { SelectRowHead } from './row-selection-cells.js';

export interface GridRowProps {
  readonly row: DatabaseRowDto;
  readonly columns: readonly DatabasePropertyDto[];
  /** The stop of this row that Tab reaches, if any. */
  readonly tabStop: string | null;
  readonly openColumn: string | null;
  readonly editor: ReactNode;
  readonly selected: boolean;
  readonly locked: boolean;
  readonly selectionDisabled: boolean;
  readonly deleteDisabled: boolean;
  readonly onToggle: (rowId: string) => void;
  readonly onDelete: (rowId: string) => void;
  /** Opens the row as a page. Without it, the title cell has no button for that. */
  readonly onOpen: ((rowId: string) => void) | null;
  readonly onOpenRelatedRow?: ((dataSourceId: string, rowId: string) => void) | undefined;
}

/** Only rows that change are drawn again, because the focus moves with every arrow key. */
export const GridRow = memo(function GridRow({
  row,
  columns,
  tabStop,
  openColumn,
  editor,
  selected,
  locked,
  selectionDisabled,
  deleteDisabled,
  onToggle,
  onDelete,
  onOpen,
  onOpenRelatedRow,
}: GridRowProps): ReactElement {
  const label = rowLabel(row, columns);
  return (
    <tr data-row-id={row.id}>
      <SelectRowHead
        label={label}
        isTabStop={tabStop === SELECTION_STOP}
        selected={selected}
        disabled={selectionDisabled}
        onToggle={() => onToggle(row.id)}
      />
      {columns.map((column) => {
        const { name, type } = column;
        const stop = columnStop(name);
        const isOpen = openColumn === name;
        const isReadOnly = isReadOnlyColumnType(type);
        const hasOpenButton = type === 'title' && !isOpen && onOpen !== null;
        const cellName = hasOpenButton ? renderCellValue(row.values[name]) || 'Untitled' : null;
        return (
          <td
            key={name}
            data-column={name}
            data-stop={stop}
            data-cell=""
            data-type={type}
            tabIndex={tabStop === stop && !isOpen ? 0 : -1}
            {...(locked ? { 'aria-disabled': true } : {})}
            {...(isReadOnly ? { 'aria-readonly': true, 'data-readonly': '' } : {})}
            // Otherwise the name of the button would become a part of the name of the cell.
            {...(cellName === null ? {} : { 'aria-label': cellName })}
          >
            {isOpen ? (
              editor
            ) : (
              <CellContent
                name={name}
                type={type}
                value={row.values[name]}
                config={column.config}
                onOpenRelation={onOpenRelatedRow}
              />
            )}
            {hasOpenButton ? (
              // The style adds the visible word, so that the text of the cell stays its value.
              <button
                type="button"
                className="nn-open-row"
                data-open-row=""
                tabIndex={-1}
                aria-label={`Open ${label}`}
                aria-keyshortcuts="Control+Enter"
                title="Open (Ctrl+Enter)"
                onClick={() => onOpen(row.id)}
              >
                <Icon name="expand" />
              </button>
            ) : null}
          </td>
        );
      })}
      <td data-column="actions" data-stop={ACTIONS_STOP} tabIndex={-1}>
        <button
          type="button"
          data-testid="delete-row-button"
          data-row-id={row.id}
          aria-label={'Delete row ' + row.id}
          tabIndex={tabStop === ACTIONS_STOP ? 0 : -1}
          disabled={deleteDisabled}
          onClick={() => onDelete(row.id)}
        >
          Delete
        </button>
      </td>
    </tr>
  );
});
