import { useEffect, useRef, useState } from 'react';
import type { ReactElement, RefObject } from 'react';
import type { Editor } from '@tiptap/core';
import type { XmlFragment } from 'yjs';
import type { CommentAnchor } from '../../comments/types.js';
import {
  scrollToHighlight,
  selectionAnchor,
  showCommentHighlights,
} from '../../editor/comment-highlights.js';
import { hasSelectedText } from '../../editor/slash-commands.js';
import { Icon } from './icons.js';
import { textBox, useFloating } from './use-editor.js';

/** What the comments of the page need from its text. */
export interface CommentSurface {
  /** The threads to highlight, by ID. */
  readonly anchors: ReadonlyMap<string, CommentAnchor>;
  readonly activeThreadId: string | null;
  readonly canComment: boolean;
  /** A new number scrolls to the text of this thread. */
  readonly reveal: { readonly threadId: string; readonly seq: number } | null;
  readonly onComment: (anchor: CommentAnchor) => void;
  readonly onSelectThread: (threadId: string) => void;
  readonly onMissing: (threadIds: ReadonlySet<string>) => void;
}

export const COMMENT_KEYS = 'Mod+Shift+M';

/**
 * Highlights the commented text and returns how to comment on the selection, or `undefined` when the
 * user may not comment.
 */
export function useCommentSurface(
  editor: Editor | null,
  fragment: RefObject<XmlFragment | null>,
  surface: CommentSurface | undefined,
): (() => void) | undefined {
  const latest = useRef(surface);
  latest.current = surface;
  const highlights = useRef<ReturnType<typeof showCommentHighlights> | null>(null);

  const comment =
    editor === null || surface?.canComment !== true
      ? undefined
      : (): void => {
          if (fragment.current === null) return;
          const anchor = selectionAnchor(editor, fragment.current);
          if (anchor !== null) latest.current?.onComment(anchor);
        };
  const commentRef = useRef(comment);
  commentRef.current = comment;

  useEffect(() => {
    if (editor === null) return;
    const shown = showCommentHighlights(
      editor,
      () => fragment.current as XmlFragment,
      () => ({
        anchors: latest.current?.anchors ?? new Map(),
        activeId: latest.current?.activeThreadId ?? null,
        onMissing: (ids) => latest.current?.onMissing(ids),
        onSelect: (id) => latest.current?.onSelectThread(id),
      }),
    );
    highlights.current = shown;
    // On the document, because a page that is read-only cannot take the focus.
    const onKeyDown = (event: KeyboardEvent): void => {
      const isKey = (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey;
      if (!isKey || event.key.toLowerCase() !== 'm' || editor.isDestroyed) return;
      const selected = window.getSelection()?.anchorNode;
      if (!selected || !editor.view.dom.contains(selected) || !commentRef.current) return;
      event.preventDefault();
      commentRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      highlights.current = null;
      shown.stop();
    };
  }, [editor]);

  const anchorsKey = JSON.stringify([...(surface?.anchors ?? []), surface?.activeThreadId ?? null]);
  useEffect(() => highlights.current?.refresh(), [editor, anchorsKey]);

  const reveal = surface?.reveal ?? null;
  const revealedSeq = useRef(0);
  // The thread or the text can still be on its way, so it is tried again when the threads change.
  useEffect(() => {
    if (editor === null || reveal === null || reveal.seq === revealedSeq.current) return;
    // After the highlights of this render are in the text.
    const frame = requestAnimationFrame(() => {
      if (scrollToHighlight(editor, reveal.threadId)) revealedSeq.current = reveal.seq;
    });
    return () => cancelAnimationFrame(frame);
  }, [editor, reveal?.seq, anchorsKey]);

  return comment;
}

/** The toolbar of a page that is read-only, for somebody who may comment on it. */
export function SelectionCommentButton(props: {
  readonly editor: Editor;
  readonly onComment: () => void;
}): ReactElement | null {
  const { editor } = props;
  const { from, to } = editor.state.selection;
  const { ref, style } = useFloating<HTMLDivElement>({
    anchor: () => textBox(editor, from, to),
    prefer: 'above',
  });
  // A page that is read-only keeps its selection after the user clicked away.
  const [isSelecting, setSelecting] = useState(false);
  useEffect(() => {
    const check = (): void => {
      const selection = window.getSelection();
      const node = selection?.anchorNode;
      const isInText = !!node && !editor.isDestroyed && editor.view.dom.contains(node);
      setSelecting(isInText && selection?.isCollapsed === false);
    };
    check();
    document.addEventListener('selectionchange', check);
    return () => document.removeEventListener('selectionchange', check);
  }, [editor]);
  if (!isSelecting || !hasSelectedText(editor)) return null;
  return (
    <div ref={ref} className="nn-floating nn-bubble" style={style}>
      <div role="toolbar" aria-label="Selected text" data-testid="bubble-toolbar">
        <button
          type="button"
          aria-label="Comment"
          title={`Comment (${COMMENT_KEYS})`}
          onMouseDown={(event) => event.preventDefault()}
          onClick={props.onComment}
        >
          <Icon name="comment" /> Comment
        </button>
      </div>
    </div>
  );
}
