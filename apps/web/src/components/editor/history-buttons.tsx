import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { Icon } from './icons.js';

/** Undo and redo of the changes of this user only. */
export function HistoryButtons({ editor }: { readonly editor: Editor | null }): ReactElement {
  const isEditable = editor?.isEditable === true;
  return (
    <div role="toolbar" aria-label="History" data-testid="history-toolbar" className="nn-history">
      <button
        type="button"
        aria-label="Undo"
        title="Undo (Mod+Z)"
        disabled={!isEditable || !editor.can().undo()}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => editor?.chain().focus().undo().run()}
      >
        <Icon name="undo" />
      </button>
      <button
        type="button"
        aria-label="Redo"
        title="Redo (Mod+Shift+Z)"
        disabled={!isEditable || !editor.can().redo()}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => editor?.chain().focus().redo().run()}
      >
        <Icon name="redo" />
      </button>
    </div>
  );
}
