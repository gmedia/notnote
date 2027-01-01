import { fontSizes, radii, spacing } from '@notnote/ui';

/** The top bar, the page title and the rhythm of the text below it. */
export const PAGE_CSS = `
.nn-shell > main { position: relative; display: flex; flex: 1; flex-direction: column; min-width: 0; }
.nn-topbar { display: flex; flex: none; align-items: center; gap: ${spacing[2]}; height: 48px; padding: 0 ${spacing[3]}; }
.nn-topbar-place { display: flex; flex: 1; align-items: center; gap: ${spacing[3]}; min-width: 0; }
.nn-crumbs { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; }
.nn-crumb { padding: 0 ${spacing[2]}; }
.nn-status-slot { flex: none; min-width: 0; }
.nn-page-controls { display: flex; flex: none; align-items: center; gap: ${spacing[1]}; }
.nn-shell .nn-share-trigger { width: 56px; min-height: 28px; }
.nn-shell .nn-favorite-toggle[data-favorite] { color: var(--nn-yellow-text); }
.nn-save-status { display: flex; align-items: center; gap: ${spacing[2]}; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; white-space: nowrap; }
.nn-save-status [data-testid='content-status'] { overflow: hidden; text-overflow: ellipsis; }
.nn-save-status [data-testid='content-status'][data-state='error'] { color: var(--nn-danger); }
.nn-shell .nn-status-retry { position: relative; min-height: 24px; padding: 0 ${spacing[2]}; border: 0; border-radius: ${radii.sm}; background: var(--nn-hover); color: var(--nn-text); font-size: ${fontSizes.xs}; }
.nn-save-status [data-testid='collab-status'] { position: relative; flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--nn-text-muted); opacity: 0.7; }
.nn-save-status [data-testid='collab-status'][data-state='open'] { background: var(--nn-green-text); opacity: 1; }
.nn-visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
[data-testid='page-breadcrumbs'] { overflow: hidden; color: var(--nn-text-muted); }
[data-testid='page-breadcrumbs'] ol { display: flex; align-items: center; margin: 0; padding: 0; list-style: none; }
[data-testid='page-breadcrumbs'] li { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: pre; }
[data-testid='page-breadcrumbs'] li:not([aria-current]) { display: flex; flex: 0 1 auto; align-items: center; }
[data-testid='page-breadcrumbs'] li[aria-current='page'] { padding: 0 6px; color: var(--nn-text); }
[data-testid='page-breadcrumbs'] button { max-width: 180px; overflow: hidden; padding: 2px 6px; border: 0; border-radius: ${radii.sm}; background: transparent; text-overflow: ellipsis; vertical-align: bottom; }
[data-testid='page-breadcrumbs'] button:hover { background: var(--nn-hover); }
[data-testid='breadcrumbs-loading'] { padding: 0 6px; }
[data-testid='breadcrumbs-loading'] { padding: 0 6px; }
.nn-scroll { flex: 1; min-height: 0; overflow: auto; padding: 0 ${spacing[8]} 96px; }
.nn-scroll > [role='alert'] { max-width: 720px; margin: ${spacing[2]} auto; }
.nn-scroll > [role='alert'] p { margin-bottom: ${spacing[1]}; }
.nn-page { max-width: 720px; margin: 0 auto; }
.nn-title textarea {
  display: block;
  width: 100%;
  margin: 0;
  padding: 0;
  overflow: hidden;
  resize: none;
  field-sizing: content;
  border: 0;
  border-radius: ${radii.sm};
  outline: none;
  background: transparent;
  font-size: 40px;
  font-weight: 700;
  letter-spacing: -0.02em;
  line-height: 1.2;
}
.nn-shell .nn-title textarea:focus-visible { outline: none; }
.nn-title textarea::placeholder { opacity: 0.4 !important; }
.nn-shell .nn-title-unsaved { display: flex; flex-wrap: wrap; align-items: center; gap: ${spacing[2]}; margin-top: ${spacing[2]}; }
.nn-shell [data-testid='pending-content-save-alert'] button { min-height: 30px; margin-top: ${spacing[1]}; padding: 0 ${spacing[3]}; border: 1px solid currentColor; border-radius: ${radii.sm}; background: transparent; }
.nn-editor-frame > [data-testid='content-read-only'] { margin-bottom: ${spacing[3]}; }
[data-testid='content-editor'] .ProseMirror { outline: none; font-size: ${fontSizes.md}; line-height: 1.65; caret-color: var(--nn-text); }
[data-testid='content-editor'] .ProseMirror > :is(p, h1, h2, h3, ul, ol, hr) { margin: 0; padding-top: 3px; padding-bottom: 3px; }
[data-testid='content-editor'] .ProseMirror h1 { margin-top: ${spacing[6]}; font-size: 28px; line-height: 1.3; }
[data-testid='content-editor'] .ProseMirror h2 { margin-top: ${spacing[4]}; font-size: ${fontSizes.xl}; line-height: 1.3; }
[data-testid='content-editor'] .ProseMirror h3 { margin-top: ${spacing[3]}; font-size: ${fontSizes.lg}; line-height: 1.35; }
[data-testid='content-editor'] .ProseMirror ul { padding-left: 24px; list-style: disc; }
[data-testid='content-editor'] .ProseMirror ol { padding-left: 24px; }
[data-testid='content-editor'] .ProseMirror li p { margin: 0; }
[data-testid='content-editor'] .ProseMirror blockquote { margin: ${spacing[1]} 0; padding-left: ${spacing[4]}; border-left: 3px solid var(--nn-text); }
[data-testid='content-editor'] .ProseMirror blockquote p { margin: 0; }
[data-testid='content-editor'] .ProseMirror pre { font: 13px/1.55 ui-monospace, 'SF Mono', Menlo, monospace; }
.nn-shell .nn-code > select { height: 24px; font-size: ${fontSizes.xs}; }
[data-testid='content-editor'] .ProseMirror :not(pre) > code { padding: 1px 4px; border-radius: ${radii.sm}; background: var(--nn-hover); font-family: ui-monospace, 'SF Mono', Menlo, monospace; font-size: 0.88em; }
[data-testid='content-editor'] .ProseMirror hr { margin: ${spacing[3]} 0; border: 0; border-top: 1px solid var(--nn-border); }
.nn-shell [data-testid='slash-menu'] { width: 240px; padding: ${spacing[1]}; border-radius: ${radii.md} !important; background: var(--nn-background) !important; border: 0 !important; box-shadow: var(--nn-shadow); }
.nn-shell [data-testid='slash-menu'] button { min-height: 28px; padding: ${spacing[1]} ${spacing[2]}; border: 0; border-radius: ${radii.sm}; background: transparent; }
.nn-shell [data-testid='slash-menu'] button[data-highlighted='true'], .nn-shell [data-testid='slash-menu'] button:hover { background: var(--nn-hover); }

/* Rows like those of the sidebar. They start in line with the text of the page. */
.nn-page-databases { margin: 0 0 ${spacing[3]}; }
.nn-page-databases h2 { margin-bottom: 2px; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; font-weight: 600; }
.nn-shell .nn-page-databases button { display: flex; align-items: center; gap: ${spacing[2]}; width: calc(100% + ${spacing[4]}); margin: 0 -${spacing[2]}; padding: ${spacing[1]} ${spacing[2]}; border: 0; background: transparent; text-align: left; }
.nn-page-databases .nn-icon { color: var(--nn-text-muted); }

.nn-empty-state { max-width: 720px; margin: 18vh auto 0; }
.nn-empty-state h2 { font-size: ${fontSizes.xxl}; letter-spacing: -0.02em; }
.nn-empty-state p { margin: ${spacing[1]} 0 ${spacing[4]}; }

/* Stands above the on-screen keyboard. Only a narrow screen renders it. */
.nn-shell .nn-compact-toolbar { position: fixed; right: 0; left: 0; z-index: 15; display: flex; align-items: center; gap: ${spacing[1]}; height: 52px; padding: 0 ${spacing[2]}; overflow-x: auto; border-top: 1px solid var(--nn-line); background: var(--nn-background); }
.nn-compact-toolbar > [role='toolbar'] { display: flex; flex: none; flex-wrap: nowrap; gap: ${spacing[1]}; }
.nn-compact-toolbar > [role='toolbar'] + [role='toolbar'] { padding-left: ${spacing[1]}; border-left: 1px solid var(--nn-line); }
.nn-shell .nn-compact-toolbar button { display: inline-grid; flex: none; place-items: center; width: 40px; min-width: 40px; height: 40px; min-height: 40px; padding: 0; border: 0; border-radius: ${radii.sm}; background: transparent; color: var(--nn-text-muted); font-size: 0; }
.nn-compact-toolbar button svg { width: 18px; height: 18px; }
.nn-shell .nn-compact-toolbar button[aria-pressed='true'] { background: var(--nn-active); color: var(--nn-text); }

@media (max-width: 768px) {
  /* The editor adds its style after this one, so its rules need one more class to be replaced. */
  .nn-topbar { height: 56px; gap: ${spacing[1]}; padding: 0 ${spacing[2]}; }
  .nn-topbar-place { flex-direction: column; align-items: stretch; justify-content: center; gap: 0; }
  .nn-crumbs { flex: none; line-height: 20px; }
  .nn-status-slot { padding: 0 6px; line-height: 16px; }
  .nn-shell .nn-icon-button { width: 40px; height: 40px; }
  .nn-shell .nn-share-trigger { min-height: 40px; }
  .nn-shell .nn-status-retry::after { position: absolute; inset: -12px -8px; content: ''; }
  /* The current page comes first; the way up follows it and gives up its room first. */
  [data-testid='page-breadcrumbs'] ol { flex-direction: row-reverse; justify-content: flex-end; }
  [data-testid='page-breadcrumbs'] li[aria-current='page'] { font-weight: 600; }
  [data-testid='page-breadcrumbs'] li:not([aria-current]) { flex: 0 1 auto; }
  [data-testid='page-breadcrumbs'] li:not([aria-current]) > span { display: none; }
  [data-testid='page-breadcrumbs'] li:not([aria-current])::before { content: '‹'; flex: none; padding: 0 2px; }
  .nn-shell [data-testid='page-breadcrumbs'] button { min-width: 40px; min-height: 40px; margin: -10px 0; padding: 0 ${spacing[1]}; }
  .nn-scroll { padding: 0 ${spacing[4]} 96px; scroll-padding-bottom: 64px; }
  .nn-title textarea { font-size: ${fontSizes.xxl}; }
  .nn-shell form button, .nn-shell .nn-button, .nn-shell section button:not(.nn-block-handle), .nn-shell .nn-menu-item, .nn-shell .nn-option { min-height: 40px; }
  .nn-shell input:not([type='checkbox']), .nn-shell select { height: 40px; }
  .nn-shell [data-testid='pending-content-save-alert'] button { min-height: 40px; }
  .nn-shell .nn-editor-area .nn-menu button, .nn-shell .nn-editor-area .nn-floating [role='toolbar'] button, .nn-shell .nn-editor-area .nn-table-toolbar button, .nn-shell .nn-editor-area .nn-link-card button, .nn-shell .nn-editor-area .nn-link-card a { justify-content: center; min-width: 40px; min-height: 40px; }
  .nn-shell .nn-editor-area .nn-menu button { justify-content: flex-start; }
  /* The tools for selected text fit in one line. */
  .nn-shell .nn-editor-area .nn-bubble [role='toolbar'] { gap: 0; }
  .nn-shell .nn-editor-area .nn-bubble [role='toolbar'] button { padding: 0 ${spacing[1]}; }
  .nn-shell .nn-editor-area .nn-block-handle { display: none; }
  .nn-shell .nn-editor-area, .nn-shell [data-testid='content-reader'] { margin-left: 0; }
  .nn-shell .nn-editor-area .ProseMirror, .nn-shell [data-testid='content-reader'] .ProseMirror { padding-left: 0; }
  .nn-shell .nn-code > select { height: 40px; }
  .nn-shell .nn-editor-area .ProseMirror .nn-code > pre { padding-top: 52px; }
  [data-testid='page-breadcrumbs'] li[aria-current='page'] { flex: 0 0 auto; max-width: calc(100% - 56px); }
  /* A sheet at the bottom: it needs no place beside its block, so it is shown without one. */
  .nn-shell .nn-editor-area .nn-block-sheet { position: fixed; top: auto !important; right: ${spacing[2]}; bottom: ${spacing[2]}; left: ${spacing[2]} !important; visibility: visible !important; }
  .nn-shell .nn-editor-area .nn-block-sheet .nn-menu { width: 100%; max-height: 60dvh; }
  .nn-shell .nn-editor-area .ProseMirror .nn-toggle > button { width: 40px; height: 40px; min-height: 40px; margin: -6px -4px 0 -10px; }
  .nn-shell .nn-editor-area .ProseMirror .nn-callout-head > button { width: 40px; height: 40px; min-height: 40px; margin: -6px 0 0 -6px; }
  .nn-shell .nn-editor-area .ProseMirror li[data-type='taskItem'] > label { display: grid; flex: none; place-items: center; width: 40px; height: 40px; margin: -7px -8px -7px -12px; }
  .nn-shell .nn-editor-area .ProseMirror li[data-type='taskItem'] > label input { width: 18px; height: 18px; margin: 0; }
}
`;
