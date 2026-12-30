import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { findParentNodeClosestToPos } from '@tiptap/core';
import { blockElement } from '../../editor/drop-target.js';
import { TABLE_ACTIONS, hasHeaderRow, runTableAction } from '../../editor/table-commands.js';
import { useFloating } from './use-editor.js';

/** The tools for the table with the cursor. */
export function TableToolbar({ editor }: { readonly editor: Editor }): ReactElement | null {
  const { $from } = editor.state.selection;
  const table = findParentNodeClosestToPos($from, ({ type }) => type.name === 'table');
  const { ref, style } = useFloating<HTMLDivElement>({
    anchor: () =>
      table === undefined
        ? null
        : (blockElement(editor.view, table.pos)?.getBoundingClientRect() ?? null),
    prefer: 'below',
  });
  if (table === undefined || !editor.isEditable) return null;
  return (
    <div
      ref={ref}
      className="nn-floating nn-table-toolbar"
      style={style}
      role="toolbar"
      aria-label="Table"
      data-testid="table-toolbar"
    >
      {TABLE_ACTIONS.map(({ id, label }) => (
        <button
          key={id}
          type="button"
          {...(id === 'headerRow' ? { 'aria-pressed': hasHeaderRow(table.node) } : {})}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => runTableAction(editor, id)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
