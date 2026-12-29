import { fontSizes, radii, spacing } from '@notnote/ui';

const GLYPHS = {
  bold: 'B',
  italic: 'I',
  strike: 'S',
  code: '<>',
  paragraph: '¶',
  heading1: 'H1',
  heading2: 'H2',
  bulletList: '•≡',
  orderedList: '1.',
  blockquote: '❝',
  codeBlock: '{ }',
} as const;

const glyphRules = Object.entries(GLYPHS)
  .map(([id, glyph]) => {
    const button = `.nn-shell [data-testid='format-toolbar'] [data-testid='format-btn-${id}']`;
    // Only a button with a glyph hides its label, so that a new action never shows up blank.
    return `${button} { font-size: 0; }\n${button}::before { content: '${glyph}'; }`;
  })
  .join('\n');

/**
 * The editor component brings its own status lines and save button. They are placed into the top bar
 * from here: `main` is their containing block, so nothing between may be positioned.
 */
export const PAGE_CSS = `
.nn-shell > main { position: relative; display: flex; flex: 1; flex-direction: column; min-width: 0; }
.nn-topbar { display: flex; flex: none; align-items: center; gap: ${spacing[2]}; height: 48px; padding: 0 ${spacing[3]}; }
.nn-crumbs { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; }
.nn-crumb { padding: 0 ${spacing[2]}; }
.nn-page-controls { display: flex; flex: none; align-items: center; gap: ${spacing[1]}; }
.nn-shell .nn-share-trigger { width: 56px; min-height: 28px; }
[data-testid='page-breadcrumbs'] { overflow: hidden; color: var(--nn-text-muted); }
[data-testid='page-breadcrumbs'] ol { display: flex; align-items: center; margin: 0; padding: 0; list-style: none; }
[data-testid='page-breadcrumbs'] li { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: pre; }
[data-testid='page-breadcrumbs'] li:not([aria-current]) { display: flex; flex: 0 1 auto; align-items: center; }
[data-testid='page-breadcrumbs'] li[aria-current='page'] { padding: 0 6px; color: var(--nn-text); }
[data-testid='page-breadcrumbs'] button { max-width: 180px; overflow: hidden; padding: 2px 6px; border: 0; border-radius: ${radii.sm}; background: transparent; text-overflow: ellipsis; vertical-align: bottom; }
[data-testid='page-breadcrumbs'] button:hover { background: var(--nn-hover); }
[data-testid='breadcrumbs-loading'] { padding: 0 6px; }
.nn-scroll { flex: 1; min-height: 0; overflow: auto; padding: 0 ${spacing[6]} 96px; }
.nn-scroll > [role='alert'] { max-width: 720px; margin: ${spacing[2]} auto; }
.nn-scroll > [role='alert'] p { margin-bottom: ${spacing[1]}; }
.nn-page { max-width: 720px; margin: 0 auto; }
.nn-title { margin: 56px 0 ${spacing[3]}; }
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
  font-family: var(--nn-serif);
  font-size: 40px;
  font-weight: 700;
  letter-spacing: -0.015em;
  line-height: 1.2;
}
.nn-shell .nn-title textarea:focus-visible { outline: none; }
.nn-title textarea::placeholder { opacity: 0.4 !important; }
.nn-shell .nn-title-unsaved { display: flex; flex-wrap: wrap; align-items: center; gap: ${spacing[2]}; margin-top: ${spacing[2]}; }

.nn-topbar:has(.nn-page-controls) .nn-crumbs { padding-right: 360px; }
.nn-editor-frame > [data-testid='content-status'], .nn-editor-frame > [data-testid='collab-status'] {
  position: absolute;
  top: 15px;
  overflow: hidden;
  color: var(--nn-text-muted);
  font-size: ${fontSizes.xs};
  text-align: right;
  white-space: nowrap;
}
.nn-editor-frame > [data-testid='content-status'] { right: 336px; width: 120px; }
.nn-editor-frame > [data-testid='collab-status'] { right: 238px; width: 92px; }
.nn-editor-frame > [data-testid='content-status'][data-state='dirty'] { color: var(--nn-text); }
.nn-editor-frame > [data-testid='content-status'][data-state='error'] { color: var(--nn-danger); }
.nn-editor-frame > [data-testid='collab-status']::before { content: ''; display: inline-block; width: 6px; height: 6px; margin-right: 6px; border-radius: 50%; background: var(--nn-text-muted); vertical-align: 1px; }
.nn-editor-frame > [data-testid='collab-status'][data-state='open']::before { background: var(--nn-green-text); }
.nn-shell .nn-editor-frame > button {
  position: absolute;
  top: 10px;
  right: 108px;
  height: 28px;
  padding: 0 ${spacing[3]};
  border: 1px solid var(--nn-border);
  border-radius: ${radii.sm};
  background: var(--nn-background);
  white-space: nowrap;
}
.nn-shell .nn-editor-frame > button:not(:disabled):hover { background: var(--nn-hover); }
.nn-editor-frame > [data-testid='content-read-only'] { margin-bottom: ${spacing[3]}; }

.nn-shell [data-testid='format-toolbar'] { display: flex; flex-wrap: wrap; gap: 2px; margin: 0 0 ${spacing[3]} -6px; padding-bottom: ${spacing[1]}; border-bottom: 1px solid var(--nn-line); }
.nn-shell [data-testid='format-toolbar'] button { min-width: 28px; min-height: 0; height: 28px; padding: 0 6px; border: 0; border-radius: ${radii.sm}; background: transparent; color: var(--nn-text-muted); font-size: 13px; }
.nn-shell [data-testid='format-toolbar'] button::before { font-size: 13px; font-weight: 600; }
[data-testid='format-btn-italic']::before { font-style: italic; font-family: var(--nn-serif); }
[data-testid='format-btn-strike']::before { text-decoration: line-through; }
${glyphRules}
.nn-shell [data-testid='format-toolbar'] button:not(:disabled):hover { background: var(--nn-hover); color: var(--nn-text); }
.nn-shell [data-testid='format-toolbar'] button[aria-pressed='true'] { background: var(--nn-active); color: var(--nn-text); }

[data-testid='content-editor'] .ProseMirror { outline: none; padding-bottom: ${spacing[1]}; font-size: ${fontSizes.md}; line-height: 1.65; caret-color: var(--nn-text); }
[data-testid='content-editor'] .ProseMirror > * { margin: 0; padding-top: 3px; padding-bottom: 3px; }
[data-testid='content-editor'] .ProseMirror h1 { margin-top: ${spacing[6]}; font-size: 28px; line-height: 1.3; }
[data-testid='content-editor'] .ProseMirror h2 { margin-top: ${spacing[4]}; font-size: ${fontSizes.xl}; line-height: 1.3; }
[data-testid='content-editor'] .ProseMirror h3 { margin-top: ${spacing[3]}; font-size: ${fontSizes.lg}; line-height: 1.35; }
[data-testid='content-editor'] .ProseMirror ul { padding-left: 24px; list-style: disc; }
[data-testid='content-editor'] .ProseMirror ol { padding-left: 24px; }
[data-testid='content-editor'] .ProseMirror li p { margin: 0; }
[data-testid='content-editor'] .ProseMirror blockquote { margin: ${spacing[1]} 0; padding-left: ${spacing[4]}; border-left: 3px solid var(--nn-text); }
[data-testid='content-editor'] .ProseMirror blockquote p { margin: 0; }
[data-testid='content-editor'] .ProseMirror pre { margin: ${spacing[2]} 0; padding: ${spacing[3]} ${spacing[4]}; overflow-x: auto; border-radius: ${radii.md}; background: var(--nn-surface); font: 13px/1.55 ui-monospace, 'SF Mono', Menlo, monospace; }
[data-testid='content-editor'] .ProseMirror :not(pre) > code { padding: 1px 4px; border-radius: ${radii.sm}; background: var(--nn-hover); font-family: ui-monospace, 'SF Mono', Menlo, monospace; font-size: 0.88em; }
[data-testid='content-editor'] .ProseMirror hr { margin: ${spacing[3]} 0; border: 0; border-top: 1px solid var(--nn-border); }
[data-testid='content-editor'] .ProseMirror > p:only-child:has(> br.ProseMirror-trailingBreak:only-child)::before { content: 'Write, or type / for blocks'; float: left; height: 0; color: var(--nn-text-muted); opacity: 0.6; pointer-events: none; }
.nn-shell [data-testid='slash-menu'] { width: 240px; padding: ${spacing[1]}; border-radius: ${radii.md} !important; background: var(--nn-background) !important; border: 0 !important; box-shadow: var(--nn-shadow); }
.nn-shell [data-testid='slash-menu'] button { min-height: 28px; padding: ${spacing[1]} ${spacing[2]}; border: 0; border-radius: ${radii.sm}; background: transparent; }
.nn-shell [data-testid='slash-menu'] button[data-highlighted='true'], .nn-shell [data-testid='slash-menu'] button:hover { background: var(--nn-hover); }

.nn-empty { max-width: 720px; margin: 18vh auto 0; }
.nn-empty h2 { font-family: var(--nn-serif); font-size: ${fontSizes.xxl}; }
.nn-empty p { margin: ${spacing[1]} 0 ${spacing[4]}; }

@media (max-width: 1100px) {
  .nn-topbar:has(.nn-page-controls) .nn-crumbs { padding-right: 0; }
  .nn-topbar:has(.nn-page-controls) + .nn-scroll { margin-top: 36px; }
  .nn-editor-frame > [data-testid='content-status'], .nn-editor-frame > [data-testid='collab-status'] { top: 56px; text-align: left; }
  .nn-editor-frame > [data-testid='content-status'] { right: auto; left: ${spacing[4]}; width: 106px; }
  .nn-editor-frame > [data-testid='collab-status'] { right: auto; left: 128px; text-align: left; }
  .nn-shell .nn-editor-frame > button { top: 50px; right: ${spacing[3]}; }
}
@media (max-width: 768px) {
  .nn-scroll { padding: 0 ${spacing[4]} 64px; }
  .nn-title { margin-top: ${spacing[6]}; }
  .nn-title textarea { font-size: ${fontSizes.xxl}; }
  .nn-shell .nn-icon-button, .nn-shell .nn-share-trigger { min-height: 36px; }
  .nn-shell .nn-icon-button { width: 36px; height: 36px; }
  .nn-shell [data-testid='format-toolbar'] button { min-width: 29px; height: 32px; padding: 0 3px; }
}
`;
