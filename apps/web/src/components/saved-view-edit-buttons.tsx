import type { ReactElement } from 'react';

export interface SavedViewEditButtonsProps {
  readonly disabled: boolean;
  readonly onRename: () => void;
  readonly onUpdate: () => void;
  readonly onDuplicate: () => void;
}

export function SavedViewEditButtons({
  disabled,
  onRename,
  onUpdate,
  onDuplicate,
}: SavedViewEditButtonsProps): ReactElement {
  return (
    <>
      <button type="button" disabled={disabled} onClick={onRename}>
        Rename view
      </button>
      <button type="button" disabled={disabled} onClick={onUpdate}>
        Update view
      </button>
      <button type="button" disabled={disabled} onClick={onDuplicate}>
        Duplicate view
      </button>
    </>
  );
}
