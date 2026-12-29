import { fontSizes, radii, spacing } from '@notnote/ui';

/**
 * Shades derived from the theme tokens, so that both themes get them without new values. Selection
 * and hover are washes of the text color; the accent is for focus only.
 */
export const BASE_CSS = `
body { margin: 0; background: var(--nn-background); }
.nn-shell {
  --nn-hover: color-mix(in srgb, var(--nn-text) 6%, transparent);
  --nn-active: color-mix(in srgb, var(--nn-text) 10%, transparent);
  --nn-line: color-mix(in srgb, var(--nn-border) 65%, transparent);
  --nn-shadow: 0 0 0 1px color-mix(in srgb, var(--nn-border) 60%, transparent), 0 12px 32px rgb(0 0 0 / 0.16);
  --nn-serif: 'Iowan Old Style', 'Palatino Linotype', Charter, 'Source Serif 4', ui-serif, Georgia, serif;
  display: flex;
  height: 100vh;
  height: 100dvh;
  overflow: hidden;
  color: var(--nn-text);
  font-family: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif;
  font-size: ${fontSizes.sm};
  line-height: 1.5;
}
.nn-shell *, .nn-shell *::before, .nn-shell *::after { box-sizing: border-box; }
.nn-shell [hidden] { display: none !important; }
.nn-shell :focus-visible { outline: 2px solid var(--nn-accent); outline-offset: 1px; }
.nn-shell h1, .nn-shell h2, .nn-shell h3, .nn-shell h4, .nn-shell p { margin: 0; }
.nn-shell ul { margin: 0; padding: 0; list-style: none; }
.nn-shell button { font: inherit; color: inherit; cursor: pointer; }
.nn-shell button:disabled { cursor: default; opacity: 0.45; }
.nn-shell input, .nn-shell select, .nn-shell textarea { font: inherit; color: inherit; }
.nn-shell input:not([type='checkbox']), .nn-shell select {
  height: 30px;
  min-width: 0;
  padding: 0 ${spacing[2]};
  border: 1px solid var(--nn-border);
  border-radius: ${radii.sm};
  background: var(--nn-background);
}
.nn-shell input::placeholder, .nn-shell textarea::placeholder { color: var(--nn-text-muted); opacity: 0.7; }
.nn-shell form button, .nn-shell .nn-button, .nn-shell section button {
  min-height: 30px;
  padding: ${spacing[1]} ${spacing[3]};
  border: 1px solid var(--nn-border);
  border-radius: ${radii.sm};
  background: var(--nn-background);
  white-space: nowrap;
}
.nn-shell form button:not(:disabled):hover, .nn-shell .nn-button:not(:disabled):hover,
.nn-shell section button:not(:disabled):hover { background: var(--nn-hover); }
.nn-shell .nn-button-primary { border-color: var(--nn-text); background: var(--nn-text); color: var(--nn-background); }
.nn-shell .nn-button-primary:not(:disabled):hover { background: color-mix(in srgb, var(--nn-text) 86%, var(--nn-background)); }
.nn-shell .nn-icon-button, .nn-shell .nn-row-button {
  display: inline-grid;
  flex: none;
  place-items: center;
  width: 28px;
  height: 28px;
  min-height: 0;
  padding: 0;
  border: 0;
  border-radius: ${radii.sm};
  background: transparent;
  color: var(--nn-text-muted);
}
.nn-shell .nn-icon-button:not(:disabled):hover, .nn-shell .nn-row-button:not(:disabled):hover {
  background: var(--nn-hover);
  color: var(--nn-text);
}
.nn-shell .nn-quiet-button { border: 0; border-radius: ${radii.sm}; background: transparent; padding: ${spacing[1]} ${spacing[2]}; }
.nn-shell .nn-quiet-button:hover, .nn-shell .nn-quiet-button[aria-expanded='true'] { background: var(--nn-hover); }
.nn-icon { flex: none; }
.nn-muted { color: var(--nn-text-muted); }
.nn-danger, .nn-shell .nn-form-error { color: var(--nn-danger); }
.nn-shell .nn-form-error { flex-basis: 100%; margin: ${spacing[1]} 0 0; }
.nn-shell [role='alert'] {
  padding: ${spacing[2]} ${spacing[3]};
  border-radius: ${radii.sm};
  background: var(--nn-red-background);
  color: var(--nn-red-text);
}
@media (prefers-reduced-motion: reduce) {
  .nn-shell *, .nn-shell *::before, .nn-shell *::after { animation: none !important; transition: none !important; }
}
`;
