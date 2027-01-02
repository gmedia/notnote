import { useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { editorScopeOf } from '../editor-scope.js';
import { outlineLabel, revealHeading } from '../page-outline.js';
import { pageStatsOf, pageStatsText } from '../page-stats.js';
import { FORMAT_LABELS } from '../page-export.js';
import type { PageExportFormat } from '../page-export.js';
import { useEditorChanges } from './editor/use-editor.js';
import { Icon } from './icons.js';
import { Menu } from './menu.js';
import { EXPORT_FORMATS } from './page-export.js';
import type { ExportControls } from './page-export.js';
import { menuItem } from './page-menu-items.js';
import { useOutlineSide, usePageOutline } from './page-outline.js';

export interface PageMenuProps {
  /** Null while the text of the page is not shown. */
  readonly editor: Editor | null;
  /** The page the editor must belong to. */
  readonly scopeKey: string;
  readonly isFavorite: boolean;
  readonly onToggleFavorite: () => void;
  readonly onRename: () => void;
  readonly onMove: () => void;
  /** `null` for the page of a row, which cannot contain a database. */
  readonly onAddDatabase: (() => void) | null;
  readonly onOpenHistory: () => void;
  readonly onTrash: () => void;
  readonly exports: ExportControls;
}

export function PageMenu(props: PageMenuProps): ReactElement {
  const { editor } = props;
  useEditorChanges(editor);
  const usable = editor !== null && !editor.isDestroyed && editor.isEditable ? editor : null;
  const scopedEditor =
    editor !== null && !editor.isDestroyed && editorScopeOf(editor) === props.scopeKey
      ? editor
      : null;
  const [isOpen, setIsOpen] = useState(false);
  const isSide = useOutlineSide();
  const headings = usePageOutline(scopedEditor, isOpen && !isSide, props.scopeKey);
  const stats = isOpen && scopedEditor !== null ? pageStatsOf(scopedEditor.getJSON()) : null;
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
      onOpenChange={setIsOpen}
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
        ...(props.onAddDatabase === null
          ? []
          : [
              menuItem('add-database', 'database', 'Add database', props.onAddDatabase, {
                disabled: usable === null,
              }),
            ]),
        menuItem('history', 'history', 'Version history', props.onOpenHistory, {
          disabled: usable === null,
        }),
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
      afterItems={(close) => (
        <>
          {!isSide && headings.length >= 2 ? (
            <div
              className="nn-outline-menu"
              role="group"
              aria-label="Outline"
              data-testid="page-outline-menu"
            >
              <div className="nn-menu-title">Outline</div>
              {headings.map((heading, index) => (
                <button
                  key={index}
                  type="button"
                  role="menuitem"
                  className="nn-menu-item nn-outline-item"
                  data-level={heading.level}
                  onClick={() => {
                    close();
                    if (scopedEditor !== null) revealHeading(scopedEditor, heading);
                  }}
                >
                  {outlineLabel(heading.text)}
                </button>
              ))}
            </div>
          ) : null}
          {stats !== null ? (
            <div className="nn-page-stats" data-testid="page-stats">
              {pageStatsText(stats)}
            </div>
          ) : null}
        </>
      )}
    />
  );
}
