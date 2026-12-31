import { useRef } from 'react';
import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { isToolbarActionActive, runToolbarAction } from '../../format-toolbar.js';
import { hasSelectedText } from '../../editor/slash-commands.js';
import { FormatToolbar } from '../format-toolbar.js';
import { HistoryButtons } from './history-buttons.js';
import { Icon } from './icons.js';
import { useKeyboardInset } from './use-compact-screen.js';
import { useFocusWithin } from './use-editor.js';

interface CompactToolbarProps {
  readonly editor: Editor;
  /** Opens the menu of the block with the cursor. */
  readonly onBlockActions: () => void;
  /** Comments on the selected text; missing when the user may not comment. */
  readonly onComment: (() => void) | undefined;
}

/**
 * The bar above the keyboard on a narrow screen, while the text has the focus. It stands in for the
 * block handle and the key combinations, which a touch screen does not have.
 */
export function CompactToolbar({
  editor,
  onBlockActions,
  onComment,
}: CompactToolbarProps): ReactElement | null {
  const ref = useRef<HTMLDivElement>(null);
  const hasFocus = useFocusWithin(editor, ref);
  const inset = useKeyboardInset();
  if (!hasFocus) return null;
  return (
    <div
      ref={ref}
      className="nn-compact-toolbar"
      data-testid="compact-toolbar"
      style={{ bottom: inset }}
    >
      <button
        type="button"
        className="nn-compact-block"
        aria-label="Block actions"
        aria-haspopup="menu"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onBlockActions}
      >
        <Icon name="handle" />
      </button>
      {onComment !== undefined && hasSelectedText(editor) ? (
        <button
          type="button"
          aria-label="Comment"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onComment}
        >
          <Icon name="comment" />
        </button>
      ) : null}
      <FormatToolbar
        disabled={false}
        isActionActive={(id) => isToolbarActionActive(editor, id)}
        onRunAction={(id) => runToolbarAction(editor, id)}
      />
      <HistoryButtons editor={editor} />
    </div>
  );
}
