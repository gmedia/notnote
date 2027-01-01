import type { ReactElement } from 'react';
import type { DatabaseType } from '../database-client.js';
import {
  RELATIVE_DATE_LABELS,
  filterControlValue,
  filterValueControl,
  isDateFilterType,
  isRelativeDateValue,
  relativeDateValuesFor,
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
  const isWithin = op === 'within' && isDateFilterType(type);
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
        {relativeDateValuesFor(type, 'within').map((relative) => (
          <option key={relative} value={relative}>
            {RELATIVE_DATE_LABELS[relative]}
          </option>
        ))}
      </select>
    );
  }
  const control = filterValueControl(type);
  const relativeChoices = op === undefined ? [] : relativeDateValuesFor(type, op);
  if (control === 'date' && relativeChoices.length > 0) {
    const selectedRelative =
      isRelativeDateValue(value) && relativeChoices.some((choice) => choice === value) ? value : '';
    return (
      <>
        <select
          aria-label={`${label} relative date`}
          data-testid="relative-date-select"
          disabled={disabled}
          value={selectedRelative}
          onChange={(event) => onChange(event.currentTarget.value)}
        >
          <option value="">Custom date</option>
          {relativeChoices.map((relative) => (
            <option key={relative} value={relative}>
              {RELATIVE_DATE_LABELS[relative]}
            </option>
          ))}
        </select>
        <input
          aria-label={label}
          id={id}
          disabled={disabled}
          value={filterControlValue(type, value)}
          type="date"
          max="9999-12-31"
          onChange={(event) => onChange(event.currentTarget.value)}
        />
      </>
    );
  }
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
