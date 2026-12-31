import { useEffect, useRef, useState } from 'react';
import type { PointerEvent, ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import type { ShellStore } from '../shell-store.js';
import { titleDraftKey } from '../title-drafts.js';
import { PageContentEditor } from './page-content-editor.js';
import { PageTitle } from './page-title.js';

export interface PageViewProps {
  readonly store: ShellStore;
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
  readonly title: string;
  readonly isHidden: boolean;
  readonly focusRequest: number | null;
  readonly statusSlot: HTMLElement | null;
  readonly onEditorChange: (editor: Editor | null) => void;
  readonly onReadDenied: (pageId: string) => void;
  readonly onEditDenied: () => void;
  /** For the page of a row: takes the title and the columns in place of the title field. */
  readonly headSlotRef: ((element: HTMLDivElement | null) => void) | null;
  readonly isTitleLocked: boolean;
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
  const contentKey = `${workspaceId}:${pageId}:${subject}`;
  const [readOnlyKey, setReadOnlyKey] = useState<string | null>(null);

  // The next visit of the page asks the server again.
  useEffect(() => () => setReadOnlyKey(null), [contentKey]);

  const keepEditor = useRef((editor: Editor | null): void => {
    editorRef.current = editor;
    onEditorChange(editor);
  }).current;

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
    <section ref={sectionRef} aria-label="Page content" className="nn-page" hidden={props.isHidden}>
      {props.headSlotRef !== null ? (
        <div ref={props.headSlotRef} />
      ) : (
        <PageTitle
          key={contentKey}
          draftKey={titleDraftKey({ subject, workspaceId, pageId })}
          title={props.title}
          readOnly={props.isTitleLocked || readOnlyKey === contentKey}
          focusRequest={props.focusRequest}
          onType={(title) => store.send({ type: 'rename/draft-changed', title })}
          onRename={(title) => store.renamePage(pageId, title)}
          onEnter={() => editorRef.current?.commands.focus('start')}
        />
      )}
      <div className="nn-editor-frame" onPointerOver={nameOnHover}>
        <PageContentEditor
          key={contentKey}
          workspaceId={workspaceId}
          pageId={pageId}
          subject={subject}
          title={props.title}
          statusSlot={props.statusSlot}
          onEditorChange={keepEditor}
          onExitStart={focusTitle}
          onLocalEdit={(edited) => store.send({ type: 'page/edited', pageId: edited })}
          onReadDenied={props.onReadDenied}
          onEditDenied={() => {
            setReadOnlyKey(contentKey);
            props.onEditDenied();
          }}
        />
      </div>
    </section>
  );
}
