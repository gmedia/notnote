import { Node, mergeAttributes } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode, ResolvedPos, Schema } from '@tiptap/pm/model';
import { Plugin, Selection, TextSelection } from '@tiptap/pm/state';
import type { Transaction } from '@tiptap/pm/state';
import { isInTable } from '@tiptap/pm/tables';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { deleteBlockCommand } from './block-commands.js';
import type { Block } from './block-tree.js';
import { placeBlockAt } from './insert-blocks.js';

export interface ColumnPlace {
  readonly column: Block;
  /** The block with all columns. */
  readonly columns: Block;
}

/** The innermost column around a position. */
export function columnAround($pos: ResolvedPos): ColumnPlace | null {
  for (let depth = $pos.depth; depth > 1; depth -= 1) {
    if ($pos.node(depth).type.name !== 'column') continue;
    return {
      column: { pos: $pos.before(depth), node: $pos.node(depth) },
      columns: { pos: $pos.before(depth - 1), node: $pos.node(depth - 1) },
    };
  }
  return null;
}

function emptyColumn({ nodes }: Schema): ProseMirrorNode | null {
  return nodes['column']?.createAndFill() ?? null;
}

/** Puts empty columns where the line at `pos` is, with the cursor in the first one. */
export function insertColumns(tr: Transaction, pos: number, count: number): boolean {
  const { schema } = tr.doc.type;
  const column = emptyColumn(schema);
  const columns = schema.nodes['columns'];
  if (column === null || columns === undefined) return false;
  const placed = placeBlockAt(tr, pos, columns.create(null, Array(count).fill(column)));
  if (placed === null) return false;
  tr.setSelection(TextSelection.near(tr.doc.resolve(placed + 2)));
  return true;
}

export function addColumnAfter(tr: Transaction, { column }: ColumnPlace): boolean {
  const added = emptyColumn(tr.doc.type.schema);
  if (added === null) return false;
  const pos = column.pos + column.node.nodeSize;
  tr.insert(pos, added);
  tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1)));
  return true;
}

/** Removes one of several columns. The cursor goes to the one that takes its place. */
export function removeColumn(tr: Transaction, { column, columns }: ColumnPlace): boolean {
  if (columns.node.childCount < 2) return false;
  const { pos, node } = column;
  tr.delete(pos, pos + node.nodeSize);
  const isLast = tr.doc.resolve(pos).nodeAfter === null;
  tr.setSelection(
    isLast
      ? Selection.near(tr.doc.resolve(pos - 1), -1)
      : Selection.near(tr.doc.resolve(pos + 1), 1),
  );
  return true;
}

function run(editor: Editor, change: (tr: Transaction) => boolean): boolean {
  if (editor.isDestroyed || !editor.isEditable) return false;
  const { tr } = editor.state;
  if (!change(tr)) return false;
  editor.view.dispatch(tr.scrollIntoView());
  editor.view.focus();
  return true;
}

export function insertColumnsCommand(editor: Editor, count: number): boolean {
  const { from, $from } = editor.state.selection;
  // Columns in columns or in a cell would have no room.
  if (columnAround($from) !== null || isInTable(editor.state)) return false;
  return run(editor, (tr) => insertColumns(tr, from, count));
}

export const COLUMN_ACTIONS = [
  { id: 'add', label: 'Add column to the right' },
  { id: 'delete', label: 'Delete column' },
  { id: 'deleteAll', label: 'Delete all columns' },
] as const;

export type ColumnAction = (typeof COLUMN_ACTIONS)[number]['id'];

/** Changes the column with the cursor. */
export function runColumnAction(editor: Editor, action: ColumnAction): boolean {
  const place = columnAround(editor.state.selection.$from);
  if (place === null) return false;
  switch (action) {
    case 'add':
      return run(editor, (tr) => addColumnAfter(tr, place));
    case 'delete':
      // A block without columns cannot exist, so the last one takes the block with it.
      if (place.columns.node.childCount < 2) return deleteBlockCommand(editor, place.columns);
      return run(editor, (tr) => removeColumn(tr, place));
    case 'deleteAll':
      return deleteBlockCommand(editor, place.columns);
  }
}

/** Blocks beside each other. A narrow screen shows them below each other. */
export const Columns = Node.create({
  name: 'columns',
  group: 'block',
  content: 'column+',
  defining: true,
  isolating: true,
  parseHTML: () => [{ tag: 'div[data-type="columns"]' }],
  renderHTML: ({ HTMLAttributes }) => [
    'div',
    mergeAttributes(HTMLAttributes, { 'data-type': 'columns', class: 'nn-columns' }),
    0,
  ],
  addProseMirrorPlugins() {
    const { editor } = this;
    return [
      new Plugin({
        props: {
          // Shows where the columns are while somebody writes in them. Empty ones have no outline.
          decorations: ({ doc, selection }) => {
            const place = editor.options.editable ? columnAround(selection.$from) : null;
            if (place === null) return null;
            const { pos, node } = place.columns;
            const attributes = { class: 'nn-columns-active' };
            return DecorationSet.create(doc, [
              Decoration.node(pos, pos + node.nodeSize, attributes),
            ]);
          },
        },
      }),
    ];
  },
});

export const Column = Node.create({
  name: 'column',
  content: 'block+',
  defining: true,
  isolating: true,
  parseHTML: () => [{ tag: 'div[data-type="column"]' }],
  renderHTML: ({ HTMLAttributes }) => [
    'div',
    mergeAttributes(HTMLAttributes, { 'data-type': 'column', class: 'nn-column' }),
    0,
  ],
});
