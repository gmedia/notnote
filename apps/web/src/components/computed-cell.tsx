import type { ReactElement } from 'react';
import type { DatabasePropertyConfigDto } from '../database-client.js';
import { formatComputedCellValue } from '../number-format.js';

export interface ComputedCellProps {
  readonly type: string;
  readonly value: unknown;
  readonly config?: DatabasePropertyConfigDto | undefined;
  readonly locale?: string | undefined;
}

function isErrorValue(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)['type'] === 'error'
  );
}

/** A read-only computed value or timestamp. Missing values say why in the title and label. */
export function ComputedCell({ type, value, config, locale }: ComputedCellProps): ReactElement {
  const formatted = formatComputedCellValue(type, config, value, locale);
  if (
    formatted.reason === null &&
    (type === 'created_time' || type === 'last_edited_time') &&
    typeof value === 'string'
  ) {
    return (
      <time className="nn-computed nn-computed-time" dateTime={value} title={value}>
        {formatted.text}
      </time>
    );
  }
  if (formatted.reason === null) {
    return <span className="nn-computed">{formatted.text}</span>;
  }
  const isError = type === 'formula' && isErrorValue(value);
  return (
    <span
      className={isError ? 'nn-computed nn-computed-error' : 'nn-computed nn-computed-missing'}
      data-missing="true"
      {...(isError ? { 'data-error': 'true' } : {})}
      title={formatted.reason}
      aria-label={formatted.reason}
    >
      {formatted.text}
    </span>
  );
}
