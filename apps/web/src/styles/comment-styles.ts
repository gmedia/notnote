import { fontSizes, radii, spacing } from '@notnote/ui';

/** The comments panel, the mention list, the inbox and the highlight of commented text. */
export const COMMENT_CSS = `
.nn-stage { display: flex; flex: 1; min-height: 0; }
.nn-stage > .nn-scroll { min-width: 0; }
.nn-comments { display: flex; flex: none; flex-direction: column; width: clamp(300px, 30vw, 340px); min-height: 0; border-left: 1px solid var(--nn-line); background: var(--nn-background); }
.nn-comments-head { display: flex; flex: none; align-items: center; gap: ${spacing[1]}; padding: ${spacing[2]} ${spacing[2]} ${spacing[2]} ${spacing[3]}; }
.nn-comments-head h2 { flex: 1; font-size: ${fontSizes.sm}; font-weight: 600; outline: none; }
.nn-comments-filter { display: flex; gap: 2px; }
.nn-shell .nn-comments .nn-filter-button { min-height: 28px; white-space: nowrap; padding: 0 ${spacing[2]}; border: 0; border-radius: ${radii.sm}; background: transparent; }
.nn-shell .nn-comments .nn-filter-button:hover { background: var(--nn-hover); }
.nn-shell .nn-comments .nn-filter-button[aria-pressed='true'] { background: var(--nn-active); font-weight: 600; }
.nn-comments-body { flex: 1; min-height: 0; overflow-y: auto; padding: ${spacing[1]} ${spacing[3]} ${spacing[8]}; }
.nn-comments-note { padding: ${spacing[2]} 0; color: var(--nn-text-muted); overflow-wrap: anywhere; }
.nn-thread-list { display: flex; flex-direction: column; }
.nn-thread { display: flex; flex-direction: column; gap: ${spacing[2]}; margin: 0 -${spacing[2]}; padding: ${spacing[3]} ${spacing[2]}; border-top: 1px solid var(--nn-line); border-radius: ${radii.sm}; }
.nn-thread[aria-current='true'] { background: var(--nn-hover); }
.nn-comment-list { display: flex; flex-direction: column; gap: ${spacing[3]}; }
.nn-comment { display: flex; gap: ${spacing[2]}; }
.nn-comment-main { flex: 1; min-width: 0; }
.nn-comment-head { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
.nn-comment-head strong { color: var(--nn-text); font-size: ${fontSizes.sm}; }
.nn-comment-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.nn-comment-mention { border-radius: ${radii.sm}; background: var(--nn-blue-background); color: var(--nn-blue-text); padding: 0 2px; }
.nn-comment-actions, .nn-thread-actions { display: flex; flex-wrap: wrap; gap: ${spacing[2]}; }
.nn-shell .nn-comments .nn-link-button { min-height: 24px; padding: 0 ${spacing[1]}; margin-left: -${spacing[1]}; border: 0; border-radius: ${radii.sm}; background: transparent; color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
.nn-shell .nn-comments .nn-link-button:hover { background: var(--nn-hover); color: var(--nn-text); }
.nn-shell .nn-comments .nn-link-button.nn-danger { color: var(--nn-danger); }
.nn-avatar { display: inline-grid; flex: none; place-items: center; width: 24px; height: 24px; border-radius: ${radii.full}; background: var(--nn-active); font-size: ${fontSizes.xs}; font-weight: 700; }
.nn-quote { display: flex; align-items: center; gap: ${spacing[2]}; }
.nn-shell .nn-comments button.nn-quote { display: block; width: 100%; min-height: 0; padding: 0; border: 0; background: transparent; text-align: left; }
.nn-quote q { display: -webkit-box; flex: 1; min-width: 0; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 3; padding: 0 2px; background: var(--nn-yellow-background); border-radius: ${radii.sm}; white-space: pre-wrap; overflow-wrap: anywhere; }
.nn-quote[data-state='gone'] { flex-direction: column; align-items: flex-start; gap: 0; }
.nn-quote[data-state='gone'] q { background: var(--nn-gray-background); color: var(--nn-text-muted); }
.nn-quote[data-state='gone'] p, .nn-thread-note { color: var(--nn-text-muted); font-size: ${fontSizes.xs}; }
.nn-composer { position: relative; display: flex; flex-direction: column; gap: ${spacing[2]}; }
[data-composer='new'] { padding-bottom: ${spacing[3]}; }
.nn-shell .nn-composer textarea { display: block; width: 100%; max-height: 220px; resize: vertical; field-sizing: content; min-height: 56px; padding: ${spacing[2]}; border: 1px solid var(--nn-border); border-radius: ${radii.sm}; background: var(--nn-background); line-height: 1.5; }
.nn-composer textarea::placeholder { color: var(--nn-text-muted); }
.nn-composer-actions { display: flex; justify-content: flex-end; gap: ${spacing[2]}; }
.nn-composer-error { color: var(--nn-danger); overflow-wrap: anywhere; }
.nn-shell .nn-comments [role='alert'].nn-composer-error { padding: ${spacing[1]} ${spacing[2]}; }
.nn-mention-list { max-height: 200px; overflow-y: auto; padding: ${spacing[1]} !important; border-radius: ${radii.md}; background: var(--nn-background); box-shadow: var(--nn-shadow); }
.nn-mention-list .nn-option:hover { background: var(--nn-hover); }
.nn-comments-trigger { position: relative; }
.nn-count { display: inline-block; min-width: 16px; padding: 0 4px; border-radius: ${radii.full}; background: var(--nn-active); color: var(--nn-text); font-size: 11px; font-weight: 600; line-height: 16px; text-align: center; font-variant-numeric: tabular-nums; }
.nn-comments-trigger .nn-count { position: absolute; top: 0; right: -2px; background: var(--nn-text); color: var(--nn-background); }
.nn-unsent { display: flex; flex-wrap: wrap; align-items: center; gap: ${spacing[2]}; max-width: 720px; margin: ${spacing[2]} auto; padding: ${spacing[2]} ${spacing[3]}; border-radius: ${radii.sm}; background: var(--nn-yellow-background); }
.nn-scroll > .nn-unsent[role='alert'] { margin: ${spacing[2]} auto; }
.nn-unsent p { flex: 1; min-width: 200px; }
.nn-unsent textarea { flex-basis: 100%; padding: ${spacing[2]}; border: 1px solid var(--nn-border); border-radius: ${radii.sm}; background: var(--nn-background); }
.nn-stranded { display: flex; flex-direction: column; align-items: flex-start; gap: ${spacing[2]}; margin-bottom: ${spacing[3]}; padding: ${spacing[2]} ${spacing[3]}; border-radius: ${radii.sm}; background: var(--nn-yellow-background); }

.nn-modal.nn-inbox { width: min(560px, calc(100vw - 24px)); margin-top: 10vh; }
.nn-inbox .nn-modal-header h2 { flex: 1; outline: none; }
.nn-inbox-list { display: flex; flex-direction: column; }
.nn-inbox-entry { display: flex; align-items: flex-start; gap: ${spacing[1]}; border-top: 1px solid var(--nn-line); padding: ${spacing[1]} 0; }
.nn-shell .nn-inbox-entry .nn-inbox-open { display: flex; flex: 1; gap: ${spacing[2]}; min-width: 0; padding: ${spacing[2]}; border: 0; border-radius: ${radii.sm}; background: transparent; text-align: left; white-space: normal; }
.nn-shell .nn-inbox-entry .nn-inbox-open:hover { background: var(--nn-hover); }
.nn-inbox-entry[data-unread] .nn-avatar { background: var(--nn-blue-text); color: var(--nn-background); }
.nn-inbox-text { display: flex; flex: 1; flex-direction: column; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
.nn-inbox-text .nn-comment-text { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
.nn-inbox-text .nn-icon, .nn-inbox-text .nn-page-emoji { margin-right: ${spacing[1]}; vertical-align: -3px; }
.nn-inbox-text .nn-muted { font-size: ${fontSizes.xs}; }

[data-testid='content-editor'] .ProseMirror .nn-commented { background: var(--nn-yellow-background); border-bottom: 2px solid color-mix(in srgb, var(--nn-yellow-text) 55%, transparent); cursor: pointer; }
[data-testid='content-editor'] .ProseMirror .nn-commented-active { background: color-mix(in srgb, var(--nn-yellow-text) 18%, var(--nn-yellow-background)); border-bottom-color: var(--nn-yellow-text); }

@media (max-width: 768px) {
  /* Below the top bar. It is placed in main, like the share popover. */
  .nn-comments { position: absolute; inset: 56px 0 0; z-index: 25; width: auto; border-left: 0; }
  .nn-shell .nn-comments .nn-filter-button, .nn-shell .nn-comments .nn-link-button,
  .nn-shell .nn-comments button.nn-quote, .nn-shell .nn-comments .nn-button { min-height: 40px; }
  .nn-shell .nn-composer textarea { font-size: ${fontSizes.md}; }
  .nn-comments-trigger .nn-count { top: 4px; right: 2px; }
}
`;
