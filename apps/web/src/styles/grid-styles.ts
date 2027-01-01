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
.nn-cell-labels > span { display: inline-block; }
${GRID} .nn-cell-menu { width: 240px; max-width: calc(100vw - 16px); max-height: 240px; white-space: normal; }
.nn-cell-menu .nn-option { overflow-wrap: anywhere; }
.nn-cell-menu .nn-option:hover, .nn-cell-menu .nn-option[data-highlighted='true'] { background: var(--nn-hover); }
.nn-cell-menu .nn-option[data-highlighted='true'] { box-shadow: inset 0 0 0 2px var(--nn-accent); }
.nn-cell-menu .nn-option[aria-selected='true']::after { content: '✓'; content: '✓' / ''; margin-left: auto; }
.nn-cell-menu p { padding: ${spacing[1]} ${spacing[2]}; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
.nn-cell-failure { overflow-wrap: anywhere; }
.nn-shell .nn-database .nn-cell-failure[role='alert'] > div { margin: 0 0 ${spacing[1]}; }
${GRID} td[data-readonly=''] { cursor: default; }
.nn-relation-cell { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 2px; max-width: 100%; }
.nn-relation-label { display: inline-block; max-width: 100%; margin: 1px 2px 1px 0; padding: 0 6px; border: 0; border-radius: ${radii.sm}; background: var(--nn-active); color: var(--nn-text); font: inherit; line-height: 1.5; overflow-wrap: anywhere; text-align: left; }
button.nn-relation-label { min-height: 22px; padding: 0 6px; font-size: inherit; cursor: pointer; }
button.nn-relation-label:hover { background: var(--nn-hover); }
.nn-shell .nn-database section[aria-label='Databases'] button.nn-relation-label { min-height: 22px; padding: 0 6px; font-size: inherit; }
.nn-relation-hidden { display: inline-block; margin: 1px 2px; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; white-space: nowrap; }
.nn-relation-chip { display: inline-flex; align-items: center; gap: 2px; max-width: 100%; margin: 1px 2px 1px 0; padding: 0 2px 0 6px; border-radius: ${radii.sm}; background: var(--nn-active); color: var(--nn-text); line-height: 1.5; overflow-wrap: anywhere; }
.nn-relation-remove { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; min-height: 18px; padding: 0; border: 0; border-radius: ${radii.full}; background: transparent; color: var(--nn-text-muted); cursor: pointer; }
.nn-relation-remove:hover { background: var(--nn-hover); color: var(--nn-text); }
.nn-relation-hint { margin: 2px 0 0; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; white-space: normal; }
.nn-computed-missing { color: var(--nn-text-muted); cursor: help; }
.nn-computed-time { white-space: nowrap; }
`;
