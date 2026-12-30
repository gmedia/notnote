import { useEffect, useState } from 'react';
import type { ReactElement, RefObject } from 'react';
import type { Editor } from '@tiptap/core';
import { filesOf } from '../../editor/file-handling.js';
import { BlockHandle } from './block-handle.js';
import { BubbleToolbar } from './bubble-toolbar.js';
import { CompactToolbar } from './compact-toolbar.js';
import { FileNotice } from './file-notice.js';
import { ImagePanel } from './image-panel.js';
import { SlashMenu } from './slash-menu.js';
import { TableToolbar } from './table-toolbar.js';
import { useCompactScreen } from './use-compact-screen.js';

interface EditorToolsProps {
  readonly editor: Editor;
  /** The element around the editor, which all tools are placed in. */
  readonly area: RefObject<HTMLElement | null>;
}

/**
 * Everything that floats over the text. A page that is read-only shows none of it. The parent has to
 * render it again after every change of the editor.
 */
export function EditorTools({ editor, area }: EditorToolsProps): ReactElement | null {
  const [isInsertingImage, setInsertingImage] = useState(false);
  // Before the first click the cursor is at the start, but the user did not put it there.
  const [wasFocused, setWasFocused] = useState(false);
  const [blockMenuRequest, setBlockMenuRequest] = useState(0);
  const isCompact = useCompactScreen();
  useEffect(() => {
    const onFocus = (): void => setWasFocused(true);
    editor.on('focus', onFocus);
    return () => {
      editor.off('focus', onFocus);
    };
  }, [editor]);
  const files = filesOf(editor);
  if (editor.isDestroyed || !editor.isEditable) return null;
  return (
    <>
      {files === null ? null : <FileNotice files={files} />}
      <BlockHandle editor={editor} area={area} openRequest={blockMenuRequest} />
      {isCompact ? (
        <CompactToolbar
          editor={editor}
          onBlockActions={() => setBlockMenuRequest((count) => count + 1)}
        />
      ) : null}
      {wasFocused ? <TableToolbar editor={editor} /> : null}
      <BubbleToolbar editor={editor} />
      <ImagePanel
        editor={editor}
        isInserting={isInsertingImage}
        onInserted={() => setInsertingImage(false)}
      />
      <SlashMenu editor={editor} onAskForImage={() => setInsertingImage(true)} />
    </>
  );
}
