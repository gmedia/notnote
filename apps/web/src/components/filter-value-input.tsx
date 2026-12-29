import type { ReactElement } from 'react';
import type { DatabaseType } from '../database-client.js';
import { filterControlValue, filterValueControl } from '../filter-operators.js';

export interface FilterValueInputProps {
  readonly type: DatabaseType;
  readonly value: string;
  readonly label: string;
  readonly id?: string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}

export function FilterValueInput({
  type,
  value,
  label,
  id,
  disabled,
  onChange,
}: FilterValueInputProps): ReactElement {
  const control = filterValueControl(type);
  const shared = { 'aria-label': label, id, disabled, value: filterControlValue(type, value) };
  if (control === 'boolean') {
    return (
      <select {...shared} onChange={(event) => onChange(event.currentTarget.value)}>
        <option value="">Select a value</option>
        <option value="true">true</option>
        <option value="false">false</option>
      </select>
    );
  }
  return (
    <input
      {...shared}
      key={control}
      type={control}
      step={control === 'number' ? 'any' : undefined}
      max={control === 'date' ? '9999-12-31' : undefined}
      onChange={(event) => onChange(event.currentTarget.value)}
    />
  );
}
