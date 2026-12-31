import { fontSizes, radii, spacing } from '@notnote/ui';

const P = ".nn-shell .nn-database section[aria-label='Databases']";

/** Styles for view tabs, session save bar, column menu, resize handles and list layout. */
export const VIEW_TABS_CSS = `
${P} > .nn-view-tabs-bar { flex-basis: 100%; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; margin: 2px 0 ${spacing[2]}; padding-bottom: 4px; border-bottom: 1px solid var(--nn-line); }
${P} .nn-view-tabs-bar > .nn-view-tablist { display: flex; flex: 1 1 200px; flex-wrap: nowrap; align-items: center; gap: 2px; min-width: 0; margin: 0; overflow-x: auto; }
${P} .nn-view-tab-item { display: inline-flex; flex: none; align-items: center; border-radius: ${radii.sm}; }
${P} .nn-view-tab-item[data-active='true'] { background: var(--nn-hover); }
${P} button.nn-view-tab { min-height: 30px; padding: 4px 8px; border: 0; border-bottom: 2px solid transparent; border-radius: ${radii.sm} ${radii.sm} 0 0; background: transparent; color: var(--nn-text-muted); font-size: ${fontSizes.sm}; font-weight: 400; white-space: nowrap; }
${P} button.nn-view-tab:not(:disabled):hover { background: var(--nn-hover); color: var(--nn-text); }
${P} button.nn-view-tab[aria-selected='true'] { border-bottom-color: var(--nn-accent); background: transparent; color: var(--nn-text); font-weight: 600; }
.nn-view-tab-name { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nn-view-tab-dot { margin-left: 5px; color: var(--nn-accent); font-size: 16px; line-height: 1; }
${P} button.nn-view-tab-menu { width: 24px; min-height: 24px; padding: 0; margin-right: 2px; color: var(--nn-text-muted); }
${P} button.nn-view-add { flex: none; width: 28px; min-height: 28px; padding: 0; }
${P} .nn-view-tabs-bar > .nn-view-session-actions { display: flex; flex-wrap: nowrap; align-items: center; gap: ${spacing[2]}; margin: 0 0 0 auto; }
.nn-view-session-status { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; white-space: nowrap; }
${P} .nn-view-tabs-bar > [role='alert'] { flex-basis: 100%; }

${P} .nn-column-menu { display: block; margin: 0; padding: ${spacing[1]}; }
${P} th .nn-col-resize { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; vertical-align: middle; border-radius: ${radii.sm}; cursor: col-resize; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; user-select: none; }
${P} th .nn-col-resize:hover { color: var(--nn-text); background: var(--nn-hover); }

${P} .nn-view-list { flex-basis: 100%; display: flex; flex-direction: column; width: 100%; margin: ${spacing[2]} 0; padding: 0; list-style: none; }
${P} .nn-view-list-item { border-bottom: 1px solid var(--nn-line); }
${P} button.nn-view-list-line { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: ${spacing[2]} ${spacing[3]}; width: 100%; min-height: 36px; padding: ${spacing[2]}; border: 0; border-radius: ${radii.sm}; background: transparent; text-align: left; white-space: normal; }
${P} button.nn-view-list-line:not(:disabled):hover { background: var(--nn-hover); }
.nn-view-list-title { color: var(--nn-text); font-weight: 500; overflow-wrap: break-word; }
.nn-view-list-values { display: flex; flex-wrap: wrap; gap: ${spacing[3]}; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
.nn-view-list-value { overflow-wrap: break-word; }

${P} .nn-view-issue { flex-basis: 100%; display: flex; flex-wrap: wrap; align-items: center; gap: ${spacing[3]}; padding: ${spacing[3]}; border: 1px solid var(--nn-line); border-radius: ${radii.md}; background: var(--nn-surface); }
.nn-modal .nn-dialog-actions { flex-wrap: wrap; }
@media (max-width: 768px) {
  ${P} .nn-view-tabs-bar > .nn-view-tablist { flex-basis: 100%; }
  ${P} .nn-view-tabs-bar > .nn-view-session-actions { flex-wrap: wrap; margin-left: 0; }
}
`;
