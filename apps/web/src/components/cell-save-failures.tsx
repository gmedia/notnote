import type { ReactElement } from 'react';
import type { CellFailure } from '../cell-saves.js';
import { draftText } from '../cell-value.js';

export interface CellSaveFailuresProps {
  readonly failures: readonly CellFailure[];
  /** Tells whether the cell is on screen, so that its text can be used again. */
  readonly canEdit: (failure: CellFailure) => boolean;
  readonly onEdit: (failure: CellFailure) => void;
  readonly onDismiss: (id: number) => void;
}

/** Changes of cells that were not saved, with the text that was typed. */
export function CellSaveFailures({
  failures,
  canEdit,
  onEdit,
  onDismiss,
}: CellSaveFailuresProps): ReactElement {
  return (
    <>
      {failures.map((failure) => {
        const { id, rowLabel, column, reason } = failure;
        const typed = draftText(failure.draft);
        return (
          <div key={id} role="alert" className="nn-cell-failure" data-testid="cell-save-error">
            <div>{`"${column}" of the row "${rowLabel}" was not saved: ${reason}`}</div>
            {typed === '' ? null : <div>{`You typed: ${typed}`}</div>}
            {canEdit(failure) ? (
              <button type="button" onClick={() => onEdit(failure)}>
                Edit again
              </button>
            ) : null}
            <button type="button" onClick={() => onDismiss(id)}>
              Dismiss
            </button>
          </div>
        );
      })}
    </>
  );
}
