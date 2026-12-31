import { fontSizes, radii, spacing } from '@notnote/ui';

/** The trash dialog, the message with `Undo` and the message of an export. */
export const TRASH_CSS = `
.nn-trash { width: min(600px, calc(100vw - 24px)); margin-top: 10vh; max-height: min(720px, calc(100dvh - 96px)); }
.nn-trash-list:empty { display: none; }
.nn-trash-entry { display: grid; grid-template-columns: ${spacing[4]} minmax(0, 1fr) auto; column-gap: ${spacing[2]}; align-items: start; padding: ${spacing[3]} 0; border-top: 1px solid var(--nn-line); }
.nn-trash-entry .nn-row-glyph { height: 21px; align-items: center; color: var(--nn-text-muted); }
.nn-trash-text { display: flex; flex-direction: column; min-width: 0; }
.nn-trash-name { overflow-wrap: anywhere; font-weight: 600; }
.nn-trash-meta { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
.nn-trash-warning { margin-top: ${spacing[1]}; padding: ${spacing[1]} ${spacing[2]}; border-radius: ${radii.sm}; background: var(--nn-yellow-background); color: var(--nn-text); font-size: ${fontSizes.xs}; }
.nn-trash-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: ${spacing[1]}; }
.nn-shell .nn-button-quiet-danger { border-color: transparent; color: var(--nn-danger); }
.nn-trash-note { padding: ${spacing[2]} 0; }
.nn-trash-note button { margin-top: ${spacing[2]}; }

.nn-toast { position: fixed; right: 0; bottom: ${spacing[6]}; left: 0; z-index: 45; display: flex; align-items: center; gap: ${spacing[2]}; width: max-content; margin: 0 auto; max-width: min(480px, calc(100vw - 24px)); padding: ${spacing[2]} ${spacing[2]} ${spacing[2]} ${spacing[4]}; border-radius: ${radii.md}; background: var(--nn-background); box-shadow: var(--nn-shadow); animation: nn-rise 140ms ease-out; }
.nn-toast p { min-width: 0; overflow-wrap: anywhere; }
.nn-toast [data-state='undo-failed'] { color: var(--nn-danger); }
.nn-shell .nn-toast-action { min-height: 30px; padding: 0 ${spacing[3]}; border: 0; border-radius: ${radii.sm}; background: var(--nn-hover); font-weight: 600; }
.nn-shell .nn-toast-action:hover { background: var(--nn-active); }

.nn-export-notice { position: fixed; right: ${spacing[4]}; bottom: ${spacing[4]}; z-index: 44; display: flex; align-items: flex-start; gap: ${spacing[2]}; max-width: min(400px, calc(100vw - 32px)); padding: ${spacing[2]} ${spacing[2]} ${spacing[2]} ${spacing[4]}; border-radius: ${radii.md}; background: var(--nn-background); box-shadow: var(--nn-shadow); white-space: normal; }
.nn-export-notice > div { min-width: 0; align-self: center; overflow-wrap: anywhere; }
.nn-export-notice > div:empty { display: none; }
.nn-shell .nn-export-notice[data-empty] { width: 0; height: 0; padding: 0; overflow: hidden; box-shadow: none; }

@media (max-width: 768px) {
  .nn-trash-entry { grid-template-columns: ${spacing[4]} minmax(0, 1fr); }
  .nn-trash-actions { grid-column: 2; justify-content: flex-start; margin-top: ${spacing[2]}; }
  .nn-toast { bottom: ${spacing[3]}; width: calc(100vw - 24px); }
  .nn-toast p { flex: 1; }
  .nn-shell .nn-toast-action { min-height: 40px; }
}
`;
