import { fontSizes, radii, spacing } from '@notnote/ui';

/** The dialog with the versions of a page and their differences. */
export const HISTORY_CSS = `
.nn-versions { width: min(680px, calc(100vw - 24px)); margin-top: 10vh; max-height: min(760px, calc(100dvh - 96px)); }
.nn-versions h2:focus-visible { outline: none; }
.nn-versions [role='alert'] { overflow-wrap: anywhere; }
.nn-versions-save { display: flex; align-items: center; justify-content: space-between; gap: ${spacing[4]}; }
.nn-versions-save p { min-width: 0; font-size: ${fontSizes.xs}; }
.nn-versions-save button { flex: none; }
.nn-versions-notice { padding: ${spacing[2]} ${spacing[3]}; border-radius: ${radii.sm}; background: var(--nn-yellow-background); }
.nn-versions-status { padding: ${spacing[2]} ${spacing[3]}; border-radius: ${radii.sm}; background: var(--nn-green-background); color: var(--nn-green-text); }
.nn-versions-status:empty, .nn-versions-loading:empty, .nn-version-list:empty { display: none; }
.nn-version { display: flex; flex-direction: column; gap: ${spacing[2]}; padding: ${spacing[3]} 0; border-top: 1px solid var(--nn-line); }
.nn-version:last-child { padding-bottom: 0; }
.nn-version-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: ${spacing[1]} ${spacing[3]}; }
.nn-version-text { display: flex; flex: 1 1 220px; flex-direction: column; min-width: 0; }
.nn-version-name { font-weight: 600; font-variant-numeric: tabular-nums; }
.nn-version-meta { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; overflow-wrap: anywhere; }
.nn-version-actions { display: flex; flex: none; gap: ${spacing[2]}; }
.nn-shell .nn-version .nn-quiet-button { min-height: 30px; }
.nn-shell .nn-version .nn-quiet-button:disabled { background: transparent; }
.nn-version-hint { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
.nn-version-diff { display: flex; flex-direction: column; gap: ${spacing[2]}; min-width: 0; padding: ${spacing[3]}; border-radius: ${radii.md}; background: var(--nn-surface); }
.nn-version-diff h3 { margin: 0; padding: 0; border: 0; font-size: ${fontSizes.sm}; font-weight: 600; }
.nn-diff-summary { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; font-variant-numeric: tabular-nums; }
.nn-diff-blocks { display: flex; flex-direction: column; gap: ${spacing[1]}; }
.nn-diff-block { display: grid; grid-template-columns: 64px minmax(0, 1fr); gap: 0 ${spacing[2]}; align-items: baseline; padding: ${spacing[2]}; border-radius: ${radii.sm}; background: var(--nn-background); }
.nn-diff-block[data-state='added'], .nn-diff-text ins { background: var(--nn-green-background); }
.nn-diff-block[data-state='removed'], .nn-diff-text del { background: var(--nn-red-background); }
.nn-diff-state { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; font-weight: 600; }
.nn-diff-block[data-state='added'] .nn-diff-state { color: var(--nn-green-text); }
.nn-diff-block[data-state='removed'] .nn-diff-state { color: var(--nn-red-text); }
.nn-diff-text { overflow-wrap: anywhere; white-space: pre-wrap; }
.nn-diff-text ins, .nn-diff-text del { border-radius: ${radii.sm}; }
.nn-diff-text ins { color: var(--nn-green-text); text-decoration: none; }
.nn-diff-text del { color: var(--nn-red-text); }
.nn-diff-changes { grid-column: 2; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
@media (max-width: 768px) {
  .nn-versions-save { flex-direction: column; align-items: stretch; gap: ${spacing[2]}; }
  .nn-shell .nn-versions-save button, .nn-shell .nn-version-actions button { min-height: 40px; }
  .nn-version-actions:has(> .nn-quiet-button) { margin-left: calc(-1 * ${spacing[2]}); }
  .nn-diff-block { grid-template-columns: minmax(0, 1fr); }
  .nn-diff-changes { grid-column: 1; }
}
`;
