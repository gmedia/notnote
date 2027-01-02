import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { isInTable } from '@tiptap/pm/tables';
import { COLUMN_ACTIONS, columnAround, runColumnAction } from '../../editor/columns.js';
import { blockElement } from '../../editor/drop-target.js';
import { useFloating } from './use-editor.js';

/** The tools for the column with the cursor. */
export function ColumnsToolbar({ editor }: { readonly editor: Editor }): ReactElement | null {
  const place = columnAround(editor.state.selection.$from);
  const { ref, style } = useFloating<HTMLDivElement>({
    anchor: () =>
      place === null
        ? null
        : (blockElement(editor.view, place.column.pos)?.getBoundingClientRect() ?? null),
    // The tools of a table in the column are below it.
    prefer: isInTable(editor.state) ? 'above' : 'below',
  });
  if (place === null || !editor.isEditable) return null;
  return (
    <div
      ref={ref}
      className="nn-floating nn-table-toolbar"
      style={style}
      role="toolbar"
      aria-label="Columns"
      data-testid="columns-toolbar"
    >
      {COLUMN_ACTIONS.map(({ id, label }) => (
        <button
          key={id}
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => runColumnAction(editor, id)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
