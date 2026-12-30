import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { XmlFragment } from 'yjs';
import type { Editor } from '@tiptap/core';
import { isChangeOrigin } from '@tiptap/extension-collaboration';
import { createDoc } from '../safe-update.js';
import { isAccessDenied } from '../api.js';
import { PageAccess } from '../page-access.js';
import {
  APPEND_TIMEOUT_MS,
  ContentSaveTracker,
  createPageUpdatesClient,
} from '../page-content-sync.js';
import { CONTENT_FIELD, isLocalEditOrigin } from '../page-content-sync.js';
import type { ReplayPage } from '../page-content-sync.js';
import { CollabSession, buildCollabUrl, resolveCollabBaseUrl } from '../collab-client.js';
import type { CollabStatus } from '../collab-client.js';
import {
  appendWithConcurrentFlush,
  contentSaveOutbox,
  recoverFailedContentSave,
} from '../content-save-outbox.js';
import type { PendingContentSaveInput } from '../content-save-outbox.js';
import { PageSaves } from '../page-saves.js';
import { contentUnloadGuard } from '../unload-guard.js';
import { isToolbarActionActive, runToolbarAction } from '../format-toolbar.js';
import { EDITOR_CSS } from '../editor/editor-styles.js';
import { createPageEditor } from '../editor/page-editor.js';
import { SchemaGuard } from '../editor/schema-guard.js';
import type { Incompatibility } from '../editor/schema-guard.js';
import { FormatToolbar } from './format-toolbar.js';
import { EditorTools } from './editor/editor-tools.js';
import { HistoryButtons } from './editor/history-buttons.js';
import { PageReader } from './editor/page-reader.js';
import { useEditorChanges } from './editor/use-editor.js';
import { PageContentStatus } from './page-content-status.js';
import type { ContentStatus, ReadOnlyState } from './page-content-status.js';
import { PageExport } from './page-export.js';

type Props = {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
  readonly title: string;
  readonly collabUrl?: string;
  readonly onLocalEdit?: (pageId: string) => void;
  /** The user can no longer read this page, so its owner must remove it from the screen. */
  readonly onReadDenied?: (pageId: string) => void;
  /** The user can no longer edit this page. It stays open, but read-only. */
  readonly onEditDenied?: () => void;
};
/** A page that this version must not edit, because a newer one wrote it. */
type NewerPage = { readonly reason: Incompatibility; readonly fragment: XmlFragment };

export function PageContentEditor({
  workspaceId,
  pageId,
  subject,
  title,
  collabUrl,
  onLocalEdit,
  onReadDenied,
  onEditDenied,
}: Props): ReactElement {
  const hostRef = useRef<HTMLDivElement>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  const saveRef = useRef<(() => void) | null>(null);
  const onLocalEditRef = useRef(onLocalEdit);
  onLocalEditRef.current = onLocalEdit;
  const onReadDeniedRef = useRef(onReadDenied);
  onReadDeniedRef.current = onReadDenied;
  const onEditDeniedRef = useRef(onEditDenied);
  onEditDeniedRef.current = onEditDenied;
  const [status, setStatus] = useState<ContentStatus>('loading');
  const [readOnly, setReadOnly] = useState<ReadOnlyState | null>(null);
  const [collabState, setCollabState] = useState<CollabStatus>('closed');
  const rawCollabBase = collabUrl ?? resolveCollabBaseUrl();
  const collabTarget =
    rawCollabBase !== undefined && rawCollabBase.trim() !== '' ? rawCollabBase.trim() : null;
  const [loaded, setLoaded] = useState(false);
  const [readingLog, setReadingLog] = useState(false);
  const [logRead, setLogRead] = useState(false);
  const [pageEditor, setPageEditor] = useState<Editor | null>(null);
  const [newerPage, setNewerPage] = useState<NewerPage | null>(null);
  useEditorChanges(pageEditor);

  useEffect(() => {
    let cancelled = false;
    let editor: Editor | undefined;
    let session: CollabSession | undefined;
    let allowSaveTimer: ReturnType<typeof setTimeout> | undefined;
    setNewerPage(null);
    setReadingLog(false);
    setLogRead(false);
    const ydoc = createDoc();
    // Declared before the stored updates are applied: items that a broken update detached would
    // otherwise keep the untyped root as parent, and every later save would fail.
    const fragment = ydoc.getXmlFragment(CONTENT_FIELD);
    // The editor deletes what its schema does not know, so it is closed before it sees that.
    const guard = new SchemaGuard(ydoc, (reason) => {
      editor?.destroy();
      editor = undefined;
      if (cancelled) return;
      setPageEditor(null);
      setNewerPage({ reason, fragment });
    });
    const client = createPageUpdatesClient({ workspaceId, pageId, subject });
    let pageDeleted = false;
    const unsubscribeDiscard = contentSaveOutbox.subscribeDiscard(
      { workspaceId, pageId, subject },
      () => {
        pageDeleted = true;
      },
    );
    const hasUnsentEdits = (): boolean =>
      tracker.hasUnqueuedEdits && (session === undefined || session.hasUnconfirmedEdits);
    const access = new PageAccess({
      client,
      onEditDenied: () => {
        if (cancelled) return;
        editor?.setEditable(false);
        setReadOnly({ hasUnsentEdits: hasUnsentEdits() });
        onEditDeniedRef.current?.();
      },
      onReadDenied: () => onReadDeniedRef.current?.(pageId),
    });
    const syncUnloadGuard = (): void => contentUnloadGuard.syncTracker(tracker, !cancelled);
    const target = { workspaceId, pageId, subject };
    const saves = new PageSaves({ doc: ydoc, target, client, outbox: contentSaveOutbox });
    const captureSave = (): PendingContentSaveInput => saves.capture(tracker.currentRevision);
    const tracker = new ContentSaveTracker<PendingContentSaveInput>({
      getEncoded: captureSave,
      append: (pending) =>
        appendWithConcurrentFlush(
          pending,
          (input) =>
            saves.send(input).catch((error: unknown) => {
              if (isAccessDenied(error)) access.editDenied();
              throw error;
            }),
          () => (session === undefined ? Promise.resolve() : session.flush()),
        ),
      onChange: (next, saving) => {
        syncUnloadGuard();
        if (!cancelled) setStatus(next === 'dirty' && saving ? 'saving' : next);
        else if (!saving) unsubscribeDiscard();
      },
    });
    const unsubscribeOutbox = contentSaveOutbox.subscribeEvents(({ type, input }) => {
      const revision = saves.revisionOf(input);
      if (revision === undefined) return;
      if (type === 'queued') tracker.markQueued(revision);
      else if (type === 'saved') {
        saves.confirm(input);
        tracker.markQueueSaved(revision);
      } else if (type === 'failed') tracker.markQueueFailed(revision);
      syncUnloadGuard();
    });
    saveRef.current = () => {
      const revision = tracker.currentRevision;
      const pending = captureSave();
      void recoverFailedContentSave({
        save: () => tracker.saveNow(pending),
        outbox: contentSaveOutbox,
        pending,
        isAlreadyQueued: () => pageDeleted || (cancelled && tracker.isQueued(revision)),
      });
    };
    let editorOnlyChange = false;
    const onDocUpdate = (_update: Uint8Array, origin: unknown): void => {
      if (!editorOnlyChange && isLocalEditOrigin(origin)) {
        tracker.markDirty();
        onLocalEditRef.current?.(pageId);
      }
      syncUnloadGuard();
    };
    const mount = async (): Promise<void> => {
      const restored = saves.restoreQueued((input) =>
        tracker.restoreQueued(contentSaveOutbox.isFailed(input)),
      );
      const fetchPage = async (after: string, limit: number): Promise<ReplayPage> => {
        // A long page takes many requests, so stop asking once the page is closed.
        if (cancelled) throw new Error('The page was closed while it loaded');
        return client.replay(after, limit);
      };
      const loading = saves.load(fetchPage).then(() => {
        if (!cancelled) setLogRead(true);
      });
      const onLoadError = (error: unknown): void => {
        if (cancelled) return;
        setStatus('error');
        if (isAccessDenied(error)) access.readDenied();
      };
      if (restored) {
        // Before the log is read, a save has to send everything. That is better than no save at all,
        // so a request that hangs does not block the button for long.
        setReadingLog(true);
        const allowSave = (): void => {
          clearTimeout(allowSaveTimer);
          if (!cancelled) setReadingLog(false);
        };
        allowSaveTimer = setTimeout(allowSave, APPEND_TIMEOUT_MS);
        void loading.catch(onLoadError).then(allowSave);
      } else {
        try {
          await loading;
        } catch (error) {
          onLoadError(error);
          return;
        }
      }
      if (cancelled || hostRef.current === null) return;
      if (guard.incompatibility === null) {
        const editable = access.level === 'edit';
        editor = createPageEditor({ element: hostRef.current, doc: ydoc, editable });
        const instance = editor;
        instance.on('beforeTransaction', ({ transaction }) => {
          editorOnlyChange = !transaction.docChanged || isChangeOrigin(transaction);
        });
        instance.on('transaction', () => {
          editorOnlyChange = false;
        });
        setPageEditor(instance);
      }
      ydoc.on('update', onDocUpdate);
      if (collabTarget !== null) {
        setCollabState('connecting');
        try {
          session = new CollabSession({
            url: buildCollabUrl(collabTarget, { workspaceId, pageId, subject }),
            doc: ydoc,
            onStatus: (next) => {
              if (!cancelled) setCollabState(next);
            },
            onAccessDenied: () => access.editDenied(),
          });
          session.start();
        } catch {
          session?.close();
          session = undefined;
          if (!cancelled) setCollabState('closed');
        }
      } else {
        setCollabState('closed');
      }
      if (!cancelled) {
        setLoaded(true);
        setStatus(tracker.state);
      }
    };
    const onOnline = (): void => session?.retryNow();
    window.addEventListener('online', onOnline);
    access.start();
    void mount();
    return () => {
      cancelled = true;
      clearTimeout(allowSaveTimer);
      window.removeEventListener('online', onOnline);
      access.stop();
      if (tracker.hasUnqueuedEdits && !pageDeleted) {
        if (access.level === 'edit') void contentSaveOutbox.enqueue(captureSave());
        else if (hasUnsentEdits()) contentSaveOutbox.hold(captureSave());
      }
      unsubscribeOutbox();
      if (!tracker.isSaving) unsubscribeDiscard();
      syncUnloadGuard();
      session?.close();
      session = undefined;
      saveRef.current = null;
      ydoc.off('update', onDocUpdate);
      guard.stop();
      setPageEditor(null);
      editor?.destroy();
      ydoc.destroy();
    };
  }, [workspaceId, pageId, subject, collabTarget]);
  const disabled =
    readOnly !== null ||
    readingLog ||
    status === 'loading' ||
    status === 'saving' ||
    (status === 'error' && !loaded) ||
    // Nothing can be edited, but edits from before may still have to be saved.
    (newerPage !== null && (status === 'ready' || status === 'saved'));
  return (
    <>
      <PageContentStatus
        status={status}
        collabState={collabTarget === null ? null : collabState}
        readOnly={readOnly}
      />
      <style>{EDITOR_CSS}</style>
      <FormatToolbar
        disabled={!loaded || pageEditor === null || readOnly !== null}
        isActionActive={(id) => pageEditor !== null && isToolbarActionActive(pageEditor, id)}
        onRunAction={(id) => {
          if (pageEditor !== null) runToolbarAction(pageEditor, id);
        }}
      />
      <HistoryButtons editor={pageEditor} />
      {newerPage !== null ? <PageReader {...newerPage} /> : null}
      <div className="nn-editor-area" ref={areaRef} hidden={newerPage !== null}>
        <div data-testid="content-editor" ref={hostRef} />
        {pageEditor !== null ? <EditorTools editor={pageEditor} area={areaRef} /> : null}
      </div>
      <button type="button" disabled={disabled} onClick={() => saveRef.current?.()}>
        Save content
      </button>
      <PageExport title={title} source={logRead ? (newerPage?.fragment ?? pageEditor) : null} />
    </>
  );
}
