import { fontSizes, radii, spacing } from '@notnote/ui';

/** The outline beside a wide page, its entries in the page menu and the page statistics. */
export const OUTLINE_CSS = `
.nn-outline { display: flex; flex: none; flex-direction: column; width: 208px; min-height: 0; overflow-y: auto; padding: ${spacing[3]} ${spacing[3]} ${spacing[8]} ${spacing[2]}; border-left: 1px solid var(--nn-line); }
.nn-outline-head { display: flex; flex: none; align-items: center; gap: ${spacing[1]}; padding-left: ${spacing[2]}; }
.nn-outline-head h2 { flex: 1; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; font-weight: 600; }
.nn-outline-list { display: flex; flex-direction: column; margin-top: ${spacing[1]}; }
.nn-shell .ProseMirror :is(h1, h2, h3, h4, h5, h6) { scroll-margin-top: 16px; }
.nn-outline-item { display: block; width: 100%; min-height: 28px; padding: 4px 8px; overflow: hidden; border: 0; border-radius: ${radii.sm}; background: transparent; color: var(--nn-text-muted); font-size: 13px; line-height: 1.4; text-align: left; text-overflow: ellipsis; white-space: nowrap; }
.nn-shell .nn-outline-item:hover { background: var(--nn-hover); color: var(--nn-text); }
.nn-shell .nn-outline-item[aria-current='location'] { background: var(--nn-active); color: var(--nn-text); font-weight: 600; }
.nn-outline-item[data-level='1'] { padding-left: 8px; }
.nn-outline-item[data-level='2'] { padding-left: 20px; }
.nn-outline-item[data-level='3'] { padding-left: 32px; }
.nn-outline-item[data-level='4'] { padding-left: 44px; }
.nn-outline-item[data-level='5'] { padding-left: 56px; }
.nn-outline-item[data-level='6'] { padding-left: 68px; }
.nn-outline-collapsed { display: flex; flex: none; align-items: flex-start; justify-content: center; width: 44px; padding: ${spacing[3]} 6px; border-left: 1px solid var(--nn-line); }
.nn-outline-menu { display: flex; flex-direction: column; margin-top: 9px; padding-top: 6px; border-top: 1px solid var(--nn-line); }
.nn-outline-menu .nn-menu-title { padding: 2px 8px 4px; }
.nn-shell .nn-menu .nn-outline-item { min-height: 30px; }
.nn-page-stats { margin-top: 9px; padding: 6px 8px 2px; border-top: 1px solid var(--nn-line); color: var(--nn-text-muted); font-size: ${fontSizes.xs}; white-space: nowrap; }
@media (max-width: 768px) {
  .nn-shell .nn-outline-menu .nn-outline-item { min-height: 40px; }
}
`;
