import type { ReactElement } from 'react';
import type { DatabaseType } from '../database-client.js';
import {
  RELATIVE_DATE_LABELS,
  RELATIVE_DATE_VALUES,
  filterControlValue,
  filterValueControl,
  isRelativeDateValue,
} from '../filter-operators.js';

export interface FilterValueInputProps {
  readonly type: DatabaseType;
  readonly value: string;
  readonly label: string;
  readonly id?: string;
  readonly op?: string | undefined;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}

export function FilterValueInput({
  type,
  value,
  label,
  id,
  op,
  disabled,
  onChange,
}: FilterValueInputProps): ReactElement {
  const isWithin = op === 'within' && (type === 'created_time' || type === 'last_edited_time');
  if (isWithin) {
    return (
      <select
        aria-label={label}
        id={id}
        disabled={disabled}
        value={isRelativeDateValue(value) ? value : ''}
        onChange={(event) => onChange(event.currentTarget.value)}
      >
        <option value="">Select a range</option>
        {RELATIVE_DATE_VALUES.map((relative) => (
          <option key={relative} value={relative}>
            {RELATIVE_DATE_LABELS[relative]}
          </option>
        ))}
      </select>
    );
  }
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
