export const SHELL_CSS = `
.nn-shell { min-height: 100vh; background: var(--nn-background); color: var(--nn-text); font-family: system-ui, sans-serif; }
.nn-shell h1 { margin: 0; font-size: 20px; padding: 12px 16px; border-bottom: 1px solid var(--nn-border); }
.nn-shell aside { float: left; width: 260px; padding: 12px; border-right: 1px solid var(--nn-border); box-sizing: border-box; }
.nn-shell main { margin-left: 260px; padding: 16px; }
.nn-shell label { display: block; margin: 8px 0 4px; font-size: 13px; color: var(--nn-text-muted); }
.nn-shell input, .nn-shell select { padding: 6px 8px; border: 1px solid var(--nn-border); border-radius: 4px; background: var(--nn-surface); color: var(--nn-text); }
.nn-shell button { margin: 6px 4px 6px 0; padding: 6px 10px; border: 1px solid var(--nn-border); border-radius: 4px; background: var(--nn-surface); color: var(--nn-text); cursor: pointer; }
.nn-shell form { margin-bottom: 14px; }
.nn-bulk-bar { position: sticky; bottom: 0; padding: 8px; border-top: 1px solid var(--nn-border); background: var(--nn-background); }
.nn-treeitem-row { display: flex; align-items: center; gap: 6px; padding-top: 4px; padding-bottom: 4px; border-radius: 4px; }
[role='treeitem'][aria-selected='true'] > .nn-treeitem-row { background: var(--nn-surface); font-weight: 600; }
[role='treeitem']:focus { outline: 1px solid var(--nn-accent); }
[data-testid='page-breadcrumbs'] ol { display: flex; flex-wrap: wrap; align-items: center; margin: 0 0 8px; padding: 0; list-style: none; }
[data-testid='page-breadcrumbs'] li { white-space: pre; }
[data-testid='page-breadcrumbs'] button { margin: 0; }
.nn-form-error, [data-testid='breadcrumbs-error'], [data-state='mutation-error'], [data-state='pages-error'], [data-state='workspaces-error'] { color: var(--nn-danger); }
`;
