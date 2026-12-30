import { Extension } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import { isChangeOrigin } from '@tiptap/extension-collaboration';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorState, Transaction } from '@tiptap/pm/state';

const contentOrigin = new PluginKey<boolean>('contentOrigin');

/** Whether the last change came from the stored page, another person or undo. */
export function isFromSharedContent(state: EditorState): boolean {
  return contentOrigin.getState(state) ?? true;
}

export function isLocalEdit(transaction: Transaction): boolean {
  return transaction.docChanged && !isChangeOrigin(transaction);
}

/**
 * Keeps what the shared document says.
 *
 * Extensions answer a change with corrections of their own, for example links for addresses, cells
 * for incomplete tables or an empty paragraph at the end. After a change from the shared document
 * every open tab would make the same correction, which changes a page that nobody edits, and two
 * tabs could correct each other without end. So only an edit in this tab is corrected.
 */
function sharedContentPlugin(editor: Editor): Plugin<boolean> {
  let followsSharedChange = false;
  const reset = (): void => {
    followsSharedChange = false;
  };
  return new Plugin<boolean>({
    key: contentOrigin,
    state: {
      init: () => true,
      apply: (transaction, previous) =>
        transaction.docChanged ? isChangeOrigin(transaction) : previous,
    },
    filterTransaction: (transaction) => {
      if (isChangeOrigin(transaction)) {
        followsSharedChange = true;
        // The view is updated in the same task, unless the editor is closed meanwhile.
        queueMicrotask(reset);
        return true;
      }
      if (!transaction.docChanged) return true;
      return editor.options.editable && !followsSharedChange;
    },
    view: () => {
      reset();
      return { update: reset };
    },
  });
}

export const RemoteChanges = Extension.create({
  name: 'remoteChanges',
  // Before the collaboration extension, whose first change must already be seen.
  priority: 1100,
  addProseMirrorPlugins() {
    return [sharedContentPlugin(this.editor)];
  },
});
