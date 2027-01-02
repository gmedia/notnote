import { fontSizes, radii, spacing } from '@notnote/ui';

export const OVERLAY_CSS = `
.nn-menu { position: fixed; z-index: 50; max-height: calc(100dvh - 16px); overflow-y: auto; padding: ${spacing[1]}; border-radius: ${radii.md}; background: var(--nn-background); box-shadow: var(--nn-shadow); color: var(--nn-text); font-weight: 400; }
.nn-shell .nn-menu-item { display: flex; align-items: center; gap: ${spacing[2]}; width: 100%; min-height: 30px; padding: ${spacing[1]} ${spacing[2]}; border: 0; border-radius: ${radii.sm}; background: transparent; text-align: left; }
.nn-shell .nn-menu-item:hover, .nn-shell .nn-menu-item:focus-visible { background: var(--nn-hover); outline: none; }
.nn-shell .nn-menu-item:focus-visible { box-shadow: inset 0 0 0 2px var(--nn-accent); }
.nn-shell .nn-menu-item[data-tone='danger'] { color: var(--nn-danger); }
.nn-shell .nn-menu-item[data-group-start] { position: relative; margin-top: 9px; }
.nn-menu-item[data-group-start]::before { position: absolute; top: -5px; right: 0; left: 0; border-top: 1px solid var(--nn-line); content: ''; }

.nn-modal { width: min(440px, calc(100vw - 32px)); max-height: min(640px, calc(100dvh - 48px)); margin: 14vh auto auto; padding: 0; overflow: auto; border: 0; border-radius: ${radii.lg}; background: var(--nn-background); box-shadow: var(--nn-shadow); color: var(--nn-text); text-align: left; }
.nn-modal::backdrop { background: rgb(0 0 0 / 0.36); }
.nn-modal[open] { animation: nn-rise 140ms ease-out; }
@keyframes nn-rise { from { opacity: 0; translate: 0 6px; } }
.nn-modal-body { display: flex; flex-direction: column; gap: ${spacing[3]}; padding: ${spacing[4]} 20px 20px; }
.nn-modal h2 { font-size: ${fontSizes.md}; font-weight: 600; overflow-wrap: anywhere; }
.nn-modal h3 { margin-top: ${spacing[2]}; padding-top: ${spacing[4]}; border-top: 1px solid var(--nn-line); font-size: ${fontSizes.sm}; }
.nn-modal-header { display: flex; align-items: center; justify-content: space-between; gap: ${spacing[2]}; }
.nn-dialog-form, .nn-field { display: flex; flex-direction: column; gap: ${spacing[1]}; }
.nn-dialog-form { gap: ${spacing[3]}; }
.nn-field label { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; font-weight: 600; }
.nn-field-row { display: flex; flex-wrap: wrap; align-items: flex-end; gap: ${spacing[2]}; }
.nn-field-row .nn-field { flex: 1; }
.nn-modal form[aria-label='Rename workspace'] { display: flex; flex-wrap: wrap; gap: ${spacing[2]}; }
.nn-modal form[aria-label='Rename workspace'] input { flex: 1; }
.nn-shell .nn-input { width: 100%; }
.nn-shell .nn-notion-import, .nn-shell .nn-sample-import { display: flex; flex-direction: column; gap: ${spacing[2]}; min-width: 0; }
.nn-shell .nn-notion-import h4, .nn-shell .nn-sample-import h4 { font-size: ${fontSizes.sm}; font-weight: 600; overflow-wrap: anywhere; }
.nn-shell .nn-sample-import { margin-top: ${spacing[2]}; padding-top: ${spacing[3]}; border-top: 1px solid var(--nn-line); }
.nn-shell .nn-notion-import-hint { font-size: ${fontSizes.xs}; overflow-wrap: anywhere; }
.nn-shell .nn-notion-import input[type='file'] { width: 100%; max-width: 100%; height: auto; min-height: 34px; padding: ${spacing[1]}; font-size: ${fontSizes.xs}; }
.nn-shell .nn-notion-import input[type='file']::file-selector-button { margin-right: ${spacing[2]}; padding: ${spacing[1]} ${spacing[2]}; border: 1px solid var(--nn-border); border-radius: ${radii.sm}; background: var(--nn-background); color: var(--nn-text); font: inherit; cursor: pointer; }
.nn-shell a.nn-button { display: inline-flex; align-items: center; justify-content: center; color: var(--nn-text); text-decoration: none; }
.nn-shell .nn-notion-result { display: flex; flex-direction: column; gap: ${spacing[2]}; min-width: 0; }
.nn-shell .nn-notion-counts { display: grid; grid-template-columns: 1fr auto; gap: ${spacing[1]} ${spacing[3]}; font-size: ${fontSizes.xs}; }
.nn-shell .nn-notion-counts dt, .nn-shell .nn-notion-counts dd { margin: 0; }
.nn-shell .nn-notion-counts dd { font-weight: 600; }
.nn-shell .nn-notion-warnings { display: flex; flex-direction: column; gap: ${spacing[1]}; min-width: 0; font-size: ${fontSizes.xs}; }
.nn-shell .nn-notion-warnings ul { display: flex; flex-direction: column; gap: ${spacing[1]}; max-height: 180px; padding-left: ${spacing[3]}; overflow-y: auto; list-style: disc; }
.nn-shell .nn-notion-warnings li { overflow-wrap: anywhere; }
.nn-dialog-actions { display: flex; justify-content: flex-end; gap: ${spacing[2]}; }
.nn-shell .nn-button-destructive { min-height: 30px; padding: ${spacing[1]} ${spacing[3]}; border: 1px solid var(--nn-danger); border-radius: ${radii.sm}; background: var(--nn-danger); color: var(--nn-background); }
.nn-shell .nn-button-destructive:not(:disabled):hover { background: color-mix(in srgb, var(--nn-danger) 86%, var(--nn-text)); }
.nn-options { max-height: 300px; overflow: auto; }
.nn-option { display: flex; align-items: center; gap: ${spacing[2]}; min-height: 32px; padding: ${spacing[1]} ${spacing[2]}; border-radius: ${radii.sm}; cursor: pointer; }
.nn-option[aria-selected='true'] { background: var(--nn-active); }
.nn-option-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nn-option-path { margin-left: auto; overflow: hidden; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; text-overflow: ellipsis; white-space: nowrap; }

.nn-palette { position: fixed; width: min(620px, calc(100vw - 24px)); margin-top: 12vh; }
.nn-palette .nn-modal-body { position: relative; gap: 0; padding: ${spacing[2]}; }
.nn-shell .nn-palette-close { position: absolute; top: 12px; right: ${spacing[2]}; }
.nn-palette form { display: flex; align-items: center; gap: ${spacing[2]}; margin-right: 36px; padding: ${spacing[1]} ${spacing[2]}; color: var(--nn-text-muted); }
.nn-palette input[type='search']::-webkit-search-cancel-button { display: none; }
.nn-shell .nn-palette input { flex: 1; height: 36px; padding: 0; border: 0; outline: none; color: var(--nn-text); font-size: ${fontSizes.md}; }
.nn-palette [data-testid='page-search-status'] { padding: 0 ${spacing[3]}; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
.nn-palette [data-testid='page-search-status'][data-state='done'] { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.nn-palette [data-testid='page-search-results'] { max-height: 320px; overflow: auto; border-top: 1px solid var(--nn-line); }
.nn-palette [data-testid='page-search-results']:not(:empty) { margin-top: ${spacing[1]}; padding-top: ${spacing[1]}; }
.nn-palette [data-testid='page-search-results']:empty { border: 0; }
.nn-palette li { color: var(--nn-text-muted); }
.nn-shell .nn-palette li button { display: flex; align-items: center; gap: ${spacing[2]}; }
.nn-palette li:not(:has(button)) { padding: ${spacing[2]} ${spacing[3]}; }
.nn-shell .nn-palette li button { width: 100%; min-height: 34px; border: 0; color: var(--nn-text); overflow: hidden; text-align: left; text-overflow: ellipsis; }
.nn-search-result { display: flex; flex: 1; flex-direction: column; min-width: 0; }
.nn-search-snippet { display: -webkit-box; overflow: hidden; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; line-height: 1.4; white-space: normal; overflow-wrap: anywhere; -webkit-box-orient: vertical; -webkit-line-clamp: 3; }
.nn-shell .nn-palette li button:focus-visible { background: var(--nn-hover); outline-offset: -2px; }

.nn-share { position: absolute; top: 46px; right: ${spacing[3]}; z-index: 40; width: min(380px, calc(100% - 24px)); max-height: calc(100% - 58px); overflow: auto; padding: ${spacing[4]}; border-radius: ${radii.md}; background: var(--nn-background); box-shadow: var(--nn-shadow); }
.nn-share h2 { margin-bottom: ${spacing[3]}; font-size: ${fontSizes.sm}; font-weight: 600; }
.nn-share form { display: flex; gap: ${spacing[2]}; }
.nn-share form input { flex: 1; }
.nn-share :is([data-testid='grant-status'], [data-testid='group-grant-status']):empty { display: none; }
.nn-share :is([data-testid='grant-status'], [data-testid='group-grant-status']) { margin-top: ${spacing[2]}; }
.nn-share :is([data-testid='grant-status'], [data-testid='group-grant-status'])[data-state='error'] { color: var(--nn-danger); }
.nn-share section { margin-top: ${spacing[4]}; padding-top: ${spacing[3]}; border-top: 1px solid var(--nn-line); }
.nn-share form[aria-label='Set group grant'] { flex-wrap: wrap; }
.nn-share form[aria-label='Set group grant'] select:first-child { flex: 1 1 140px; }
.nn-share :is([data-testid='page-group-grants-list'], [data-testid='page-group-grants-empty'], section > p) { margin-top: ${spacing[2]}; }
.nn-share [data-testid='page-group-grants-list']:empty { display: none; }
.nn-share section > [role='alert'] { margin-top: ${spacing[2]}; }
.nn-share section h2 { margin-bottom: ${spacing[1]}; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
.nn-share :is([data-testid='page-grants-status'], [data-testid='page-group-grants-status']):empty { display: none; }
.nn-share :is([data-testid='page-grant-row'], [data-testid='page-group-grant-row']) { display: flex; flex-wrap: wrap; align-items: center; gap: ${spacing[2]}; padding: ${spacing[1]} 0; }
.nn-share :is([data-testid='page-grant-row'], [data-testid='page-group-grant-row']) > span:first-child { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nn-share :is([data-testid='page-grant-level'], [data-testid='page-group-grant-level']) { color: var(--nn-text-muted); }
.nn-share :is([data-testid='page-grants-empty'], [data-testid='page-group-grants-empty']) { color: var(--nn-text-muted); }

section[aria-label='Import Notion'] { display: flex; flex-direction: column; align-items: flex-start; gap: ${spacing[2]}; }
section[aria-label='Import Notion'] [data-testid='import-status']:empty { display: none; }
[data-testid='import-unmigratable-notice'] { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
[data-testid='import-fidelity-report'] { width: 100%; }
[data-testid='import-fidelity-report'] dl { display: grid; grid-template-columns: 1fr auto; gap: 2px ${spacing[4]}; margin: ${spacing[2]} 0; }
[data-testid='import-fidelity-report'] dt { color: var(--nn-text-muted); }
[data-testid='import-fidelity-report'] dd { margin: 0; font-variant-numeric: tabular-nums; text-align: right; }
[data-testid='import-fidelity-report'] h4 { margin: ${spacing[2]} 0 2px; }
`;
