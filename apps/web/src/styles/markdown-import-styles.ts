import { fontSizes, radii, spacing } from '@notnote/ui';

/** The Markdown import prompt and its non-modal panel. */
export const MARKDOWN_IMPORT_CSS = `
.nn-markdown-prompt { display: flex; flex-wrap: wrap; align-items: center; gap: ${spacing[2]}; margin-top: ${spacing[4]}; color: var(--nn-text-muted); font-size: ${fontSizes.sm}; }
.nn-markdown-prompt p { margin: 0; }
.nn-markdown-prompt-empty-page { margin: 0 0 ${spacing[3]}; padding: ${spacing[2]} ${spacing[3]}; border: 1px dashed var(--nn-border); border-radius: ${radii.md}; font-size: ${fontSizes.xs}; }
.nn-shell .nn-markdown-prompt button { display: inline-flex; align-items: center; gap: ${spacing[2]}; }
.nn-markdown-panel { position: fixed; right: ${spacing[4]}; bottom: ${spacing[4]}; z-index: 46; display: flex; flex-direction: column; gap: ${spacing[2]}; width: min(360px, calc(100vw - 32px)); max-height: min(70dvh, 560px); padding: ${spacing[3]}; overflow: auto; border: 1px solid var(--nn-line); border-radius: ${radii.lg}; background: var(--nn-background); box-shadow: var(--nn-shadow); color: var(--nn-text); font-size: ${fontSizes.xs}; }
.nn-markdown-panel-header { display: flex; align-items: center; justify-content: space-between; gap: ${spacing[2]}; }
.nn-markdown-panel h2 { font-size: ${fontSizes.sm}; font-weight: 600; }
.nn-markdown-panel input[type='file'] { width: 100%; max-width: 100%; height: auto; min-height: 34px; padding: ${spacing[1]}; font-size: ${fontSizes.xs}; }
.nn-markdown-panel input[type='file']::file-selector-button { margin-right: ${spacing[2]}; padding: ${spacing[1]} ${spacing[2]}; border: 1px solid var(--nn-border); border-radius: ${radii.sm}; background: var(--nn-background); color: var(--nn-text); font: inherit; cursor: pointer; }
.nn-markdown-drop { display: flex; align-items: center; justify-content: center; min-height: 48px; padding: ${spacing[2]}; border: 1px dashed var(--nn-border); border-radius: ${radii.md}; color: var(--nn-text-muted); text-align: center; }
.nn-markdown-drop[data-dragging='true'] { border-color: var(--nn-accent); background: var(--nn-hover); color: var(--nn-text); }
.nn-markdown-actions { display: flex; flex-wrap: wrap; align-items: center; gap: ${spacing[2]}; }
.nn-markdown-results { display: flex; flex-direction: column; gap: ${spacing[1]}; }
.nn-markdown-result { padding: ${spacing[1]} ${spacing[2]}; border-radius: ${radii.sm}; background: var(--nn-hover); overflow-wrap: break-word; }
.nn-markdown-result[data-status='failed'], .nn-markdown-result[data-status='refused'] { border-left: 3px solid var(--nn-danger); }
.nn-markdown-result[data-status='cancelled'] { border-left: 3px solid var(--nn-text-muted); }
.nn-markdown-unsupported { margin-top: ${spacing[1]}; color: var(--nn-text-muted); }
.nn-markdown-unsupported p { margin: 0; }
.nn-markdown-unsupported ul { margin: 0; padding-left: ${spacing[3]}; list-style: disc; }
@media (max-width: 768px) {
  .nn-markdown-panel { right: ${spacing[2]}; bottom: ${spacing[2]}; left: ${spacing[2]}; width: auto; max-height: 70dvh; }
}
`;
