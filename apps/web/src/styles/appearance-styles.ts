import { fontSizes, radii, spacing } from '@notnote/ui';

/** Page icons, covers and the emoji picker. */
export const APPEARANCE_CSS = `
.nn-page-emoji { display: inline-grid; flex: none; place-items: center; width: 16px; height: 16px; font-size: 14px; line-height: 1; }
.nn-crumb-emoji { margin-right: ${spacing[1]}; }

.nn-cover { position: relative; height: 220px; margin: 0 -${spacing[8]}; background: var(--nn-surface); }
.nn-cover img { display: block; width: 100%; height: 100%; object-fit: cover; }
.nn-cover-actions { position: absolute; right: ${spacing[4]}; bottom: ${spacing[3]}; display: flex; gap: ${spacing[1]}; opacity: 0; transition: opacity 120ms ease; }
.nn-cover:hover .nn-cover-actions, .nn-cover-actions:focus-within { opacity: 1; }
.nn-shell .nn-overlay-button { min-height: 28px; padding: 0 ${spacing[3]}; border: 1px solid var(--nn-line); border-radius: ${radii.sm}; background: var(--nn-background); color: var(--nn-text); font-size: ${fontSizes.xs}; }
.nn-shell .nn-overlay-button:hover { background: var(--nn-surface); }

.nn-page-head { position: relative; margin: 0 0 ${spacing[3]}; padding-top: ${spacing[6]}; }
.nn-page-head .nn-title { margin: 0; }
.nn-page-icon-line { display: flex; height: 80px; margin-bottom: ${spacing[1]}; }
.nn-shell .nn-page-icon { display: inline-grid; place-items: center; min-width: 80px; height: 80px; padding: 0; border: 0; border-radius: ${radii.md}; background: transparent; font-size: 68px; line-height: 1; }
.nn-page[data-cover] .nn-page-head { padding-top: 0; }
.nn-page[data-cover] .nn-page-icon-line { position: relative; z-index: 1; margin-top: -40px; }
.nn-appearance-actions { display: flex; gap: ${spacing[1]}; align-items: center; height: ${spacing[8]}; margin-left: -${spacing[2]}; opacity: 0; transition: opacity 120ms ease; }
.nn-appearance-actions:empty { height: ${spacing[2]}; }
.nn-page-head:hover .nn-appearance-actions, .nn-page-head:focus-within .nn-appearance-actions { opacity: 1; }
.nn-shell .nn-appearance-actions button, .nn-shell .nn-cover-broken button { display: inline-flex; align-items: center; gap: ${spacing[1]}; min-height: 28px; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
.nn-cover-broken { display: flex; flex-wrap: wrap; gap: ${spacing[1]}; align-items: center; margin-bottom: ${spacing[2]}; font-size: ${fontSizes.xs}; }
.nn-page-head > [role='alert'] { margin-bottom: ${spacing[2]}; }
.nn-cover-note { font-size: ${fontSizes.xs}; }

.nn-picker { width: min(440px, calc(100vw - 24px)); }
.nn-header-actions { display: flex; align-items: center; gap: ${spacing[1]}; }
.nn-emoji-categories { display: flex; flex: none; gap: 2px; margin: -${spacing[1]} 0; overflow-x: auto; }
.nn-shell .nn-emoji-categories button { flex: none; padding: ${spacing[1]} 2px; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
.nn-emoji-scroll { position: relative; height: 280px; overflow-y: auto; overscroll-behavior: contain; }
.nn-emoji-heading { position: sticky; top: 0; z-index: 1; padding: ${spacing[1]} 0; background: var(--nn-background); color: var(--nn-text-muted); font-size: ${fontSizes.xs}; font-weight: 600; }
.nn-emoji-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(40px, 1fr)); }
.nn-shell .nn-emoji-choice { display: inline-grid; place-items: center; height: 40px; padding: 0; border: 0; border-radius: ${radii.sm}; background: transparent; font-size: 22px; line-height: 1; scroll-margin-top: ${spacing[8]}; }
.nn-shell .nn-emoji-choice:hover, .nn-shell .nn-emoji-choice:focus-visible { background: var(--nn-hover); }

@media (hover: none) {
  .nn-appearance-actions, .nn-cover-actions { opacity: 1; }
}
@media (max-width: 768px) {
  .nn-cover { height: 140px; margin: 0 -${spacing[4]}; }
  .nn-page-head { padding-top: ${spacing[1]}; }
  .nn-appearance-actions { height: 40px; }
  .nn-shell .nn-appearance-actions button, .nn-shell .nn-cover-broken button, .nn-shell .nn-overlay-button { min-height: 40px; }
  .nn-shell .nn-emoji-categories button { min-height: 40px; padding: ${spacing[1]} ${spacing[2]}; }
  .nn-cover-broken > span { flex-basis: 100%; }
}
`;
