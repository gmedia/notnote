import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { Collaboration } from '@tiptap/extension-collaboration';
import * as Y from 'yjs';
import { ContentSaveTracker, createPageUpdatesClient } from '../page-content-sync.js';
import { CONTENT_FIELD, encodeStateUpdate, loadPageContent } from '../page-content-sync.js';

type Props = { readonly workspaceId: string; readonly pageId: string; readonly subject: string };
type Status = 'loading' | 'ready' | 'dirty' | 'saving' | 'saved' | 'error';
export function PageContentEditor({ workspaceId, pageId, subject }: Props): ReactElement {
  const hostRef = useRef<HTMLDivElement>(null);
  const trackerRef = useRef<ContentSaveTracker | null>(null);
  const [status, setStatus] = useState<Status>('loading');
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let editor: Editor | undefined;
    const ydoc = new Y.Doc();
    const client = createPageUpdatesClient({ workspaceId, pageId, subject });
    const tracker = new ContentSaveTracker({
      getEncoded: () => encodeStateUpdate(ydoc),
      append: (encoded) => client.append(encoded),
      onChange: (next, saving) =>
        !cancelled && setStatus(next === 'dirty' && saving ? 'saving' : next),
    });
    trackerRef.current = tracker;
    const onDocUpdate = (): void => tracker.markDirty();
    const mount = async (): Promise<void> => {
      try {
        await loadPageContent(ydoc, (after, limit) => client.replay(after, limit));
      } catch {
        if (!cancelled) setStatus('error');
        return;
      }
      if (cancelled || hostRef.current === null) return;
      const collab = Collaboration.configure({ document: ydoc, field: CONTENT_FIELD });
      const extensions = [StarterKit.configure({ undoRedo: false }), collab];
      editor = new Editor({ element: hostRef.current, extensions });
      ydoc.on('update', onDocUpdate);
      if (!cancelled) {
        setLoaded(true);
        setStatus('ready');
      }
    };
    void mount();
    return () => {
      cancelled = true;
      trackerRef.current = null;
      ydoc.off('update', onDocUpdate);
      editor?.destroy();
      ydoc.destroy();
    };
  }, [workspaceId, pageId, subject]);
  const onSave = () => void trackerRef.current?.saveNow().catch(() => undefined);
  const disabled = status === 'loading' || status === 'saving' || (status === 'error' && !loaded);
  const label =
    status === 'loading' || status === 'saved'
      ? { loading: 'Loading content...', saved: 'Saved' }[status]
      : { ready: 'Ready', dirty: 'Unsaved changes', saving: 'Saving...', error: 'Error' }[status];
  return (
    <>
      <div data-testid="content-status" role="status" data-state={status}>
        {label}
      </div>
      <div data-testid="content-editor" ref={hostRef} />
      <button type="button" disabled={disabled} onClick={onSave}>
        Save content
      </button>
    </>
  );
}
