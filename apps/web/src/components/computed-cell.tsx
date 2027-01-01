import type { ReactElement } from 'react';
import { formatComputedValue } from '../computed-values.js';

export interface ComputedCellProps {
  readonly type: string;
  readonly value: unknown;
  readonly locale?: string | undefined;
}

/** A read-only computed value or timestamp. Missing values say why in the title and label. */
export function ComputedCell({ type, value, locale }: ComputedCellProps): ReactElement {
  const formatted = formatComputedValue(type, value, locale);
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
  return (
    <span
      className="nn-computed nn-computed-missing"
      data-missing="true"
      title={formatted.reason}
      aria-label={formatted.reason}
    >
      {formatted.text}
    </span>
  );
}
