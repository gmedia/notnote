import type { Editor } from '@tiptap/core';
import { Fragment, Slice } from '@tiptap/pm/model';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';

/**
 * Puts blocks without text at a position, or at the cursor: in place of an empty line, and below a
 * line with text.
 */
export function insertBlocks(
  editor: Editor,
  blocks: readonly ProseMirrorNode[],
  at?: number,
): boolean {
  const [first] = blocks;
  if (first === undefined || !editor.isEditable) return false;
  const { tr, selection } = editor.state;
  const { $from } = selection;
  if (at !== undefined) tr.insert(at, blocks);
  else if ($from.parent.isTextblock && $from.parent.content.size > 0)
    tr.insert($from.after(), blocks);
  else if (blocks.length === 1) tr.replaceSelectionWith(first);
  else tr.replaceSelection(new Slice(Fragment.from(blocks), 0, 0));
  editor.view.dispatch(tr.scrollIntoView());
  editor.view.focus();
  return true;
}
