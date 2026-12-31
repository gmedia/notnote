/**
 * Shows where the threads of a page belong in its text. The highlight is a decoration of this editor
 * only: nothing is added to the shared document.
 */
import { Extension } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import { isChangeOrigin } from '@tiptap/extension-collaboration';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type * as Y from 'yjs';
import { createAnchor, findAnchors } from '../comments/anchor.js';
import type { TextRange } from '../comments/anchor.js';
import type { CommentAnchor } from '../comments/types.js';

/** While the user types, the highlights move with the text; the lookup waits for a pause. */
export const LOCAL_LOOKUP_MS = 250;
/** Opening the panel moves the text, so a click first waits whether it becomes a double click. */
const CLICK_MS = 300;

const highlightKey = new PluginKey<DecorationSet>('commentHighlights');

/** Part of every page editor; it shows nothing until it is given anchors. */
export const CommentHighlights = Extension.create({
  name: 'commentHighlights',
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: highlightKey,
        state: {
          init: () => DecorationSet.empty,
          // Between two lookups the highlights move with the edits of this tab.
          apply: (transaction, set) =>
            (transaction.getMeta(highlightKey) as DecorationSet | undefined) ??
            set.map(transaction.mapping, transaction.doc),
        },
        props: {
          decorations: (state) => highlightKey.getState(state),
        },
      }),
    ];
  },
});

export interface HighlightOptions {
  readonly anchors: ReadonlyMap<string, CommentAnchor>;
  readonly activeId: string | null;
  /** Gets the threads whose text is not in the page, after every change. */
  readonly onMissing: (threadIds: ReadonlySet<string>) => void;
  readonly onSelect: (threadId: string) => void;
}

/** Keeps the highlights of one editor up to date until the returned function is called. */
export function showCommentHighlights(
  editor: Editor,
  fragment: () => Y.XmlFragment,
  options: () => HighlightOptions,
): { readonly refresh: () => void; readonly stop: () => void } {
  let isScheduled = false;
  let isStopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let clickTimer: ReturnType<typeof setTimeout> | undefined;

  const update = (): void => {
    isScheduled = false;
    clearTimeout(timer);
    if (isStopped || editor.isDestroyed) return;
    const { anchors, activeId, onMissing } = options();
    const found = findAnchors(editor.state.doc, fragment(), anchors);
    onMissing(new Set([...anchors.keys()].filter((id) => !found.has(id))));
    const isShowing = (highlightKey.getState(editor.state)?.find().length ?? 0) > 0;
    if (found.size === 0 && !isShowing) return;
    // A change from the shared document replaces the whole text and drops its decorations, so they
    // are set again after every change.
    const decorations = [...found].map(([threadId, { from, to }]: [string, TextRange]) =>
      Decoration.inline(from, to, {
        class: threadId === activeId ? 'nn-commented nn-commented-active' : 'nn-commented',
        'data-comment-thread': threadId,
      }),
    );
    const set = DecorationSet.create(editor.state.doc, decorations);
    editor.view.dispatch(editor.state.tr.setMeta(highlightKey, set));
  };
  const refresh = (): void => {
    if (isScheduled || isStopped) return;
    isScheduled = true;
    // After the collaboration binding has written the edit to the shared document.
    queueMicrotask(update);
  };
  const onUpdate = ({ transaction }: { readonly transaction: Transaction }): void => {
    if (isChangeOrigin(transaction)) {
      refresh();
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(update, LOCAL_LOOKUP_MS);
  };
  const onClick = (event: MouseEvent): void => {
    clearTimeout(clickTimer);
    if (event.detail > 1 || !(event.target instanceof Element)) return;
    const mark = event.target.closest('[data-comment-thread]');
    const threadId = mark?.getAttribute('data-comment-thread');
    if (!threadId) return;
    clickTimer = setTimeout(() => {
      if (!editor.isDestroyed && editor.state.selection.empty) options().onSelect(threadId);
    }, CLICK_MS);
  };
  editor.on('update', onUpdate);
  editor.view.dom.addEventListener('click', onClick);
  refresh();

  return {
    refresh,
    stop: () => {
      isStopped = true;
      clearTimeout(timer);
      clearTimeout(clickTimer);
      if (editor.isDestroyed) return;
      editor.off('update', onUpdate);
      editor.view.dom.removeEventListener('click', onClick);
      editor.view.dispatch(editor.state.tr.setMeta(highlightKey, DecorationSet.empty));
    },
  };
}

/** Returns `false` while the text of the thread is not highlighted. */
export function scrollToHighlight(editor: Editor, threadId: string): boolean {
  if (editor.isDestroyed) return false;
  const mark = editor.view.dom.querySelector(`[data-comment-thread="${CSS.escape(threadId)}"]`);
  mark?.scrollIntoView({ block: 'center' });
  return mark !== null;
}

/** The anchor for the selected text, or null if no text is selected. */
export function selectionAnchor(editor: Editor, fragment: Y.XmlFragment): CommentAnchor | null {
  const { from, to, empty } = editor.state.selection;
  if (empty || editor.isDestroyed) return null;
  return createAnchor(editor.state.doc, fragment, { from, to });
}
