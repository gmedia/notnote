import type { Editor } from '@tiptap/core';
import { NodeSelection, Selection, TextSelection } from '@tiptap/pm/state';
import type { Transaction } from '@tiptap/pm/state';
import { duplicateBlock, moveBlock, moveBlockTo, removeBlock } from './block-moves.js';
import type { Direction } from './block-moves.js';
import { turnInto } from './block-kinds.js';
import type { BlockKind } from './block-kinds.js';
import { hasLead } from './block-tree.js';
import type { Block } from './block-tree.js';

/** Puts the cursor to the same text as before, or selects a block that has no text. */
function selectIn(tr: Transaction, pos: number, offset: number): void {
  const node = tr.doc.nodeAt(pos);
  if (node === null) return;
  if (node.isAtom && NodeSelection.isSelectable(node)) {
    tr.setSelection(NodeSelection.create(tr.doc, pos));
    return;
  }
  const inside = Math.min(pos + Math.max(offset, 1), pos + node.nodeSize - 1);
  tr.setSelection(TextSelection.near(tr.doc.resolve(inside)));
}

/** Runs one change as one step of undo. `change` returns the new position of the block, or null. */
function run(
  editor: Editor,
  block: Block,
  change: (tr: Transaction) => { readonly pos: number; readonly offset: number } | null,
): boolean {
  if (editor.isDestroyed || !editor.isEditable) return false;
  // The page may have changed since the block was found, for example by another person.
  if (editor.state.doc.nodeAt(block.pos) !== block.node) return false;
  const { tr } = editor.state;
  const result = change(tr);
  if (result === null) return false;
  selectIn(tr, result.pos, result.offset);
  editor.view.dispatch(tr.scrollIntoView());
  editor.view.focus();
  return true;
}

/** The place of the cursor in the block. */
function offsetIn(editor: Editor, { pos, node }: Block): number {
  const { head } = editor.state.selection;
  return head > pos && head < pos + node.nodeSize ? head - pos : 1;
}

export function moveBlockCommand(editor: Editor, block: Block, direction: Direction): boolean {
  const offset = offsetIn(editor, block);
  return run(editor, block, (tr) => {
    const pos = moveBlock(tr, block, direction);
    return pos === null ? null : { pos, offset };
  });
}

export function dropBlockCommand(editor: Editor, block: Block, gap: number): boolean {
  const offset = offsetIn(editor, block);
  return run(editor, block, (tr) => {
    const pos = moveBlockTo(tr, block, gap);
    return pos === null ? null : { pos, offset };
  });
}

export function duplicateBlockCommand(editor: Editor, block: Block): boolean {
  const offset = offsetIn(editor, block);
  return run(editor, block, (tr) => ({ pos: duplicateBlock(tr, block), offset }));
}

export function turnIntoCommand(editor: Editor, block: Block, kind: BlockKind): boolean {
  // The text starts one level deeper in a block that contains others.
  const textOffset = offsetIn(editor, block) - (hasLead(block.node) ? 2 : 1);
  return run(editor, block, (tr) => {
    const pos = turnInto(tr, block, kind);
    if (pos === null) return null;
    const node = tr.doc.nodeAt(pos);
    const depth = node !== null && hasLead(node) ? 2 : 1;
    return { pos, offset: Math.max(textOffset, 0) + depth };
  });
}

export function deleteBlockCommand(editor: Editor, block: Block): boolean {
  if (editor.isDestroyed || !editor.isEditable) return false;
  if (editor.state.doc.nodeAt(block.pos) !== block.node) return false;
  // The collaboration extension takes a page that is empty after the first transaction for one that
  // is not loaded yet, and would not store that its last block was deleted.
  editor.view.dispatch(editor.state.tr);
  const { tr } = editor.state;
  removeBlock(tr, block);
  const pos = Math.min(block.pos, tr.doc.content.size);
  tr.setSelection(Selection.near(tr.doc.resolve(pos), -1));
  editor.view.dispatch(tr.scrollIntoView());
  editor.view.focus();
  return true;
}
