import { createElement as h } from 'react';
import type { ReactElement } from 'react';

/** The value, the label and attributes that the sidebar reads. */
export type SelectOptionPair = readonly [string, string, Readonly<Record<string, string>>?];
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
    options.map(([optionValue, optionLabel, attributes]) =>
      h('option', { ...attributes, key: optionValue, value: optionValue }, optionLabel),
    ),
  );
}
