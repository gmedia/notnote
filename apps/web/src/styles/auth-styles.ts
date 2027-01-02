import { fontSizes, spacing } from '@notnote/ui';

/** The screens before the shell, and the account of the signed-in user in the settings dialog. */
export const AUTH_CSS = `
.nn-auth > main { align-items: center; overflow-y: auto; padding: 18vh ${spacing[6]} ${spacing[8]}; }
.nn-auth-body { display: flex; flex-direction: column; gap: ${spacing[6]}; width: 100%; max-width: 320px; }
.nn-auth-body h1 { font-family: var(--nn-serif); font-size: ${fontSizes.xxl}; font-weight: 700; letter-spacing: -0.02em; line-height: 1.2; }
.nn-auth-body [role='alert'] { overflow-wrap: anywhere; }
.nn-auth-intro, .nn-auth-actions { display: flex; flex-direction: column; gap: ${spacing[2]}; }
.nn-shell .nn-auth-actions .nn-button { width: 100%; min-height: 40px; overflow-wrap: anywhere; text-align: center; white-space: normal; }
.nn-shell .nn-auth-actions a.nn-button-primary { color: var(--nn-background); }
/* Most checks end before this, so the app does not flash another screen first. */
.nn-auth[data-state='loading'] .nn-auth-body { animation: nn-auth-appear 140ms 200ms ease-out backwards; }
@keyframes nn-auth-appear { from { opacity: 0; } }
.nn-modal .nn-account h3 { margin-top: 0; padding-top: 0; border-top: 0; }
`;
