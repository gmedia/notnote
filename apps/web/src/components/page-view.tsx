import { useEffect, useRef, useState } from 'react';
import type { PointerEvent, ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { editorScopeOf } from '../editor-scope.js';
import type { PageExportSource } from '../page-export.js';
import { VersionSnapshotScheduler, editorDocOf } from '../page-history.js';
import { createPageVersionsClient } from '../page-versions-client.js';
import type { ShellStore } from '../shell-store.js';
import { titleDraftKey } from '../title-drafts.js';
import type { PlacedDatabase } from '../tree-model.js';
import { PageAppearanceControls } from './page-appearance.js';
import type { CommentSurface } from './editor/comment-surface.js';
import { useEditorChanges } from './editor/use-editor.js';
import { MarkdownImportPrompt } from './markdown-import-prompt.js';
import { PageContentEditor } from './page-content-editor.js';
import { PageDatabases } from './page-databases.js';
import { PageTitle } from './page-title.js';

export interface PageViewProps {
  readonly store: ShellStore;
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
  readonly title: string;
  readonly icon: string | null;
  readonly cover: string | null;
  readonly onExportSourceChange: (source: PageExportSource | null) => void;
  readonly isHidden: boolean;
  readonly focusRequest: number | null;
  readonly statusSlot: HTMLElement | null;
  readonly onEditorChange: (editor: Editor | null) => void;
  readonly onReadDenied: (pageId: string) => void;
  readonly onEditDenied: () => void;
  /** For the page of a row: takes the title and the columns in place of the title field. */
  readonly headSlotRef: ((element: HTMLDivElement | null) => void) | null;
  readonly isTitleLocked: boolean;
  readonly comments: CommentSurface | undefined;
  readonly onImportMarkdown?: () => void;
  /** The databases inside this page. */
  readonly databases: readonly PlacedDatabase[];
  readonly onOpenDatabase: (dataSourceId: string) => void;
}

/** The toolbar shows icons; the name appears as a tooltip when the pointer reaches a button. */
function nameOnHover(event: PointerEvent<HTMLDivElement>): void {
  const button = (event.target as HTMLElement).closest('[role="toolbar"] button');
  if (button instanceof HTMLElement && button.title === '') {
    button.title = button.getAttribute('aria-label') ?? '';
  }
}

export function PageView(props: PageViewProps): ReactElement {
  const { store, workspaceId, pageId, subject, onEditorChange } = props;
  const sectionRef = useRef<HTMLElement>(null);
  const editorRef = useRef<Editor | null>(null);
  const [currentEditor, setCurrentEditor] = useState<Editor | null>(null);
  const contentKey = `${workspaceId}:${pageId}:${subject}`;
  const [readOnlyKey, setReadOnlyKey] = useState<string | null>(null);
  useEditorChanges(currentEditor);

  useEffect(() => {
    // For one render after a page switch this is still the editor of the page before.
    if (currentEditor === null || editorScopeOf(currentEditor) !== contentKey) return;
    const doc = editorDocOf(currentEditor);
    if (doc === null) return;
    const scheduler = new VersionSnapshotScheduler({
      client: createPageVersionsClient({ workspaceId, pageId, subject }),
      doc,
      isEditable: () => !currentEditor.isDestroyed && currentEditor.isEditable,
    });
    scheduler.start();
    return () => scheduler.stop();
  }, [currentEditor, contentKey]);

  // The next visit of the page asks the server again.
  useEffect(() => () => setReadOnlyKey(null), [contentKey]);

  const keepEditor = useRef((editor: Editor | null): void => {
    editorRef.current = editor;
    setCurrentEditor(editor);
    onEditorChange(editor);
  }).current;
  const isEmptyPage =
    currentEditor !== null &&
    !currentEditor.isDestroyed &&
    currentEditor.isEditable &&
    currentEditor.isEmpty;

  const focusTitle = (): void => {
    const field = sectionRef.current?.querySelector<HTMLTextAreaElement>('.nn-title textarea');
    field?.focus();
    field?.setSelectionRange(field.value.length, field.value.length);
  };

  const hasHead = props.headSlotRef !== null;
  useEffect(() => {
    if (hasHead && props.focusRequest !== null) focusTitle();
  }, [hasHead, props.focusRequest]);

  return (
    <PageAppearanceControls
      key={contentKey}
      icon={props.icon}
      cover={props.cover}
      readOnly={readOnlyKey === contentKey}
      isHidden={props.isHidden}
      onChange={(appearance) => store.updateAppearance(pageId, appearance)}
    >
      {(cover, head) => (
        <>
          {cover}
          <section
            ref={sectionRef}
            aria-label="Page content"
            className="nn-page"
            hidden={props.isHidden}
            data-cover={cover === null ? undefined : ''}
          >
            <div className="nn-page-head">
              {head}
              {props.headSlotRef !== null ? (
                <div ref={props.headSlotRef} />
              ) : (
                <PageTitle
                  draftKey={titleDraftKey({ subject, workspaceId, pageId })}
                  title={props.title}
                  readOnly={props.isTitleLocked || readOnlyKey === contentKey}
                  focusRequest={props.focusRequest}
                  onType={(title) => store.send({ type: 'rename/draft-changed', title })}
                  onRename={(title, base) => store.renamePage(pageId, title, base)}
                  onEnter={() => editorRef.current?.commands.focus('start')}
                />
              )}
            </div>
            <PageDatabases databases={props.databases} onOpen={props.onOpenDatabase} />
            {isEmptyPage && props.onImportMarkdown !== undefined ? (
              <MarkdownImportPrompt variant="empty-page" onOpen={props.onImportMarkdown} />
            ) : null}
            <div className="nn-editor-frame" onPointerOver={nameOnHover}>
              <PageContentEditor
                key={contentKey}
                workspaceId={workspaceId}
                pageId={pageId}
                subject={subject}
                statusSlot={props.statusSlot}
                onExportSourceChange={props.onExportSourceChange}
                onEditorChange={keepEditor}
                onExitStart={focusTitle}
                comments={props.comments}
                onLocalEdit={(edited) => store.send({ type: 'page/edited', pageId: edited })}
                onReadDenied={props.onReadDenied}
                onEditDenied={() => {
                  setReadOnlyKey(contentKey);
                  props.onEditDenied();
                }}
              />
            </div>
          </section>
        </>
      )}
    </PageAppearanceControls>
  );
}
