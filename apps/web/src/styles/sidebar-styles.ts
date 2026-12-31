import { fontSizes, radii, spacing } from '@notnote/ui';

export const SIDEBAR_CSS = `
.nn-sidebar {
  display: flex;
  flex: none;
  flex-direction: column;
  width: 248px;
  padding: ${spacing[2]} 6px;
  border-right: 1px solid var(--nn-line);
  background: var(--nn-surface);
}
.nn-shell[data-sidebar='closed'] .nn-sidebar { width: 0; padding: 0; border: 0; overflow: hidden; visibility: hidden; }
.nn-shell dialog[open] { visibility: visible; }
.nn-brand { display: flex; align-items: center; gap: ${spacing[2]}; padding: 0 0 ${spacing[1]} ${spacing[2]}; }
.nn-brand h1 { flex: 1; font-family: var(--nn-serif); font-size: ${fontSizes.md}; font-weight: 700; letter-spacing: -0.01em; }
.nn-brand-mark, .nn-workspace-mark {
  display: inline-grid;
  flex: none;
  place-items: center;
  width: 16px;
  height: 16px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
}
.nn-brand-mark { background: var(--nn-text); color: var(--nn-background); font-family: var(--nn-serif); }
.nn-workspace-mark { background: var(--nn-active); color: var(--nn-text); }
.nn-shell .nn-workspace-trigger, .nn-shell .nn-nav-row {
  display: flex;
  align-items: center;
  gap: ${spacing[2]};
  width: 100%;
  height: 30px;
  min-height: 30px;
  padding: 0 ${spacing[2]};
  border: 0;
  border-radius: ${radii.sm};
  background: transparent;
  text-align: left;
}
.nn-shell .nn-workspace-trigger { font-weight: 600; }
.nn-shell .nn-nav-row { color: var(--nn-text-muted); }
.nn-shell .nn-workspace-trigger:hover, .nn-shell .nn-nav-row:not(:disabled):hover { background: var(--nn-hover); }
.nn-shell .nn-nav-row[aria-current='page'] { background: var(--nn-active); color: var(--nn-text); font-weight: 600; }
.nn-workspace-name, .nn-page-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nn-tools kbd { font: ${fontSizes.xs} ui-sans-serif, system-ui, sans-serif; opacity: 0.8; }
.nn-sidebar-scroll { flex: 1; min-height: 0; overflow-y: auto; }
.nn-sidebar-section { margin-top: ${spacing[4]}; }
.nn-sidebar-section h2 { padding: 0 ${spacing[2]} 2px; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; font-weight: 600; }
.nn-sidebar-note { padding: ${spacing[1]} ${spacing[2]}; }
.nn-sidebar-note button { margin-top: ${spacing[2]}; }
[role='treeitem'] { outline: none; cursor: pointer; }
.nn-shell [role='treeitem']:focus-visible { outline: none; }
.nn-treeitem-row { display: flex; align-items: center; gap: ${spacing[2]}; height: 30px; padding-right: 2px; border-radius: ${radii.sm}; color: var(--nn-text-muted); }
.nn-treeitem-row:hover { background: var(--nn-hover); }
[role='treeitem'][aria-selected='true'] > .nn-treeitem-row { background: var(--nn-active); color: var(--nn-text); font-weight: 600; }
[role='treeitem']:focus-visible > .nn-treeitem-row { box-shadow: inset 0 0 0 2px var(--nn-accent); }
.nn-row-glyph { display: inline-grid; flex: none; place-items: center; width: 16px; }
.nn-shell .nn-treeitem-row .nn-row-button { width: 20px; height: 22px; }
/* Wider than the icon column for the pointer, but the icon stays in line with the others. */
.nn-shell .nn-treeitem-row .nn-row-toggle { width: 20px; margin: 0 -2px; }
[role='treeitem'][aria-expanded='true'] > .nn-treeitem-row .nn-row-toggle svg { transform: rotate(90deg); }
.nn-row-toggle svg { transition: transform 120ms ease; }
/* Collapsed, not removed: a dialog opened from a row must be able to give the focus back to it. */
.nn-row-actions { display: flex; flex: none; gap: 2px; width: 0; overflow: hidden; opacity: 0; font-weight: 400; }
.nn-treeitem-row:hover .nn-row-actions, .nn-treeitem-row:focus-within .nn-row-actions,
[role='treeitem']:focus-visible > .nn-treeitem-row .nn-row-actions,
.nn-treeitem-row:has([aria-expanded='true']) .nn-row-actions { width: auto; overflow: visible; opacity: 1; }
.nn-row-toggle .nn-page-emoji + .nn-icon { display: none; }
.nn-treeitem-row:hover .nn-row-toggle .nn-page-emoji, [role='treeitem']:focus-visible > .nn-treeitem-row .nn-row-toggle .nn-page-emoji { display: none; }
.nn-treeitem-row:hover .nn-row-toggle .nn-page-emoji + .nn-icon, [role='treeitem']:focus-visible > .nn-treeitem-row .nn-row-toggle .nn-page-emoji + .nn-icon { display: block; }
.nn-favorites { display: flex; flex-direction: column; }
.nn-favorite-row { position: relative; display: flex; align-items: center; height: 30px; padding-right: 2px; border-radius: ${radii.sm}; color: var(--nn-text-muted); }
.nn-favorite-row:hover { background: var(--nn-hover); }
.nn-favorite-row:has([aria-current='page']) { background: var(--nn-active); color: var(--nn-text); font-weight: 600; }
.nn-favorite-row[data-drop='before']::before, .nn-favorite-row[data-drop='after']::after { position: absolute; right: ${spacing[2]}; left: ${spacing[2]}; height: 2px; background: var(--nn-accent); content: ''; }
.nn-favorite-row[data-drop='before']::before { top: -1px; }
.nn-favorite-row[data-drop='after']::after { bottom: -1px; }
.nn-shell .nn-favorite-row .nn-favorite-open { display: flex; flex: 1; align-items: center; gap: ${spacing[2]}; min-width: 0; height: 100%; min-height: 0; padding: 0 0 0 ${spacing[2]}; border: 0; border-radius: ${radii.sm}; background: transparent; text-align: left; }
.nn-shell .nn-favorite-row .nn-favorite-open:hover { background: transparent; }
.nn-shell .nn-favorite-row .nn-favorite-open:focus-visible { outline-offset: -2px; }
.nn-shell .nn-favorite-row .nn-row-button { width: 20px; height: 22px; }
.nn-favorite-row:hover .nn-row-actions, .nn-favorite-row:focus-within .nn-row-actions, .nn-favorite-row:has([aria-expanded='true']) .nn-row-actions { width: auto; overflow: visible; opacity: 1; }
.nn-backdrop { position: fixed; inset: 0; z-index: 20; background: rgb(0 0 0 / 0.36); }
@media (hover: none) {
  .nn-row-actions { width: auto; overflow: visible; opacity: 1; }
  /* Without a pointer that rests on a row, both are shown: the arrow starts in the indent. */
  .nn-shell .nn-treeitem-row .nn-row-toggle[data-has-icon] { display: inline-flex; align-items: center; justify-content: flex-start; gap: 0; width: 40px; margin: 0 -12px 0 -8px; }
  .nn-row-toggle[data-has-icon] .nn-icon { width: 12px; height: 12px; }
  .nn-treeitem-row .nn-row-toggle .nn-page-emoji, .nn-treeitem-row:hover .nn-row-toggle .nn-page-emoji { display: inline-grid; }
  .nn-row-toggle .nn-page-emoji + .nn-icon { display: block; order: -1; }
}
@media (max-width: 768px) {
  .nn-shell .nn-sidebar {
    position: fixed;
    inset: 0 auto 0 0;
    z-index: 30;
    width: min(300px, 86vw);
    padding: ${spacing[2]} 6px;
    border-right: 1px solid var(--nn-line);
    box-shadow: var(--nn-shadow);
    animation: nn-drawer 160ms ease-out;
  }
  .nn-shell[data-sidebar='closed'] .nn-sidebar { width: 0; padding: 0; border: 0; box-shadow: none; animation: none; }
  .nn-treeitem-row { height: 40px; }
  .nn-shell .nn-treeitem-row .nn-row-button { width: 40px; height: 40px; }
  .nn-shell .nn-treeitem-row .nn-row-toggle { margin: 0 -12px; }
  .nn-favorite-row { height: 40px; }
  .nn-shell .nn-favorite-row .nn-row-button { width: 40px; height: 40px; }
  .nn-shell .nn-nav-row, .nn-shell .nn-workspace-trigger { height: 40px; min-height: 40px; }
  .nn-tools kbd { display: none; }
}
@keyframes nn-drawer { from { transform: translateX(-24px); opacity: 0; } }
`;
