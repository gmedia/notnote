import type { ReactElement } from 'react';
import { selectionState } from '../bulk-rows.js';
import type { RowSelection } from '../bulk-rows.js';
import type { DatabaseRowDto } from '../database-client.js';

interface SelectAllRowsHeadProps {
  readonly rows: readonly DatabaseRowDto[];
  readonly selection: RowSelection;
  readonly disabled: boolean;
  readonly onToggle: () => void;
}

export function SelectAllRowsHead({
  rows,
  selection,
  disabled,
  onToggle,
}: SelectAllRowsHeadProps): ReactElement {
  const state = selectionState(rows, selection);
  return (
    <th aria-label="Selection">
      <input
        ref={(input) => {
          if (input !== null) input.indeterminate = state === 'some';
        }}
        type="checkbox"
        aria-label="Select all loaded rows"
        checked={state === 'all'}
        disabled={disabled || rows.length === 0}
        onChange={onToggle}
      />
    </th>
  );
}

interface SelectRowHeadProps {
  readonly label: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
}

export function SelectRowHead({
  label,
  selected,
  disabled,
  onToggle,
}: SelectRowHeadProps): ReactElement {
  return (
    <th scope="row">
      <input
        type="checkbox"
        aria-label={`Select ${label}`}
        checked={selected}
        disabled={disabled}
        onChange={onToggle}
      />
    </th>
  );
}
