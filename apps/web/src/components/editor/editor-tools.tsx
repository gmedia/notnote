import { useEffect, useState } from 'react';
import type { ReactElement, RefObject } from 'react';
import type { Editor } from '@tiptap/core';
import { filesOf } from '../../editor/file-handling.js';
import { TrackedPlace } from '../../editor/insert-blocks.js';
import { MEDIA_TYPES } from '../../editor/media.js';
import type { SlashRequest } from '../../editor/slash-commands.js';
import { BlockHandle } from './block-handle.js';
import { BookmarkPanel } from './bookmark-panel.js';
import { BubbleToolbar } from './bubble-toolbar.js';
import { ChildPageStatus, useChildPageCreation } from './child-page-status.js';
import { ColumnsToolbar } from './columns-toolbar.js';
import { CompactToolbar } from './compact-toolbar.js';
import { EquationPanel } from './equation-panel.js';
import { FileNotice } from './file-notice.js';
import { ImagePanel } from './image-panel.js';
import { MediaPanel } from './media-panel.js';
import { PageMentionMenu } from './page-mention-menu.js';
import { SlashMenu } from './slash-menu.js';
import { TableToolbar } from './table-toolbar.js';
import { useCompactScreen } from './use-compact-screen.js';
import type { MentionState } from '../../page-mentions.js';

/** The form for a new block, and where the block goes. */
interface NewBlock {
  readonly request: Exclude<SlashRequest, 'image' | 'childPage'>;
  readonly place: TrackedPlace;
}

interface EditorToolsProps {
  readonly editor: Editor;
  /** The element around the editor, which all tools are placed in. */
  readonly area: RefObject<HTMLElement | null>;
  /** Comments on the selected text; missing when the user may not comment. */
  readonly onComment: (() => void) | undefined;
  readonly mentions?: MentionState;
}

/**
 * Everything that floats over the text. A page that is read-only shows none of it. The parent has to
 * render it again after every change of the editor.
 */
export function EditorTools({
  editor,
  area,
  onComment,
  mentions,
}: EditorToolsProps): ReactElement | null {
  const [isInsertingImage, setInsertingImage] = useState(false);
  const [newBlock, setNewBlock] = useState<NewBlock | null>(null);
  const childPages = useChildPageCreation(editor, mentions);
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
  useEffect(() => () => newBlock?.place.stop(), [newBlock]);
  const onRequest = (request: SlashRequest): void => {
    switch (request) {
      case 'image':
        setInsertingImage(true);
        return;
      case 'childPage':
        childPages.create(new TrackedPlace(editor));
        return;
      default:
        setNewBlock({ request, place: new TrackedPlace(editor) });
    }
  };
  /** What the form of a block needs for a new one. */
  const formFor = (request: NewBlock['request']) => ({
    editor,
    place: newBlock?.request === request ? newBlock.place : null,
    onInserted: () => setNewBlock(null),
  });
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
          onComment={onComment}
        />
      ) : null}
      {wasFocused ? <TableToolbar editor={editor} /> : null}
      {wasFocused ? <ColumnsToolbar editor={editor} /> : null}
      {/* On a narrow screen the comment button is in the bar below, so that this one keeps one line. */}
      <BubbleToolbar editor={editor} onComment={isCompact ? undefined : onComment} />
      <ImagePanel
        editor={editor}
        isInserting={isInsertingImage}
        onInserted={() => setInsertingImage(false)}
      />
      <BookmarkPanel {...formFor('bookmark')} />
      <EquationPanel {...formFor('equation')} />
      {MEDIA_TYPES.map((type) => (
        <MediaPanel key={type} type={type} {...formFor(type)} />
      ))}
      <ChildPageStatus editor={editor} creation={childPages} />
      <SlashMenu editor={editor} canCreatePage={mentions !== undefined} onRequest={onRequest} />
      {mentions === undefined ? null : <PageMentionMenu editor={editor} mentions={mentions} />}
    </>
  );
}
