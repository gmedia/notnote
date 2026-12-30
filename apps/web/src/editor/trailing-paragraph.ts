import { Extension } from '@tiptap/core';
import { Plugin, Selection } from '@tiptap/pm/state';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { isLocalEdit } from './remote-changes.js';

/** Adds an empty paragraph at the end, unless there is one. */
export function withTrailingParagraph(state: EditorState): Transaction | null {
  const { paragraph } = state.schema.nodes;
  if (paragraph === undefined || state.doc.lastChild?.type === paragraph) return null;
  return state.tr.insert(state.doc.content.size, paragraph.create());
}

/** Whether Enter at the end of the last block makes a new line. If so, a click must not add one. */
export function endsWithOpenText({ doc }: EditorState): boolean {
  const last = doc.lastChild;
  return last !== null && last.isTextblock && last.type.spec.code !== true;
}

/**
 * Keeps a place to write below the last block. Unlike the extension of TipTap it waits for an edit
 * in this tab, or for a click below a block like a table, so a page that is only opened stays the
 * same.
 */
export const TrailingParagraph = Extension.create({
  name: 'trailingParagraph',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        appendTransaction: (transactions, _before, state) =>
          transactions.some(isLocalEdit) ? withTrailingParagraph(state) : null,
        props: {
          handleDOMEvents: {
            mousedown: (view, event) => {
              const last = view.dom.lastElementChild;
              if (!view.editable || event.target !== view.dom || last === null) return false;
              if (event.clientY <= last.getBoundingClientRect().bottom) return false;
              const added = endsWithOpenText(view.state) ? null : withTrailingParagraph(view.state);
              const tr = added ?? view.state.tr;
              view.dispatch(tr.setSelection(Selection.atEnd(tr.doc)));
              view.focus();
              event.preventDefault();
              return true;
            },
          },
        },
      }),
    ];
  },
});
