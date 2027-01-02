import { notionColorCss } from '@notnote/ui';

/** The space between two columns. The handle of a block in the right one fits into it. */
const COLUMN_GAP = '32px';

/** Columns below each other, with a line between them. */
const STACKED_COLUMNS = `
  .ProseMirror .nn-columns { grid-auto-flow: row; gap: 0; }
  .ProseMirror .nn-column + .nn-column { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--nn-border); }
  .ProseMirror .nn-column + .nn-column::before { content: none; }`;

/** The text of a page and everything that floats over it. The colors come from the theme. */
export const EDITOR_CSS = `
.nn-editor-area { position: relative; }
/* The gutter for the block handle hangs into the margin, so title and text share one left edge. */
.nn-editor-area, [data-testid='content-reader'] { margin-left: -32px; }
.nn-editor-area .ProseMirror, [data-testid='content-reader'] .ProseMirror { min-height: 8em; padding: 8px 0 48px 32px; outline: none; line-height: 1.6; }
.nn-editor-area .ProseMirror > * + *, [data-testid='content-reader'] .ProseMirror > * + * { margin-top: 6px; }
.ProseMirror p, .ProseMirror h1, .ProseMirror h2, .ProseMirror h3, .ProseMirror h4, .ProseMirror h5, .ProseMirror h6 { margin: 2px 0; }
.ProseMirror h1 { padding: 0; border: 0; font-size: 1.8em; }
.ProseMirror h2 { font-size: 1.45em; }
.ProseMirror h3 { font-size: 1.2em; }
.ProseMirror ul, .ProseMirror ol { margin: 0; padding-left: 24px; }
.ProseMirror blockquote { margin: 0; padding-left: 14px; border-left: 3px solid var(--nn-text); }
.ProseMirror hr { margin: 10px 0; border: 0; border-top: 1px solid var(--nn-border); }
.ProseMirror a { color: var(--nn-accent); text-decoration: underline; }
.ProseMirror :not(pre) > code { padding: 1px 4px; border-radius: 4px; background: var(--nn-gray-background); font-size: 0.9em; }
.ProseMirror [data-color] { border-radius: 3px; }
.ProseMirror .ProseMirror-selectednode { outline: 2px solid var(--nn-accent); outline-offset: 2px; border-radius: 4px; }
.ProseMirror-gapcursor:after { border-top-color: var(--nn-text); }
.nn-empty::before { content: attr(data-placeholder); float: left; height: 0; color: var(--nn-text-muted); pointer-events: none; }
.nn-drop-cursor { background: var(--nn-accent); }

.ProseMirror ul[data-type='taskList'] { padding-left: 0; list-style: none; }
.ProseMirror li[data-type='taskItem'] { display: flex; align-items: flex-start; gap: 8px; }
.ProseMirror li[data-type='taskItem'] > label { display: block; position: relative; flex: none; margin: 0; line-height: inherit; font-size: inherit; }
.ProseMirror li[data-type='taskItem'] > label input { width: 15px; height: 15px; margin: 5px 0 0; padding: 0; accent-color: var(--nn-accent); }
.ProseMirror li[data-type='taskItem'] > div { flex: 1; min-width: 0; }
.ProseMirror li[data-type='taskItem'][data-checked='true'] > div > p:first-child { color: var(--nn-text-muted); text-decoration: line-through; }

.ProseMirror .nn-toggle { display: flex; align-items: flex-start; gap: 4px; }
.ProseMirror .nn-toggle > button { flex: none; width: 22px; height: 22px; margin: 4px 0 0; padding: 0; border: 0; border-radius: 4px; background: none; color: var(--nn-text-muted); cursor: pointer; }
.ProseMirror .nn-toggle > button::before { content: ''; display: inline-block; border: 5px solid transparent; border-right-width: 0; border-left: 7px solid currentColor; }
.ProseMirror .nn-toggle[data-open='true'] > button::before { transform: rotate(90deg); }
.ProseMirror .nn-toggle > button:hover { background: var(--nn-gray-background); }
.nn-toggle-content { flex: 1; min-width: 0; }
.nn-toggle[data-open='false'] > .nn-toggle-content > :not(:first-child) { display: none; }

.ProseMirror .nn-callout { display: flex; align-items: flex-start; gap: 8px; padding: 10px 12px; border-radius: 6px; background: var(--nn-gray-background); }
.nn-callout-head { position: relative; flex: none; }
.ProseMirror .nn-callout-head > button { width: 28px; height: 28px; margin: 0; padding: 0; border: 0; border-radius: 4px; background: none; font-size: 18px; line-height: 28px; cursor: pointer; }
.ProseMirror .nn-callout-head > button:hover:enabled { background: var(--nn-border); }
.ProseMirror .nn-callout-head > button:disabled { color: inherit; opacity: 1; cursor: default; }
.nn-callout-content { flex: 1; min-width: 0; }
.nn-emoji-menu { position: absolute; top: 32px; left: 0; z-index: 30; display: grid; grid-template-columns: repeat(8, 30px); padding: 6px; border: 1px solid var(--nn-border); border-radius: 8px; background: var(--nn-background); box-shadow: 0 6px 20px rgb(0 0 0 / 0.18); }
.ProseMirror .nn-emoji-menu > button { width: 30px; height: 30px; margin: 0; padding: 0; border: 0; border-radius: 4px; background: none; font-size: 18px; cursor: pointer; }
.ProseMirror .nn-emoji-menu > button:hover { background: var(--nn-gray-background); }

.ProseMirror .nn-code { position: relative; border-radius: 6px; background: var(--nn-gray-background); }
.ProseMirror .nn-code > select { position: absolute; top: 6px; right: 6px; z-index: 1; margin: 0; padding: 2px 4px; border: 1px solid var(--nn-border); border-radius: 4px; background: var(--nn-background); color: var(--nn-text-muted); font-size: 12px; }
.ProseMirror .nn-code > pre { margin: 0; padding: 36px 14px 14px; overflow-x: auto; font-family: ui-monospace, monospace; font-size: 0.9em; tab-size: 2; }

.ProseMirror .nn-image { margin: 6px 0; }
.ProseMirror .nn-image img { display: block; max-width: 100%; height: auto; border-radius: 4px; }
.ProseMirror .nn-image img[hidden] { display: none; }
.ProseMirror .nn-image img + .nn-file-box { margin-top: 4px; }
.ProseMirror .nn-file { margin: 6px 0; }
.nn-file-box { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; padding: 8px 12px; border: 1px solid var(--nn-border); border-radius: 6px; overflow-wrap: anywhere; }
.nn-file-box:not([data-state='stored']):not([data-state='address']) { border-style: dashed; }
.nn-file-name { font-weight: 500; }
.nn-file-name:empty { display: none; }
.nn-file-note { flex: 1; min-width: 120px; color: var(--nn-text-muted); font-size: 0.9em; }
.nn-file-box[data-state='failed'] .nn-file-note { color: var(--nn-danger); }
.nn-file-box progress { width: 100%; height: 6px; accent-color: var(--nn-accent); }
.nn-file-box progress[hidden] { display: none; }
.nn-file-actions { display: flex; gap: 6px; }
.ProseMirror .nn-file-actions button { margin: 0; padding: 3px 8px; border: 1px solid var(--nn-border); border-radius: 5px; background: none; color: inherit; font: inherit; font-size: 13px; cursor: pointer; }
.ProseMirror .nn-file-actions button:hover:enabled { background: var(--nn-gray-background); }
.nn-file-notice { display: flex; align-items: center; gap: 10px; margin-left: 32px; }
.nn-file-notice > span { flex: 1; }

/* The width of the text decides too: a row beside its table has little room on a wide screen. */
.ProseMirror { container: nn-page-text / inline-size; }
.ProseMirror .nn-columns { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: ${COLUMN_GAP}; margin: 6px 0; }
.ProseMirror .nn-column { position: relative; min-width: 0; overflow-wrap: anywhere; }
.ProseMirror .nn-column > * + * { margin-top: 6px; }
.ProseMirror .nn-column > :is(p, ul, ol, hr) { margin-bottom: 0; padding-top: 3px; padding-bottom: 3px; }
.ProseMirror .nn-column > :first-child { margin-top: 0; }
/* The gap belongs to the column on its right, so the pointer can go from a block to its handle. */
.ProseMirror .nn-column + .nn-column::before { content: ''; position: absolute; inset: 0 100% 0 auto; width: ${COLUMN_GAP}; background: linear-gradient(var(--nn-border), var(--nn-border)) center / 0 100% no-repeat; }
.ProseMirror .nn-columns:is(.nn-columns-active, :hover) > .nn-column + .nn-column::before { background-size: 1px 100%; }
@media (max-width: 640px) {${STACKED_COLUMNS}
}
@container nn-page-text (max-width: 400px) {${STACKED_COLUMNS}
}

.ProseMirror .nn-child-page { margin: 2px -4px; padding: 3px 4px; border-radius: 4px; }
.ProseMirror .nn-child-page, .ProseMirror .nn-child-page > button { display: flex; align-items: flex-start; gap: 8px; }
.ProseMirror .nn-child-page[data-available='true'] { padding: 0; }
.ProseMirror .nn-child-page > button { width: 100%; min-height: 30px; margin: 0; padding: 3px 4px; border: 0; border-radius: 4px; background: none; color: inherit; font: inherit; text-align: left; white-space: normal; cursor: pointer; }
.ProseMirror .nn-child-page > button:hover { background: var(--nn-hover); }
.ProseMirror .nn-child-page :is(.nn-icon, .nn-page-emoji) { margin-top: 5px; }
.ProseMirror .nn-child-page .nn-icon { color: var(--nn-text-muted); }
.nn-child-page-title { min-width: 0; overflow-wrap: anywhere; }
.nn-child-page > button > .nn-child-page-title { font-weight: 500; text-decoration: underline; text-decoration-color: var(--nn-border); text-underline-offset: 4px; }
.nn-child-page[data-available='false'] { color: var(--nn-text-muted); }

.ProseMirror .nn-bookmark { position: relative; margin: 6px 0; border: 1px solid var(--nn-border); border-radius: 6px; line-height: 1.5; overflow-wrap: anywhere; }
.ProseMirror .nn-bookmark[data-state='broken'] { border-style: dashed; }
.ProseMirror .nn-bookmark-body { display: flex; flex-direction: column; gap: 2px; padding: 10px 14px; border-radius: 5px; color: inherit; text-decoration: none; }
.ProseMirror a.nn-bookmark-body:hover { background: var(--nn-hover); }
.nn-bookmark-title { font-weight: 500; }
.nn-bookmark-description { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; color: var(--nn-text-muted); font-size: 0.9em; }
.nn-bookmark-place { display: flex; align-items: center; gap: 6px; margin-top: 2px; color: var(--nn-text-muted); font-size: 0.85em; }
.nn-bookmark-place .nn-icon { width: 13px; height: 13px; }
.nn-bookmark[data-state='link'] .nn-bookmark-address { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nn-bookmark[data-state='broken'] .nn-bookmark-place { color: var(--nn-danger); }
.nn-bookmark-actions { position: absolute; top: 7px; right: 7px; display: flex; gap: 2px; padding: 2px; border-radius: 6px; background: var(--nn-background); opacity: 0; }
.nn-bookmark:is(:hover, :focus-within, .ProseMirror-selectednode) > .nn-bookmark-actions { opacity: 1; }
.ProseMirror .nn-bookmark-actions > button { min-height: 26px; margin: 0; padding: 2px 8px; border: 0; border-radius: 4px; background: none; color: var(--nn-text-muted); font: inherit; font-size: 13px; cursor: pointer; }
.ProseMirror .nn-bookmark-actions > button:hover { background: var(--nn-hover); color: var(--nn-text); }
.ProseMirror[contenteditable='false'] .nn-bookmark-actions { display: none; }
@media (hover: none) {
  .nn-bookmark > .nn-bookmark-actions { position: static; padding: 0 6px 6px; opacity: 1; }
  .ProseMirror .nn-bookmark-actions > button { min-height: 40px; }
}

.ProseMirror .nn-planned { padding: 8px 12px; border: 1px dashed var(--nn-border); border-radius: 6px; color: var(--nn-text-muted); overflow-wrap: anywhere; }
.nn-planned[data-label] { color: var(--nn-text); }
.nn-planned[data-label]::before { content: attr(data-label); display: block; color: var(--nn-text-muted); font-size: 12px; }
.nn-mention { padding: 0 3px; border-radius: 4px; background: var(--nn-gray-background); color: var(--nn-text-muted); }
.nn-mention[data-available='true'] { color: var(--nn-accent); cursor: pointer; }
.nn-mention[data-available='true']:hover { background: var(--nn-blue-background); color: var(--nn-blue-text); }
.nn-mention[data-available='false'] { color: var(--nn-text-muted); }
.nn-mention:focus-visible { outline: 2px solid var(--nn-accent); outline-offset: 1px; }
.nn-mention-note { padding: 6px 8px 2px; color: var(--nn-text-muted); font-size: 11px; }
.nn-mention-error { padding: 4px 8px; color: var(--nn-danger); font-size: 12px; }

.ProseMirror .tableWrapper { overflow-x: auto; }
.ProseMirror table { width: 100%; border-collapse: collapse; table-layout: fixed; }
.ProseMirror th, .ProseMirror td { position: relative; min-width: 80px; padding: 6px 8px; border: 1px solid var(--nn-border); text-align: left; vertical-align: top; }
.ProseMirror th { background: var(--nn-gray-background); font-weight: 600; }
.ProseMirror .selectedCell::after { content: ''; position: absolute; inset: 0; background: var(--nn-accent); opacity: 0.15; pointer-events: none; }

.nn-floating { position: absolute; z-index: 20; }
.nn-editor-area .nn-menu { box-sizing: border-box; width: 240px; max-height: 340px; overflow-y: auto; padding: 6px; border: 1px solid var(--nn-border); border-radius: 8px; background: var(--nn-background); color: var(--nn-text); box-shadow: 0 6px 20px rgb(0 0 0 / 0.18); }
/* The menus of the shell are fixed to the window. Here the element around a menu places it. */
.nn-editor-area .nn-menu:not(.nn-floating) { position: static; }
.nn-menu-title { padding: 6px 8px 2px; color: var(--nn-text-muted); font-size: 11px; font-weight: 600; }
.nn-editor-area .nn-menu button { display: flex; align-items: center; gap: 8px; width: 100%; margin: 0; padding: 6px 8px; border: 0; border-radius: 5px; background: none; color: inherit; font: inherit; font-size: 14px; text-align: left; cursor: pointer; }
.nn-editor-area .nn-menu button:hover, .nn-editor-area .nn-menu button:focus, .nn-editor-area .nn-menu button[data-highlighted='true'] { background: var(--nn-gray-background); }
.nn-editor-area .nn-menu button[aria-checked='true'] .nn-menu-label { font-weight: 600; }
.nn-editor-area .nn-menu button[aria-checked='true']::after { content: '✓'; }
.nn-editor-area .nn-menu button:disabled { opacity: 0.45; cursor: default; }
.nn-menu-label { flex: 1; }
.nn-menu kbd { color: var(--nn-text-muted); font: inherit; font-size: 11px; }
.nn-icon { flex: none; }
.nn-color-sample { width: 20px; border: 1px solid var(--nn-border); border-radius: 4px; text-align: center; line-height: 18px; }

.nn-bubble { z-index: 25; width: max-content; max-width: 100%; }
.nn-bubble > .nn-menu { margin-top: 4px; }
.nn-history, .nn-bubble > [role='toolbar'], .nn-table-toolbar, .nn-panel > [role='toolbar'], .nn-link-card { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; }
.nn-bubble > [role='toolbar'], .nn-table-toolbar, .nn-panel > [role='toolbar'], .nn-link-card, .nn-address-form { width: max-content; max-width: 100%; box-sizing: border-box; padding: 4px; border: 1px solid var(--nn-border); border-radius: 8px; background: var(--nn-background); color: var(--nn-text); box-shadow: 0 4px 14px rgb(0 0 0 / 0.15); }
.nn-link-card { margin-top: 4px; }
.nn-history button, .nn-editor-area .nn-floating [role='toolbar'] button, .nn-editor-area .nn-table-toolbar button, .nn-editor-area .nn-link-card button, .nn-editor-area .nn-link-card a { display: inline-flex; align-items: center; min-height: 28px; margin: 0; padding: 4px 7px; border: 0; border-radius: 5px; background: none; color: inherit; font: inherit; font-size: 13px; cursor: pointer; }
.nn-history button:disabled { opacity: 0.4; cursor: default; }
.nn-editor-area .nn-floating button:hover:enabled, .nn-history button:hover:enabled, .nn-editor-area .nn-table-toolbar button:hover { background: var(--nn-gray-background); }
.nn-editor-area .nn-floating [role='toolbar'] button[aria-pressed='true'], .nn-editor-area .nn-table-toolbar button[aria-pressed='true'] { background: var(--nn-blue-background); color: var(--nn-accent); }
.nn-link-address { max-width: 220px; padding: 0 6px; overflow: hidden; color: var(--nn-text-muted); font-size: 13px; text-overflow: ellipsis; white-space: nowrap; }
.nn-editor-area .nn-address-form { width: 300px; margin: 4px 0 0; padding: 10px; }
.nn-editor-area .nn-address-form label { display: block; margin: 4px 0; font-size: 12px; color: var(--nn-text-muted); }
.nn-editor-area .nn-address-form input { box-sizing: border-box; width: 100%; padding: 6px 8px; border: 1px solid var(--nn-border); border-radius: 4px; background: var(--nn-surface); color: var(--nn-text); font: inherit; font-size: 14px; }
.nn-address-error { margin: 6px 0 0; color: var(--nn-danger); font-size: 12px; }
.nn-address-actions { display: flex; gap: 6px; margin-top: 8px; }
.nn-editor-area .nn-upload-button { width: 100%; margin: 0 0 6px; }

.nn-editor-area .nn-block-handle { position: absolute; z-index: 10; display: flex; align-items: center; justify-content: center; width: 20px; height: 26px; margin: 0; padding: 0; border: 0; border-radius: 4px; background: none; color: var(--nn-text-muted); cursor: grab; touch-action: none; opacity: 0.6; }
.nn-editor-area .nn-block-handle:hover, .nn-editor-area .nn-block-handle:focus-visible, .nn-editor-area .nn-block-handle[aria-expanded='true'] { background: var(--nn-gray-background); opacity: 1; }
.nn-drop-line { position: absolute; z-index: 15; height: 3px; margin-top: -1px; border-radius: 2px; background: var(--nn-accent); pointer-events: none; }
.nn-notice { margin: 8px 0; padding: 10px 12px; border: 1px solid var(--nn-border); border-radius: 6px; background: var(--nn-yellow-background); color: var(--nn-text); }
.nn-editor-area button:focus-visible, .nn-editor-area select:focus-visible, .nn-editor-area input:focus-visible, .nn-history button:focus-visible { outline: 2px solid var(--nn-accent); outline-offset: 1px; }
.nn-page-status { padding: 8px 12px; border: 1px solid var(--nn-border); border-radius: 8px; background: var(--nn-background); color: var(--nn-text); font-size: 13px; box-shadow: 0 4px 14px rgb(0 0 0 / 0.15); }
/* Most pages are there before anybody can read this. */
.nn-page-status[data-state='creating'] { animation: nn-late 120ms 400ms both; }
@keyframes nn-late { from { opacity: 0; } }

@media print { .nn-floating, .nn-block-handle, .nn-history, .nn-bookmark-actions { display: none; } }
${notionColorCss()}`;
