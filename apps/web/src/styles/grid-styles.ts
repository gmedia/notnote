import { fontSizes, radii, spacing } from '@notnote/ui';

/** The cells of the database table and of an open row, and their editors. */
const GRID = '.nn-shell :is(.nn-grid, .nn-row-properties)';

export const GRID_CSS = `
.nn-grid-scroll { max-width: 100%; overflow-x: auto; }
${GRID} td[data-cell] { max-width: 320px; overflow-wrap: anywhere; white-space: pre-wrap; cursor: text; }
${GRID} td[data-cell][data-type='checkbox'] { min-width: 48px; cursor: pointer; }
${GRID} td[aria-disabled='true'] { cursor: default; }
${GRID} td:focus { outline: 2px solid var(--nn-accent); outline-offset: -2px; }
.nn-cell-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.nn-cell-check { position: relative; display: inline-block; width: 16px; height: 16px; border: 1px solid var(--nn-text-muted); border-radius: ${radii.sm}; vertical-align: middle; }
.nn-cell-check[aria-checked='true'] { border-color: var(--nn-accent); background: var(--nn-accent); }
.nn-cell-check[aria-checked='true']::after { content: ''; position: absolute; top: 1px; left: 4px; width: 4px; height: 8px; border: solid var(--nn-background); border-width: 0 2px 2px 0; transform: rotate(45deg); }
.nn-cell-link { display: inline-flex; margin-left: ${spacing[1]}; padding: 2px; border-radius: ${radii.sm}; color: var(--nn-text-muted); vertical-align: middle; }
.nn-cell-link:hover { background: var(--nn-hover); color: var(--nn-text); }
${GRID} .nn-cell-input { display: block; width: 100%; min-width: 160px; height: 28px; padding: 3px ${spacing[2]}; border: 1px solid var(--nn-border); border-radius: ${radii.sm}; background: var(--nn-background); }
${GRID} textarea.nn-cell-input { height: auto; min-height: 28px; max-height: 240px; resize: vertical; field-sizing: content; }
${GRID} .nn-cell-input[aria-invalid='true'] { border-color: var(--nn-danger); }
${GRID} .nn-cell-error { margin: ${spacing[1]} 0 0; padding: 0; background: none; color: var(--nn-danger); font-size: ${fontSizes.xs}; white-space: normal; }
.nn-cell-labels { display: flex; flex-wrap: wrap; gap: ${spacing[1]}; margin-bottom: ${spacing[1]}; }
.nn-cell-labels > span { padding: 0 6px; border-radius: ${radii.sm}; background: var(--nn-active); }
${GRID} .nn-cell-menu { width: 240px; max-width: calc(100vw - 16px); max-height: 240px; white-space: normal; }
.nn-cell-menu .nn-option { overflow-wrap: anywhere; }
.nn-cell-menu .nn-option:hover, .nn-cell-menu .nn-option[data-highlighted='true'] { background: var(--nn-hover); }
.nn-cell-menu .nn-option[data-highlighted='true'] { box-shadow: inset 0 0 0 2px var(--nn-accent); }
.nn-cell-menu .nn-option[aria-selected='true']::after { content: '✓'; content: '✓' / ''; margin-left: auto; }
.nn-cell-menu p { padding: ${spacing[1]} ${spacing[2]}; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
.nn-cell-failure { overflow-wrap: anywhere; }
.nn-shell .nn-database .nn-cell-failure[role='alert'] > div { margin: 0 0 ${spacing[1]}; }
`;
