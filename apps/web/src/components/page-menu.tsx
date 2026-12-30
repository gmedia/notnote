import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { useEditorChanges } from './editor/use-editor.js';
import { Icon } from './icons.js';
import type { IconName } from './icons.js';
import { Menu } from './menu.js';
import type { MenuItem } from './menu.js';

export interface PageMenuProps {
  /** Null while the text of the page is not shown. */
  readonly editor: Editor | null;
  readonly onRename: () => void;
  readonly onMove: () => void;
  readonly onDelete: () => void;
}

function item(
  id: string,
  icon: IconName,
  label: string,
  onSelect: () => void,
  extra: Pick<MenuItem, 'disabled' | 'tone'> = {},
): MenuItem {
  return {
    id,
    label: (
      <>
        <Icon name={icon} />
        {label}
      </>
    ),
    onSelect,
    ...extra,
  };
}

export function PageMenu({ editor, onRename, onMove, onDelete }: PageMenuProps): ReactElement {
  useEditorChanges(editor);
  const usable = editor !== null && !editor.isDestroyed && editor.isEditable ? editor : null;
  return (
    <Menu
      label="Page options"
      triggerLabel="Page options"
      triggerClassName="nn-icon-button"
      trigger={<Icon name="more" />}
      items={[
        item('undo', 'undo', 'Undo', () => usable?.commands.undo(), {
          disabled: usable === null || !usable.can().undo(),
        }),
        item('redo', 'redo', 'Redo', () => usable?.commands.redo(), {
          disabled: usable === null || !usable.can().redo(),
        }),
        item('rename', 'pencil', 'Rename', onRename),
        item('move', 'move', 'Move to…', onMove),
        item('delete', 'trash', 'Delete…', onDelete, { tone: 'danger' }),
      ]}
    />
  );
}
