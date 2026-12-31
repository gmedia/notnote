import { useRef } from 'react';
import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { FORMAT_LABELS } from '../page-export.js';
import type { PageExportFormat } from '../page-export.js';
import { useEditorChanges } from './editor/use-editor.js';
import { Icon } from './icons.js';
import { Menu } from './menu.js';
import { EXPORT_FORMATS } from './page-export.js';
import type { ExportControls } from './page-export.js';
import { menuItem } from './page-menu-items.js';

export interface PageMenuProps {
  /** Null while the text of the page is not shown. */
  readonly editor: Editor | null;
  readonly isFavorite: boolean;
  readonly onToggleFavorite: () => void;
  readonly onRename: () => void;
  readonly onMove: () => void;
  readonly onTrash: () => void;
  readonly exports: ExportControls;
}

export function PageMenu(props: PageMenuProps): ReactElement {
  const { editor } = props;
  useEditorChanges(editor);
  const usable = editor !== null && !editor.isDestroyed && editor.isEditable ? editor : null;
  /** The menu takes the focus, so an export gives the cursor back to the text. */
  const wasInTextRef = useRef(false);

  const exportAs = (format: PageExportFormat): void => {
    props.exports.exportAs(format);
    if (wasInTextRef.current && editor !== null && !editor.isDestroyed) editor.view.focus();
    wasInTextRef.current = false;
  };

  return (
    <Menu
      label="Page options"
      triggerLabel="Page options"
      triggerClassName="nn-icon-button"
      trigger={<Icon name="more" />}
      onTriggerPointerDown={() => {
        wasInTextRef.current = editor !== null && !editor.isDestroyed && editor.isFocused;
      }}
      items={[
        menuItem('undo', 'undo', 'Undo', () => usable?.commands.undo(), {
          disabled: usable === null || !usable.can().undo(),
        }),
        menuItem('redo', 'redo', 'Redo', () => usable?.commands.redo(), {
          disabled: usable === null || !usable.can().redo(),
        }),
        menuItem(
          'favorite',
          props.isFavorite ? 'starFilled' : 'star',
          props.isFavorite ? 'Remove from favorites' : 'Add to favorites',
          props.onToggleFavorite,
          { startsGroup: true },
        ),
        menuItem('rename', 'pencil', 'Rename', props.onRename),
        menuItem('move', 'move', 'Move to…', props.onMove),
        ...EXPORT_FORMATS.map((format, index) =>
          menuItem(
            `export-${format}`,
            'download',
            `Export as ${FORMAT_LABELS[format]}`,
            () => exportAs(format),
            { disabled: !props.exports.enabled, startsGroup: index === 0 },
          ),
        ),
        menuItem('trash', 'trash', 'Move to trash', props.onTrash, {
          tone: 'danger',
          startsGroup: true,
        }),
      ]}
    />
  );
}
