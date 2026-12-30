import { memo } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { rowLabel } from '../bulk-rows.js';
import { ACTIONS_STOP, SELECTION_STOP, columnStop } from '../cell-grid.js';
import type { DatabasePropertyDto, DatabaseRowDto } from '../database-client.js';
import { CellContent } from './cell-content.js';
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
}: GridRowProps): ReactElement {
  return (
    <tr data-row-id={row.id}>
      <SelectRowHead
        label={rowLabel(row, columns)}
        isTabStop={tabStop === SELECTION_STOP}
        selected={selected}
        disabled={selectionDisabled}
        onToggle={() => onToggle(row.id)}
      />
      {columns.map(({ name, type }) => {
        const stop = columnStop(name);
        const isOpen = openColumn === name;
        return (
          <td
            key={name}
            data-column={name}
            data-stop={stop}
            data-cell=""
            data-type={type}
            tabIndex={tabStop === stop && !isOpen ? 0 : -1}
            {...(locked ? { 'aria-disabled': true } : {})}
          >
            {isOpen ? editor : <CellContent name={name} type={type} value={row.values[name]} />}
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
