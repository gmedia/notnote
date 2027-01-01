import { fontSizes, radii, spacing } from '@notnote/ui';
import { OPTION_COLOR_PALETTE } from '../property-config.js';

const colorRules = OPTION_COLOR_PALETTE.map(
  (color) => `
.nn-option-label[data-color='${color}'] { background: var(--nn-${color}-background); }
.nn-option-dot[data-color='${color}'] { background: var(--nn-${color}-text); }`,
).join('');

export const OPTION_CSS = `
.nn-option-labels { display: inline; max-width: 100%; }
.nn-option-label { display: inline-block; max-width: 100%; margin: 1px 2px 1px 0; padding: 0 6px; border-radius: ${radii.sm}; background: var(--nn-active); color: var(--nn-text); line-height: 1.5; overflow-wrap: anywhere; }
.nn-option-sep { display: inline-block; width: 0; overflow: hidden; white-space: pre; }
.nn-option-dot { display: inline-block; flex: none; width: 8px; height: 8px; border-radius: ${radii.full}; background: var(--nn-text-muted); }
${colorRules}
.nn-column-settings { width: min(560px, calc(100vw - 32px)); }
.nn-column-settings h2 { overflow-wrap: anywhere; }
.nn-column-settings-section { display: flex; flex-direction: column; gap: ${spacing[2]}; }
.nn-column-settings-section > h3 { margin-top: 0; padding-top: 0; border-top: 0; }
.nn-option-list { display: flex; flex-direction: column; gap: ${spacing[2]}; max-height: 320px; overflow-y: auto; }
.nn-option-row, .nn-option-add { display: flex; flex-wrap: wrap; align-items: center; gap: ${spacing[2]}; }
.nn-option-row input[type='text'], .nn-option-add input[type='text'] { flex: 1 1 160px; min-width: 0; }
.nn-option-row select, .nn-option-add select { flex: 0 0 auto; }
.nn-option-actions { display: flex; flex: none; align-items: center; gap: ${spacing[1]}; margin-left: auto; }
.nn-option-confirm { display: flex; flex-direction: column; gap: ${spacing[2]}; padding: ${spacing[3]}; border: 1px solid var(--nn-border); border-radius: ${radii.md}; background: var(--nn-surface); }
.nn-option-confirm p { color: var(--nn-text); font-size: ${fontSizes.sm}; }
.nn-option-confirm .nn-dialog-actions { flex-wrap: wrap; }
.nn-column-settings .nn-dialog-actions { flex-wrap: wrap; }
@media (max-width: 768px) {
  .nn-column-settings .nn-option-row input[type='text'], .nn-column-settings .nn-option-add input[type='text'] { flex-basis: 100%; }
  .nn-column-settings .nn-option-row select, .nn-column-settings .nn-option-add select { flex: 1 1 120px; min-height: 36px; }
  .nn-column-settings .nn-option-row input[type='text'], .nn-column-settings .nn-option-add input[type='text'] { min-height: 36px; }
  .nn-column-settings .nn-option-actions { margin-left: 0; }
  .nn-column-settings .nn-option-actions button { min-height: 36px; }
  .nn-shell .nn-database section[aria-label='Databases'] th button[data-column-menu] { width: 32px; min-width: 32px; min-height: 32px; height: 32px; }
}
`;
