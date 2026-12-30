import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';

export const TABLE_ACTIONS = [
  { id: 'rowAbove', label: 'Add row above' },
  { id: 'rowBelow', label: 'Add row below' },
  { id: 'columnLeft', label: 'Add column left' },
  { id: 'columnRight', label: 'Add column right' },
  { id: 'deleteRow', label: 'Delete row' },
  { id: 'deleteColumn', label: 'Delete column' },
  { id: 'headerRow', label: 'Header row' },
  { id: 'deleteTable', label: 'Delete table' },
] as const;

export type TableAction = (typeof TABLE_ACTIONS)[number]['id'];

export function hasHeaderRow(table: ProseMirrorNode): boolean {
  const cells = table.firstChild?.children ?? [];
  return cells.length > 0 && cells.every(({ type }) => type.name === 'tableHeader');
}

export function runTableAction(editor: Editor, action: TableAction): boolean {
  if (editor.isDestroyed || !editor.isEditable) return false;
  const chain = editor.chain().focus();
  switch (action) {
    case 'rowAbove':
      return chain.addRowBefore().run();
    case 'rowBelow':
      return chain.addRowAfter().run();
    case 'columnLeft':
      return chain.addColumnBefore().run();
    case 'columnRight':
      return chain.addColumnAfter().run();
    // A table without rows or columns cannot exist, so the last one takes the table with it.
    case 'deleteRow':
      return editor.can().deleteRow() && isLast(editor, 'row')
        ? chain.deleteTable().run()
        : chain.deleteRow().run();
    case 'deleteColumn':
      return isLast(editor, 'column') ? chain.deleteTable().run() : chain.deleteColumn().run();
    case 'headerRow':
      return chain.toggleHeaderRow().run();
    case 'deleteTable':
      return chain.deleteTable().run();
  }
}

function isLast({ state }: Editor, part: 'row' | 'column'): boolean {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const table = $from.node(depth);
    if (table.type.name !== 'table') continue;
    return part === 'row' ? table.childCount === 1 : table.firstChild?.childCount === 1;
  }
  return false;
}
