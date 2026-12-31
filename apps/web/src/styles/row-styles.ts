import { fontSizes, radii, spacing } from '@notnote/ui';

const TITLE_CELL = `.nn-shell .nn-database section[aria-label='Databases'] td[data-type='title']`;

/** A row as a page: the button that opens it, the panel beside the table, and its columns. */
export const ROW_CSS = `
${TITLE_CELL} { position: relative; }
${TITLE_CELL} .nn-open-row { position: absolute; top: 3px; right: 2px; display: inline-flex; align-items: center; gap: 4px; min-height: 24px; margin: 0; padding: 0 6px; border: 1px solid var(--nn-border); border-radius: ${radii.sm}; background: var(--nn-background); opacity: 0; }
.nn-open-row::after { content: 'Open'; content: 'Open' / ''; }
${TITLE_CELL}:is(:hover, :focus, :focus-within) .nn-open-row { opacity: 1; }
${TITLE_CELL} .nn-open-row:hover { background: var(--nn-surface); color: var(--nn-text); }
@media (hover: none) {
  ${TITLE_CELL} { padding-right: 76px; }
  ${TITLE_CELL} .nn-open-row { opacity: 1; }
}

.nn-row-panel { position: absolute; inset: 0 0 0 auto; z-index: 30; display: flex; flex-direction: column; width: min(560px, 100%); border-left: 1px solid var(--nn-line); outline: none; background: var(--nn-background); box-shadow: var(--nn-shadow); }
.nn-row-panel-bar { display: flex; flex: none; align-items: center; gap: ${spacing[1]}; height: 48px; padding: 0 ${spacing[3]}; }
.nn-row-panel-bar .nn-status-slot { flex: 0 1 auto; margin-left: auto; }
.nn-shell .nn-row-panel-bar button[aria-disabled='true'] { background: transparent; cursor: default; opacity: 0.45; }
.nn-row-panel-content { flex: 1; min-height: 0; overflow: auto; padding: 0 48px 96px; }
.nn-row-panel .nn-title { margin-top: ${spacing[4]}; }
.nn-row-panel .nn-title textarea { font-size: ${fontSizes.xxl}; }

.nn-row-head { margin-bottom: ${spacing[4]}; padding-bottom: ${spacing[3]}; border-bottom: 1px solid var(--nn-line); }
.nn-page .nn-row-head .nn-title { margin-top: 0; }
.nn-page:has(.nn-row-head) { padding-top: 56px; }
.nn-row-properties { width: 100%; border-collapse: collapse; table-layout: fixed; }
.nn-row-properties th { width: 160px; padding: 6px ${spacing[2]} 6px 0; overflow-wrap: anywhere; color: var(--nn-text-muted); font-weight: 400; text-align: left; vertical-align: top; }
.nn-row-properties td { height: 34px; padding: 6px ${spacing[2]}; border-radius: ${radii.sm}; vertical-align: top; }
.nn-row-properties td:hover:not([aria-disabled='true']) { background: var(--nn-hover); }
.nn-row-properties td:empty::before { content: 'Empty'; color: var(--nn-text-muted); }
.nn-row-head .nn-cell-failure { margin-bottom: ${spacing[2]}; }

@media (min-width: 1100px) {
  .nn-row-panel { width: min(560px, 50%); box-shadow: none; }
  .nn-shell > main:has(.nn-row-panel) > .nn-scroll { margin-right: min(560px, 50%); }
}
@media (max-width: 768px) {
  .nn-row-panel { width: 100%; border: 0; }
  .nn-row-panel-content { padding: 0 ${spacing[4]} 96px; }
  .nn-page:has(.nn-row-head) { padding-top: ${spacing[4]}; }
  .nn-row-properties th { width: 40%; }
  .nn-row-properties td { height: 40px; }
  /* The panel covers these, so the keyboard must not reach them. */
  .nn-shell > main:has(.nn-row-panel) > :is(.nn-topbar, .nn-scroll) { visibility: hidden; }
}
`;
