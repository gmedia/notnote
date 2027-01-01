import { createElement as h } from 'react';
import type { ReactElement } from 'react';

export type SelectOptionPair = readonly [string, string];
export type SelectArgs = [
  string,
  string,
  string,
  readonly SelectOptionPair[],
  (value: string) => void,
  boolean?,
];

export function selectElement(
  ...[id, label, value, options, onChange, disabled = false]: SelectArgs
): ReactElement {
  return h(
    'select',
    {
      key: id,
      'aria-label': label,
      id,
      value,
      disabled,
      onChange: (event: { readonly target: { readonly value: string } }) =>
        onChange(event.target.value),
    },
    options.map(([optionValue, optionLabel]) =>
      h('option', { key: optionValue, value: optionValue }, optionLabel),
    ),
  );
}
