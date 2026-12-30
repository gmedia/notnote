import { Extension } from '@tiptap/core';
import { Selection } from '@tiptap/pm/state';

export interface TitleExitOptions {
  readonly onExit: () => void;
}

/** ArrowUp on the first line of a page leaves the text for the title above it. */
export const TitleExit = Extension.create<TitleExitOptions>({
  name: 'titleExit',
  addOptions() {
    return { onExit: () => undefined };
  },
  addKeyboardShortcuts() {
    const { editor, options } = this;
    return {
      ArrowUp: () => {
        const { selection, doc } = editor.state;
        const isFirstLine =
          selection.empty &&
          selection.$from.parent === Selection.atStart(doc).$from.parent &&
          editor.view.endOfTextblock('up');
        if (isFirstLine) options.onExit();
        return isFirstLine;
      },
    };
  },
});
