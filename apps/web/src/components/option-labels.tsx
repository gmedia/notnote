import { Fragment } from 'react';
import type { ReactElement } from 'react';
import type { OptionLabelView } from '../property-config.js';

export function OptionLabels({
  labels,
}: {
  readonly labels: readonly OptionLabelView[];
}): ReactElement {
  return (
    <span className="nn-option-labels">
      {labels.map((label, index) => (
        <Fragment key={`${index}:${label.name}`}>
          {index > 0 ? <span className="nn-option-sep">, </span> : null}
          <span className="nn-option-label" data-color={label.color}>
            {label.name}
          </span>
        </Fragment>
      ))}
    </span>
  );
}
