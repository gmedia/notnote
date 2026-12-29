import { fontSizes, radii, spacing } from '@notnote/ui';

/** The database panel is styled from outside, by its accessible names and test IDs. */
const PANEL = `.nn-database section[aria-label='Databases']`;

export const DATABASE_CSS = `
.nn-database { max-width: 960px; margin: ${spacing[6]} auto 0; }
${PANEL} { display: flex; flex-wrap: wrap; align-items: center; gap: ${spacing[3]}; }
${PANEL} > div:not([data-testid='database-board']):has(form, table), ${PANEL} > form,
${PANEL} > [data-testid='database-board'], ${PANEL} > [role='alert'] { flex-basis: 100%; min-width: 0; }
${PANEL} > form[aria-label='Rename database'] { flex-basis: auto; margin-left: ${spacing[2]}; }
.nn-shell ${PANEL} form[aria-label='Rename database'] input { width: 180px; }
.nn-shell ${PANEL} button:not([aria-pressed]) { min-height: 28px; padding: 0 8px; font-size: 13px; }
.nn-shell ${PANEL} form input:not([type='checkbox']), .nn-shell ${PANEL} select, .nn-shell ${PANEL} div > input { height: 28px; font-size: 13px; }
.nn-shell ${PANEL} form[aria-label='Saved views'] input { width: 136px; }
.nn-shell ${PANEL} form[aria-label='Saved views'] { gap: 6px; }
${PANEL} form { display: flex; flex-wrap: wrap; align-items: center; gap: ${spacing[2]}; }
${PANEL} form > [role='alert'], ${PANEL} form > [role='region'] { flex-basis: 100%; }
.nn-shell ${PANEL} #database-select { height: 40px; max-width: 100%; field-sizing: content; border-color: transparent; font-family: var(--nn-serif); font-size: ${fontSizes.xl}; font-weight: 700; }
.nn-shell ${PANEL} #database-select:hover { background: var(--nn-hover); }
.nn-shell ${PANEL} button[aria-pressed] { border-color: transparent; color: var(--nn-text-muted); }
.nn-shell ${PANEL} button[aria-pressed='true'] { background: var(--nn-active); color: var(--nn-text); font-weight: 600; }
${PANEL} > div:has(> button[aria-pressed]) { display: flex; gap: 2px; margin-left: auto; }
${PANEL} [data-testid='export-progress'] { margin: 0 ${spacing[2]}; }
${PANEL} > div:not([data-testid='database-board']) > div { display: flex; flex-wrap: wrap; align-items: center; gap: ${spacing[2]}; margin: ${spacing[3]} 0; }
${PANEL} [data-testid='db-rows-count'] { margin-left: auto; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
${PANEL} [data-testid='db-rows-count']::after { content: ' rows shown'; }
${PANEL} [data-testid='db-rows-more'] { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
${PANEL} form[aria-label='Add row'] { padding: ${spacing[2]} 0; }
${PANEL} table { width: 100%; margin: ${spacing[2]} 0; border-collapse: collapse; }
${PANEL} th, ${PANEL} td { min-width: 130px; padding: ${spacing[1]} ${spacing[2]}; border: 1px solid var(--nn-line); border-width: 1px 0; text-align: left; vertical-align: middle; }
${PANEL} th { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; font-weight: 600; white-space: nowrap; }
.nn-shell ${PANEL} th button { width: 22px; min-height: 22px; margin-left: 2px; padding: 0; border: 0; background: transparent; }
.nn-shell ${PANEL} th button:disabled { opacity: 0.2; }
${PANEL} td[data-column='actions'] { white-space: nowrap; }
.nn-shell ${PANEL} td button { min-height: 24px; margin-right: ${spacing[1]}; padding: 0 ${spacing[2]}; border-color: transparent; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
${PANEL} label { display: inline-flex; align-items: center; gap: ${spacing[2]}; color: var(--nn-text-muted); }
${PANEL} [data-testid='database-board'] { display: flex; flex-wrap: wrap; align-items: center; gap: ${spacing[2]}; }
${PANEL} [data-testid='board-status'] { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
${PANEL} [data-testid='board-total-count'] { margin-left: auto; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
${PANEL} [data-testid='board-total-count']::after { content: ' cards'; }
${PANEL} [data-testid='board-columns'] { display: flex; flex-basis: 100%; gap: ${spacing[3]}; overflow-x: auto; align-items: flex-start; padding-bottom: ${spacing[2]}; }
.nn-shell ${PANEL} [data-testid='board-column'] { display: flex; flex: none; flex-wrap: wrap; align-items: baseline; gap: ${spacing[2]}; width: 240px; padding: ${spacing[2]}; border-radius: ${radii.md}; background: var(--nn-surface); }
${PANEL} [data-testid='board-column'] h3 { font-size: ${fontSizes.sm}; }
${PANEL} [data-testid='board-column-count'] { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
${PANEL} [data-testid='board-card'] { flex-basis: 100%; padding: ${spacing[2]} ${spacing[3]}; border: 1px solid var(--nn-line); border-radius: ${radii.sm}; background: var(--nn-background); overflow-wrap: anywhere; }
${PANEL}:has(table) > form[aria-label='Create database'] { order: 1; margin-top: ${spacing[6]}; padding-top: ${spacing[4]}; border-top: 1px solid var(--nn-line); }
${PANEL} > form[aria-label='Create database']::before { content: 'New database'; flex-basis: 100%; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; font-weight: 600; }
@media (max-width: 768px) {
  .nn-database { margin-top: ${spacing[3]}; }
  ${PANEL} table { display: block; overflow-x: auto; }
  ${PANEL} > form[aria-label='Rename database'] { margin-left: 0; }
  .nn-shell ${PANEL} form input:not([type='checkbox']) { flex: 1 1 140px; }
  ${PANEL} > div:has(> button[aria-pressed]) { margin-left: 0; }
}
.nn-bulk-bar { position: sticky; bottom: 0; padding: 8px; border-top: 1px solid var(--nn-border); background: var(--nn-background); }
`;
