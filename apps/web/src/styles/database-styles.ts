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
${PANEL} table { width: 100%; margin: ${spacing[2]} 0; border-collapse: collapse; }
${PANEL} th, ${PANEL} td { min-width: 130px; padding: ${spacing[1]} ${spacing[2]}; border: 1px solid var(--nn-line); border-width: 1px 0; text-align: left; vertical-align: middle; }
${PANEL} th { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; font-weight: 600; white-space: nowrap; }
.nn-shell ${PANEL} th button { width: 22px; min-height: 22px; margin-left: 2px; padding: 0; border: 0; background: transparent; }
.nn-shell ${PANEL} th button:disabled { opacity: 0.2; }
${PANEL} td[data-column='actions'] { white-space: nowrap; }
.nn-shell ${PANEL} td button { min-height: 24px; margin-right: ${spacing[1]}; padding: 0 ${spacing[2]}; border-color: transparent; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
${PANEL} label { display: inline-flex; align-items: center; gap: ${spacing[2]}; color: var(--nn-text-muted); }
.nn-add-column-description { flex-basis: 100%; margin: 0; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
${PANEL} [data-testid='database-board'] { position: relative; display: flex; flex-wrap: wrap; align-items: center; gap: ${spacing[2]}; }
${PANEL} [data-testid='board-status'] { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
${PANEL} [data-testid='board-total-count'] { margin-left: auto; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
${PANEL} [data-testid='board-total-count']::after { content: ' cards'; }
${PANEL} [data-testid='board-columns'] { display: flex; flex-basis: 100%; min-width: 0; gap: ${spacing[3]}; overflow-x: auto; align-items: flex-start; padding: ${spacing[1]} 0 ${spacing[2]}; }
.nn-shell ${PANEL} [data-testid='board-column'] { display: flex; flex: none; flex-direction: column; flex-wrap: nowrap; align-items: stretch; gap: ${spacing[2]}; width: 248px; padding: ${spacing[2]}; border: 1px solid transparent; border-radius: ${radii.md}; background: var(--nn-surface); }
.nn-shell ${PANEL} [data-testid='board-column'][data-drop-target='true'] { border-color: var(--nn-accent); background: color-mix(in srgb, var(--nn-accent) 7%, var(--nn-surface)); }
.nn-board-column-head { display: flex; align-items: center; gap: ${spacing[1]}; min-height: 26px; padding: 0 ${spacing[1]}; }
${PANEL} [data-testid='board-column'] h3 { flex: 1 1 auto; min-width: 0; overflow: hidden; font-size: ${fontSizes.sm}; font-weight: 600; color: var(--nn-text); text-overflow: ellipsis; white-space: nowrap; }
${PANEL} [data-testid='board-column-count'] { flex: none; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; font-variant-numeric: tabular-nums; }
.nn-shell ${PANEL} button[data-testid='board-column-toggle'] { width: 24px; min-width: 24px; min-height: 24px; height: 24px; padding: 0; }
.nn-board-cards { display: flex; flex-direction: column; gap: ${spacing[2]}; width: 100%; }
${PANEL} [data-testid='board-card'] { display: flex; flex-direction: column; gap: ${spacing[1]}; width: 100%; min-height: 36px; padding: ${spacing[2]} ${spacing[3]}; border: 1px solid var(--nn-border); border-radius: ${radii.sm}; background: var(--nn-background); box-shadow: 0 1px 1px rgb(0 0 0 / 0.04); cursor: grab; touch-action: none; user-select: none; overflow-wrap: break-word; }
${PANEL} [data-testid='board-card']:hover { background: var(--nn-hover); }
${PANEL} [data-testid='board-card'][data-picked='true'] { outline: 2px solid var(--nn-accent); outline-offset: 1px; border-color: var(--nn-accent); cursor: grabbing; }
${PANEL} [data-testid='board-card'][data-dragging='true'] { opacity: 0.55; cursor: grabbing; }
.nn-board-card-title { font-size: ${fontSizes.sm}; font-weight: 500; line-height: 1.4; color: var(--nn-text); }
.nn-board-card-values { display: flex; flex-direction: column; gap: 2px; }
.nn-board-card-value { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; line-height: 1.35; overflow-wrap: break-word; }
.nn-board-title-edit { display: flex; flex-direction: column; gap: ${spacing[1]}; width: 100%; }
.nn-shell ${PANEL} [data-testid='board-card-title-input'] { width: 100%; }
.nn-shell ${PANEL} button[data-testid='board-column-new'] { display: flex; align-items: center; justify-content: flex-start; width: 100%; border-color: transparent; color: var(--nn-text-muted); text-align: left; }
.nn-shell ${PANEL} button[data-testid='board-column-new']:not(:disabled):hover { color: var(--nn-text); }
.nn-board-more { display: flex; flex-basis: 100%; flex-wrap: wrap; align-items: center; gap: ${spacing[2]}; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
.nn-board-more [role='alert'] { flex-basis: 100%; }
${PANEL} [data-testid='database-board'] > [role='alert'] { flex-basis: 100%; }
.nn-board-row-panel-slot { position: relative; flex-basis: 100%; min-height: 320px; }
${PANEL}:has(table) > form[aria-label='Create database'] { order: 1; margin-top: ${spacing[6]}; padding-top: ${spacing[4]}; border-top: 1px solid var(--nn-line); }
${PANEL} > form[aria-label='Create database']::before { content: 'New database'; flex-basis: 100%; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; font-weight: 600; }
${PANEL} > form[aria-label='Create database'][data-parent-id]::before { content: none; }
.nn-create-place { display: flex; flex-basis: 100%; flex-wrap: wrap; align-items: center; gap: ${spacing[1]} ${spacing[2]}; font-weight: 600; overflow-wrap: anywhere; }
.nn-shell ${PANEL} .nn-create-place button { border-color: transparent; background: transparent; color: var(--nn-text-muted); font-weight: 400; }
.nn-shell ${PANEL} .nn-create-place button:not(:disabled):hover { background: var(--nn-hover); color: var(--nn-text); }
@media (max-width: 768px) {
  .nn-database { margin-top: ${spacing[3]}; }
  ${PANEL} > form[aria-label='Rename database'] { margin-left: 0; }
  .nn-shell ${PANEL} form input:not([type='checkbox']) { flex: 1 1 140px; }
  ${PANEL} > div:has(> button[aria-pressed]) { margin-left: 0; }
  ${PANEL} [data-testid='database-board'] label { max-width: 100%; min-width: 0; }
  ${PANEL} [data-testid='board-group-select'] { max-width: 100%; }
  ${PANEL} [data-testid='board-columns'] { scroll-snap-type: x proximity; }
  .nn-shell ${PANEL} [data-testid='board-column'] { width: min(78vw, 280px); scroll-snap-align: start; }
  ${PANEL} [data-testid='board-card'] { padding: ${spacing[3]}; }
  .nn-shell ${PANEL} button[data-testid='board-column-toggle'] { width: 32px; min-width: 32px; min-height: 32px; height: 32px; }
  .nn-shell ${PANEL} button[data-testid='board-column-new'] { min-height: 36px; }
}
.nn-bulk-bar { position: sticky; bottom: 0; padding: 8px; border-top: 1px solid var(--nn-border); background: var(--nn-background); }
`;
