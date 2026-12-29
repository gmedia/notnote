import { useEffect, useRef, useState } from 'react';
import type { PointerEvent, ReactElement } from 'react';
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
  readonly onReadDenied: (pageId: string) => void;
  readonly onEditDenied: () => void;
}

/** The toolbar shows glyphs; the name appears as a tooltip when the pointer reaches a button. */
function nameOnHover(event: PointerEvent<HTMLDivElement>): void {
  const button = (event.target as HTMLElement).closest('[role="toolbar"] button');
  if (button instanceof HTMLElement) button.title = button.getAttribute('aria-label') ?? '';
}

export function PageView(props: PageViewProps): ReactElement {
  const { store, workspaceId, pageId, subject } = props;
  const frameRef = useRef<HTMLDivElement>(null);
  const contentKey = `${workspaceId}:${pageId}:${subject}`;
  const [readOnlyKey, setReadOnlyKey] = useState<string | null>(null);

  // The next visit of the page asks the server again.
  useEffect(() => () => setReadOnlyKey(null), [contentKey]);

  return (
    <section aria-label="Page content" className="nn-page" hidden={props.isHidden}>
      <PageTitle
        key={contentKey}
        draftKey={titleDraftKey({ subject, workspaceId, pageId })}
        title={props.title}
        readOnly={readOnlyKey === contentKey}
        focusRequest={props.focusRequest}
        onType={(title) => store.send({ type: 'rename/draft-changed', title })}
        onRename={(title) => store.renamePage(pageId, title)}
        onEnter={() => frameRef.current?.querySelector<HTMLElement>('.ProseMirror')?.focus()}
      />
      <div ref={frameRef} className="nn-editor-frame" onPointerOver={nameOnHover}>
        <PageContentEditor
          key={contentKey}
          workspaceId={workspaceId}
          pageId={pageId}
          subject={subject}
          title={props.title}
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
