import { fontSizes, radii, spacing } from '@notnote/ui';

/** The members and groups of a workspace in the settings dialog. */
export const ADMIN_CSS = `
.nn-admin { display: flex; flex-direction: column; gap: ${spacing[2]}; min-width: 0; }
.nn-admin :is(h3, h4):focus-visible { outline-offset: 2px; }
.nn-admin-hint, .nn-admin-notice { font-size: ${fontSizes.xs}; }
.nn-admin-notice:empty { display: none; }
.nn-admin [role='alert'] { overflow-wrap: anywhere; }
.nn-admin-form { display: flex; flex-wrap: wrap; gap: ${spacing[2]}; }
.nn-admin-form > :is(input, select) { flex: 1 1 160px; min-width: 0; }
.nn-admin-failure { display: flex; flex-direction: column; align-items: flex-start; gap: ${spacing[2]}; }
.nn-admin-failure > [role='alert'] { align-self: stretch; }
.nn-member-list { max-height: 240px; overflow-y: auto; }
.nn-member-row { display: flex; align-items: center; justify-content: space-between; gap: ${spacing[2]}; min-height: 32px; padding: ${spacing[1]} 0; }
.nn-member-label { display: flex; flex-direction: column; min-width: 0; line-height: 1.4; }
.nn-member-name { overflow-wrap: anywhere; }
.nn-member-id { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; overflow-wrap: anywhere; }
.nn-member-list:empty, .nn-group-list:empty { display: none; }
.nn-group-list { margin-top: ${spacing[1]}; }
.nn-group { display: flex; flex-direction: column; gap: ${spacing[2]}; padding: ${spacing[3]} 0; border-top: 1px solid var(--nn-line); }
.nn-group:last-child { padding-bottom: 0; }
.nn-group-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: ${spacing[1]} ${spacing[2]}; }
.nn-group-head h4 { flex: 1 1 120px; min-width: 0; border-radius: ${radii.sm}; font-size: ${fontSizes.sm}; font-weight: 600; overflow-wrap: anywhere; }
.nn-group-actions { display: flex; flex: none; gap: ${spacing[2]}; }
.nn-shell .nn-group .nn-quiet-button:not(.nn-button-quiet-danger) { color: var(--nn-text-muted); }
.nn-shell .nn-group .nn-quiet-button:not(:disabled):hover { color: var(--nn-text); }
`;
