import type { Editor, MappablePosition } from '@tiptap/core';
import { Fragment, Slice } from '@tiptap/pm/model';
import type { Attrs, Node as ProseMirrorNode, NodeType } from '@tiptap/pm/model';
import { NodeSelection, Selection, TextSelection } from '@tiptap/pm/state';
import type { Transaction } from '@tiptap/pm/state';
import { hasLead } from './block-tree.js';
import type { Block } from './block-tree.js';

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

interface Place {
  readonly from: number;
  readonly to: number;
}

/** An empty line that the block can replace, or else the nearest place below. */
function placeFor(doc: ProseMirrorNode, pos: number, type: NodeType): Place | null {
  const $pos = doc.resolve(pos);
  if ($pos.depth === 0) return { from: pos, to: pos };
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    const line = $pos.node(depth);
    const parent = $pos.node(depth - 1);
    const index = $pos.index(depth - 1);
    const isEmptyLine = line.isTextblock && line.content.size === 0;
    // The first line of a list item or a toggle is its own text.
    const isLead = hasLead(parent) && index === 0;
    if (isEmptyLine && !isLead && parent.canReplaceWith(index, index + 1, type)) {
      return { from: $pos.before(depth), to: $pos.after(depth) };
    }
    if (parent.canReplaceWith(index + 1, index + 1, type)) {
      return { from: $pos.after(depth), to: $pos.after(depth) };
    }
  }
  return null;
}

/**
 * Puts one block where the line at `pos` is: in place of it when it is empty, and below it
 * otherwise. Returns the position of the block, or null if nothing around `pos` can contain it.
 */
export function placeBlockAt(tr: Transaction, pos: number, node: ProseMirrorNode): number | null {
  const place = placeFor(tr.doc, Math.min(pos, tr.doc.content.size), node.type);
  if (place === null) return null;
  tr.replaceWith(place.from, place.to, node);
  return place.from;
}

/** Puts the cursor into the next line below a block, and makes one if there is none. */
function moveCursorBelow(tr: Transaction, pos: number, node: ProseMirrorNode): void {
  const below = pos + node.nodeSize;
  const next = tr.doc.resolve(below).nodeAfter;
  const { paragraph } = node.type.schema.nodes;
  if ((next === null || next.isAtom) && paragraph !== undefined) {
    tr.insert(below, paragraph.create());
    tr.setSelection(TextSelection.create(tr.doc, below + 1));
    return;
  }
  const found = Selection.findFrom(tr.doc.resolve(below), 1, true);
  if (found !== null) tr.setSelection(found);
}

/**
 * Puts a block without text at a place, in one step of undo. The user can write on below it. A cursor
 * that left the line meanwhile stays where it is.
 */
export function insertLeafAt(editor: Editor, pos: number, node: ProseMirrorNode): boolean {
  if (editor.isDestroyed || !editor.isEditable) return false;
  const { tr, doc, selection } = editor.state;
  const isHere = doc.resolve(Math.min(pos, doc.content.size)).sameParent(selection.$from);
  const placed = placeBlockAt(tr, pos, node);
  if (placed === null) return false;
  if (!isHere) {
    editor.view.dispatch(tr);
    return true;
  }
  moveCursorBelow(tr, placed, node);
  editor.view.dispatch(tr.scrollIntoView());
  editor.view.focus();
  return true;
}

/** Makes a block without text and puts it at a place, like `insertLeafAt`. */
export function insertLeaf(editor: Editor, pos: number, name: string, attrs?: Attrs): boolean {
  const type = editor.schema.nodes[name];
  return type !== undefined && insertLeafAt(editor, pos, type.create(attrs));
}

/** Changes a block without text that is still the same as when the user began to edit it. */
export function updateLeaf(editor: Editor, { pos, node }: Block, attrs: Attrs): boolean {
  if (editor.isDestroyed || !editor.isEditable) return false;
  if (editor.state.doc.nodeAt(pos) !== node) return false;
  const { tr } = editor.state;
  tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...attrs });
  editor.view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, pos)));
  editor.view.focus();
  return true;
}

/** A place in the text that stays the same while the user answers or a request runs. */
export class TrackedPlace {
  private place: MappablePosition;

  constructor(
    private readonly editor: Editor,
    pos: number = editor.state.selection.from,
  ) {
    this.place = editor.utils.createMappablePosition(pos);
    editor.on('transaction', this.follow);
  }

  /** The cursor stands in when somebody else removed the line. */
  get pos(): number {
    const { position } = this.place;
    const { doc, selection } = this.editor.state;
    // The collaboration extension answers 0 for a line that is gone.
    return position > 0 && position <= doc.content.size ? position : selection.from;
  }

  stop(): void {
    this.editor.off('transaction', this.follow);
  }

  private readonly follow = (event: {
    readonly transaction: Transaction;
    readonly appendedTransactions: readonly Transaction[];
  }): void => {
    for (const transaction of [event.transaction, ...event.appendedTransactions]) {
      this.place = this.editor.utils.getUpdatedPosition(this.place, transaction).position;
    }
  };
}
