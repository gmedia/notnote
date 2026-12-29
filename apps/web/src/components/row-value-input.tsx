import type { ReactElement } from 'react';
import type { RowEditDraft, RowEditProperty } from '../row-edit-model.js';

export interface RowValueInputProps {
  readonly column: RowEditProperty;
  readonly value: RowEditDraft | undefined;
  readonly label: string;
  readonly testId: string;
  readonly onChange: (value: RowEditDraft) => void;
}

function editInputType(type: string): 'number' | 'date' | 'text' {
  if (type === 'number') return 'number';
  if (type === 'date') return 'date';
  return 'text';
}

/** The control for one value of a row, in the edit form and for several rows at once. */
export function RowValueInput({
  column: { name, type },
  value,
  label,
  testId,
  onChange,
}: RowValueInputProps): ReactElement {
  if (type === 'checkbox') {
    return (
      <input
        type="checkbox"
        aria-label={label}
        data-testid={testId}
        data-property-name={name}
        checked={value === true}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
    );
  }
  return (
    <input
      type={editInputType(type)}
      step={type === 'number' ? 'any' : undefined}
      aria-label={label}
      data-testid={testId}
      data-property-name={name}
      value={String(value ?? '')}
      onChange={(event) => onChange(event.currentTarget.value)}
    />
  );
}
