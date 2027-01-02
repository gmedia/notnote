/** The blocks that show something else than text: lists of the page, equations, media and PDFs. */
export const CONTENT_BLOCKS_CSS = `
.nn-block-actions { position: absolute; top: 7px; right: 7px; display: flex; gap: 2px; padding: 2px; border-radius: 6px; background: var(--nn-background); opacity: 0; }
:is(:hover, :focus-within, .ProseMirror-selectednode) > .nn-block-actions { opacity: 1; }
.ProseMirror .nn-block-actions > button { min-height: 26px; margin: 0; padding: 2px 8px; border: 0; border-radius: 4px; background: none; color: var(--nn-text-muted); font: inherit; font-size: 13px; cursor: pointer; }
.ProseMirror .nn-block-actions > button:hover { background: var(--nn-hover); color: var(--nn-text); }
.ProseMirror[contenteditable='false'] .nn-block-actions { display: none; }

.ProseMirror .nn-toc { margin: 6px 0; line-height: 1.5; }
.ProseMirror .nn-toc > .nn-toc-list { margin: 0 0 0 -6px; padding: 0; list-style: none; }
.ProseMirror .nn-toc > .nn-toc-empty { margin: 0; padding: 3px 0; color: var(--nn-text-muted); }
.ProseMirror .nn-toc button { display: block; width: 100%; min-height: 28px; margin: 0; padding: 3px 6px; border: 0; border-radius: 4px; background: none; color: var(--nn-text-muted); font: inherit; text-align: left; white-space: normal; overflow-wrap: anywhere; text-decoration: underline; text-decoration-color: var(--nn-border); text-underline-offset: 4px; cursor: pointer; }
.ProseMirror .nn-toc button:hover { background: var(--nn-hover); color: var(--nn-text); }
.ProseMirror .nn-toc button[data-depth='1'] { padding-left: 28px; }
.ProseMirror .nn-toc button[data-depth='2'] { padding-left: 50px; }
.ProseMirror .nn-toc button:is([data-depth='3'], [data-depth='4'], [data-depth='5']) { padding-left: 72px; }

.ProseMirror .nn-breadcrumb { margin: 4px 0; color: var(--nn-text-muted); font-size: 0.9em; line-height: 1.5; }
.ProseMirror .nn-breadcrumb > ol { display: flex; flex-wrap: wrap; align-items: center; margin: 0; padding: 0; list-style: none; }
.ProseMirror .nn-breadcrumb li { display: flex; align-items: center; gap: 6px; max-width: 100%; min-width: 0; padding: 0; overflow-wrap: anywhere; }
.ProseMirror .nn-breadcrumb li + li::before { content: '/'; color: var(--nn-text-muted); }
.ProseMirror .nn-breadcrumb li[aria-current] { color: var(--nn-text); }
.ProseMirror .nn-breadcrumb button { display: flex; align-items: center; gap: 6px; min-width: 0; min-height: 28px; margin: 0; padding: 2px 6px; border: 0; border-radius: 4px; background: none; color: inherit; font: inherit; text-align: left; white-space: normal; overflow-wrap: anywhere; cursor: pointer; }
.ProseMirror .nn-breadcrumb li:first-child > button { margin-left: -6px; }
.ProseMirror .nn-breadcrumb button:hover { background: var(--nn-hover); color: var(--nn-text); }

.ProseMirror .nn-equation { position: relative; margin: 6px 0; padding: 4px 8px; border-radius: 6px; }
.ProseMirror .nn-equation:hover { background: var(--nn-hover); }
.nn-equation-body { overflow: auto hidden; }
.nn-equation-body .katex-display { margin: 0; padding: 10px 0; }
.nn-equation-body:not([data-state='math']) { display: flex; flex-direction: column; gap: 4px; padding: 6px 0; }
.nn-equation-empty { color: var(--nn-text-muted); }
.ProseMirror .nn-equation-source, .nn-equation-source { align-self: flex-start; max-width: 100%; white-space: pre-wrap; overflow-wrap: anywhere; font-family: ui-monospace, 'SF Mono', Menlo, monospace; font-size: 0.88em; }
.nn-equation-error { color: var(--nn-danger); font-size: 0.85em; overflow-wrap: anywhere; }

.ProseMirror .nn-media { position: relative; margin: 6px 0; line-height: 1.5; }
.ProseMirror .nn-media > video { display: block; width: 100%; max-height: 70vh; aspect-ratio: 16 / 9; border-radius: 6px; background: var(--nn-gray-background); object-fit: contain; }
.ProseMirror .nn-media > audio { display: block; width: 100%; }
.ProseMirror .nn-media > iframe { display: block; width: 100%; height: min(560px, 70vh); border: 1px solid var(--nn-border); border-radius: 6px; background: var(--nn-gray-background); }
.nn-media-line { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 10px; min-height: 30px; padding: 2px 0; color: var(--nn-text-muted); font-size: 0.9em; }
.nn-media-title { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nn-media-problem { min-width: 0; color: var(--nn-danger); overflow-wrap: anywhere; }
.ProseMirror .nn-media-link { display: inline-flex; align-items: center; gap: 5px; color: var(--nn-text); text-decoration-color: var(--nn-border); text-underline-offset: 3px; }
.ProseMirror .nn-media-link:hover { text-decoration-color: currentColor; }
.nn-media-link .nn-icon { width: 13px; height: 13px; }
.ProseMirror .nn-media .nn-block-actions { position: static; margin-left: auto; }
.ProseMirror .nn-media:is(:hover, :focus-within, .ProseMirror-selectednode) .nn-block-actions { opacity: 1; }
.ProseMirror .nn-media:is([data-state='broken'], [data-state='failed']) { padding: 6px 12px; border: 1px dashed var(--nn-border); border-radius: 6px; }
.ProseMirror .nn-media[data-state='failed'] > :is(video, audio) { display: none; }

.nn-editor-area .nn-panel { max-width: 100%; }
.nn-editor-area .nn-equation-form { width: 420px; }
.nn-editor-area .nn-equation-form textarea { display: block; box-sizing: border-box; width: 100%; min-height: 72px; padding: 6px 8px; border: 1px solid var(--nn-border); border-radius: 4px; background: var(--nn-surface); color: var(--nn-text); font: 13px/1.55 ui-monospace, 'SF Mono', Menlo, monospace; resize: vertical; }
.nn-editor-area .nn-equation-form textarea:focus-visible { outline: 2px solid var(--nn-accent); outline-offset: 1px; }
.nn-equation-preview { min-height: 56px; max-height: 240px; margin-top: 8px; padding: 0 8px; overflow: auto; border-radius: 4px; background: var(--nn-gray-background); }

@media (hover: none) {
  .nn-block-actions { opacity: 1; }
  .ProseMirror .nn-block-actions > button { min-height: 40px; }
  .ProseMirror :is(.nn-toc, .nn-breadcrumb) button { min-height: 40px; }
  .ProseMirror :is(.nn-bookmark, .nn-equation) > .nn-block-actions { position: static; padding: 0 6px 6px; }
}
@container nn-page-text (max-width: 400px) {
  /* Over a short line they would cover the equation. */
  .ProseMirror .nn-equation > .nn-block-actions { position: static; justify-content: flex-end; background: none; }
}
@media print { .nn-block-actions { display: none; } }
`;
