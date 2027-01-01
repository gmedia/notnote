import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { rowLabel } from '../bulk-rows.js';
import type { DatabaseRowDto } from '../database-client.js';
import type { RowNeighbours } from '../open-row-model.js';
import { FORMAT_LABELS } from '../page-export.js';
import type { PageExportSource } from '../page-export.js';
import { useOpenRow } from '../use-open-row.js';
import type { OpenRowOptions } from '../use-open-row.js';
import { Icon } from './icons.js';
import type { IconName } from './icons.js';
import { PageContentEditor } from './page-content-editor.js';
import { EXPORT_FORMATS, PageExport } from './page-export.js';
import { RowHead } from './row-head.js';

export interface RowPanelProps extends OpenRowOptions {
  readonly workspaceId: string;
  readonly subject: string;
  readonly neighbours: RowNeighbours;
  readonly onMove: (row: DatabaseRowDto) => void;
  readonly onClose: () => void;
  readonly onOpenPage: (row: DatabaseRowDto) => void;
  readonly onOpenRelatedRow: (targetDataSourceId: string, rowId: string) => Promise<string | null>;
  readonly onAccessEnded: (pageId: string) => void;
}

/** A row beside its table: title, columns and the text of its page. The table stays usable. */
export function RowPanel(props: RowPanelProps): ReactElement {
  const { workspaceId, subject, neighbours, rows, columns } = props;
  const [readOnlyId, setReadOnlyId] = useState<string | null>(null);
  const locked = props.locked || readOnlyId === props.opened.id;
  const open = useOpenRow({ ...props, locked });
  const { row, leave } = open;
  const panelRef = useRef<HTMLElement>(null);
  const editorRef = useRef<Editor | null>(null);
  const [statusSlot, setStatusSlot] = useState<HTMLDivElement | null>(null);
  const [exportSource, setExportSource] = useState<PageExportSource | null>(null);
  const contentKey = `${workspaceId}:${row.pageId}:${subject}`;

  useEffect(() => {
    if (panelRef.current?.contains(document.activeElement) !== true) panelRef.current?.focus();
    // The next visit of the row asks the server again.
    return () => setReadOnlyId(null);
  }, [row.id]);

  const keepEditor = useRef((editor: Editor | null): void => void (editorRef.current = editor));
  const move = (target: DatabaseRowDto | null): void => {
    if (target !== null && leave()) props.onMove(target);
  };
  const close = (): void => {
    if (leave()) props.onClose();
  };

  const handleShortcut = (event: KeyboardEvent): void => {
    if (!(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key !== 'j' && key !== 'k') return;
    event.preventDefault();
    event.stopPropagation();
    move(key === 'j' ? neighbours.next : neighbours.previous);
  };
  const handleEscape = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    // In the text, Escape belongs to the menus and the selection of the editor.
    if (event.target instanceof Element && event.target.closest('.nn-editor-area') !== null) return;
    event.preventDefault();
    close();
  };

  const button = (
    icon: IconName,
    label: string,
    onClick: () => void,
    { keys, isOff = false }: { readonly keys?: string; readonly isOff?: boolean } = {},
  ): ReactElement => (
    <button
      type="button"
      className="nn-icon-button"
      aria-label={label}
      title={keys === undefined ? label : `${label} (${keys})`}
      aria-disabled={isOff}
      onClick={onClick}
    >
      <Icon name={icon} />
    </button>
  );

  return (
    <aside
      ref={panelRef}
      className="nn-row-panel"
      aria-label="Open row"
      tabIndex={-1}
      onKeyDownCapture={handleShortcut}
      onKeyDown={handleEscape}
    >
      <div className="nn-row-panel-bar">
        {button('close', 'Close row', close, { keys: 'Esc' })}
        {button('expand', 'Open as full page', () => {
          if (leave()) props.onOpenPage(row);
        })}
        {button('chevronUp', 'Previous row', () => move(neighbours.previous), {
          keys: 'Ctrl+Shift+K',
          isOff: neighbours.previous === null,
        })}
        {button('chevronDown', 'Next row', () => move(neighbours.next), {
          keys: 'Ctrl+Shift+J',
          isOff: neighbours.next === null,
        })}
        <div ref={setStatusSlot} className="nn-status-slot" />
      </div>
      <section aria-label="Row content" className="nn-row-panel-content">
        <RowHead
          key={row.id}
          open={open}
          rows={rows}
          columns={columns}
          saves={props.saves}
          savesState={props.savesState}
          locked={locked}
          client={props.client}
          onOpenRelatedRow={props.onOpenRelatedRow}
          onEnter={() => editorRef.current?.commands.focus('start')}
        />
        <div className="nn-editor-frame">
          <PageContentEditor
            key={contentKey}
            workspaceId={workspaceId}
            pageId={row.pageId}
            subject={subject}
            statusSlot={statusSlot}
            onExportSourceChange={setExportSource}
            onEditorChange={keepEditor.current}
            onExitStart={() => {
              panelRef.current?.querySelector<HTMLElement>('.nn-title textarea')?.focus();
            }}
            onReadDenied={props.onAccessEnded}
            onEditDenied={() => setReadOnlyId(row.id)}
          />
        </div>
        <PageExport key={contentKey} title={rowLabel(row, columns)} source={exportSource}>
          {({ enabled, exportAs }) =>
            EXPORT_FORMATS.map((format) => (
              <button
                key={format}
                type="button"
                className="nn-quiet-button"
                disabled={!enabled}
                // Keeps the focus and the cursor in the text.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => exportAs(format)}
              >
                Export as {FORMAT_LABELS[format]}
              </button>
            ))
          }
        </PageExport>
      </section>
    </aside>
  );
}
