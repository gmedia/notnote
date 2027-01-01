import { fontSizes, radii, spacing } from '@notnote/ui';

const P = ".nn-shell .nn-database section[aria-label='Databases']";

export const FORMULA_CSS = `
.nn-formula-editor { position: relative; display: flex; flex: 1 1 100%; flex-direction: column; gap: ${spacing[1]}; min-width: 0; }
.nn-shell textarea.nn-formula-input { width: 100%; min-height: 54px; padding: 6px ${spacing[2]}; border: 1px solid var(--nn-border); border-radius: ${radii.sm}; background: var(--nn-background); color: var(--nn-text); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: ${fontSizes.xs}; line-height: 1.45; resize: vertical; }
.nn-shell textarea.nn-formula-input[aria-invalid='true'] { border-color: var(--nn-danger); }
.nn-formula-suggestions { position: relative; max-height: 180px; margin: 0; padding: ${spacing[1]}; overflow-y: auto; border: 1px solid var(--nn-border); border-radius: ${radii.md}; background: var(--nn-background); box-shadow: var(--nn-shadow); }
.nn-shell .nn-formula-suggestion { display: flex; align-items: baseline; justify-content: space-between; gap: ${spacing[2]}; width: 100%; min-height: 28px; padding: ${spacing[1]} ${spacing[2]}; border: 0; border-radius: ${radii.sm}; background: transparent; color: var(--nn-text); text-align: left; }
.nn-shell .nn-formula-suggestion[data-active='true'], .nn-shell .nn-formula-suggestion:hover { background: var(--nn-hover); }
.nn-formula-suggestion-name { flex: none; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-weight: 600; }
.nn-formula-suggestion-detail { min-width: 0; overflow: hidden; color: var(--nn-text-muted); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: ${fontSizes.xs}; text-overflow: ellipsis; white-space: nowrap; }
.nn-formula-errors { display: flex; flex-direction: column; gap: ${spacing[1]}; }
.nn-formula-issue { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.nn-formula-error-expression { margin: 0; overflow-x: auto; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: ${fontSizes.xs}; white-space: pre; }
.nn-formula-error-expression mark { padding: 0 1px; border-radius: 2px; background: var(--nn-red-text); color: var(--nn-red-background); }
.nn-formula-error-message { font-size: ${fontSizes.xs}; overflow-wrap: anywhere; }
.nn-formula-help { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
.nn-formula-help summary { width: fit-content; color: var(--nn-text); cursor: pointer; }
.nn-formula-help-hint { margin: ${spacing[1]} 0; overflow-wrap: anywhere; }
.nn-formula-help-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 2px ${spacing[3]}; max-height: 200px; margin-top: ${spacing[1]}; padding: ${spacing[2]}; overflow-y: auto; border: 1px solid var(--nn-line); border-radius: ${radii.sm}; background: var(--nn-surface); }
.nn-formula-help-list li { min-width: 0; overflow-wrap: anywhere; }
.nn-formula-help-list code { margin-right: ${spacing[1]}; color: var(--nn-text); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
${P} .nn-formula-preview { display: flex; flex: 1 1 100%; flex-direction: column; gap: ${spacing[2]}; min-width: 0; margin: ${spacing[2]} 0; padding: ${spacing[3]}; border: 1px solid var(--nn-border); border-radius: ${radii.md}; background: var(--nn-surface); }
.nn-formula-preview-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: ${spacing[2]}; }
.nn-formula-preview-head h3 { color: var(--nn-text); font-size: ${fontSizes.sm}; font-weight: 600; overflow-wrap: anywhere; }
.nn-formula-preview-note { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
.nn-formula-preview-list { display: flex; flex-direction: column; gap: ${spacing[1]}; }
.nn-formula-preview-row { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: ${spacing[1]} ${spacing[3]}; min-width: 0; }
.nn-formula-preview-label { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; overflow-wrap: anywhere; }
.nn-formula-preview-value { color: var(--nn-text); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: ${fontSizes.xs}; overflow-wrap: anywhere; }
.nn-formula-preview-value[data-missing='true'] { color: var(--nn-text-muted); }
.nn-computed-error { color: var(--nn-danger); }
@media (max-width: 768px) {
  .nn-formula-suggestion { flex-direction: column; align-items: flex-start; gap: 0; }
  .nn-formula-preview-row { flex-direction: column; align-items: flex-start; }
  .nn-formula-help-list { grid-template-columns: 1fr; }
}
`;
