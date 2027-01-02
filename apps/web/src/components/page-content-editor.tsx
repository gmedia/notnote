import { useContext, useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { createPortal } from 'react-dom';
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
import { Autosave } from '../autosave.js';
import { createPageExit } from '../save-events.js';
import { createFileClient } from '../file-client.js';
import { PageFileAccess } from '../page-file-access.js';
import { fileUploads } from '../page-uploads.js';
import { useOnline } from '../use-online.js';
import { EDITOR_CSS } from '../editor/editor-styles.js';
import { createPageEditor } from '../editor/page-editor.js';
import { SchemaGuard } from '../editor/schema-guard.js';
import type { Incompatibility } from '../editor/schema-guard.js';
import { SelectionCommentButton, useCommentSurface } from './editor/comment-surface.js';
import type { CommentSurface } from './editor/comment-surface.js';
import { EditorTools } from './editor/editor-tools.js';
import { MentionEnvironmentContext } from './editor/mention-context.js';
import { PageReader } from './editor/page-reader.js';
import { MentionState } from '../page-mentions.js';
import type { MentionSurface } from '../page-mentions.js';
import { useEditorChanges } from './editor/use-editor.js';
import { PageContentStatus, ReadOnlyNotice } from './page-content-status.js';
import type { ContentStatus, ReadOnlyState } from './page-content-status.js';
import { registerContentFlush } from '../content-flush.js';
import type { PageExportSource } from '../page-export.js';
import { rememberEditorScope } from '../editor-scope.js';
import { rememberEditorDoc } from '../page-history.js';
import { createSearchTextClient, searchTextOf } from '../search-text-client.js';
import { SearchTextSync } from '../search-text-sync.js';

type Props = {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
  readonly collabUrl?: string;
  /** What can be exported: `null` until the content of the page is loaded. */
  readonly onExportSourceChange?: (source: PageExportSource | null) => void;
  readonly onLocalEdit?: (pageId: string) => void;
  /** The user can no longer read this page, so its owner must remove it from the screen. */
  readonly onReadDenied?: (pageId: string) => void;
  /** The user can no longer edit this page. It stays open, but read-only. */
  readonly onEditDenied?: () => void;
  /** Where the status of the edits is shown. Without it, it is shown above the text. */
  readonly statusSlot?: HTMLElement | null;
  readonly onEditorChange?: (editor: Editor | null) => void;
  /** The user moved up from the first line of the text. */
  readonly onExitStart?: () => void;
  readonly comments?: CommentSurface | undefined;
};
/** A page that this version must not edit, because a newer one wrote it. */
type NewerPage = {
  readonly reason: Incompatibility;
  readonly fragment: XmlFragment;
  readonly files: PageFileAccess;
};

export function PageContentEditor({
  workspaceId,
  pageId,
  subject,
  collabUrl,
  onExportSourceChange,
  onLocalEdit,
  onReadDenied,
  onEditDenied,
  statusSlot = null,
  onEditorChange,
  onExitStart,
  comments,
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
  const onExitStartRef = useRef(onExitStart);
  onExitStartRef.current = onExitStart;
  const isOnline = useOnline();
  const [status, setStatus] = useState<ContentStatus>('loading');
  const [readOnly, setReadOnly] = useState<ReadOnlyState | null>(null);
  const [collabState, setCollabState] = useState<CollabStatus>('closed');
  const rawCollabBase = collabUrl ?? resolveCollabBaseUrl();
  const collabTarget =
    rawCollabBase !== undefined && rawCollabBase.trim() !== '' ? rawCollabBase.trim() : null;
  const [loaded, setLoaded] = useState(false);
  const [logRead, setLogRead] = useState(false);
  const [pageEditor, setPageEditor] = useState<Editor | null>(null);
  const [newerPage, setNewerPage] = useState<NewerPage | null>(null);
  const fragmentRef = useRef<XmlFragment | null>(null);
  const environment = useContext(MentionEnvironmentContext);
  const mentionSurface: MentionSurface = {
    workspaceId,
    subject,
    pageId,
    databaseId: environment?.databaseId ?? '',
    pages: environment?.pages ?? [],
    pagesStatus: environment?.pagesStatus ?? 'idle',
    recentPageIds: environment?.recentPageIds ?? [],
    openPage: environment?.openPage ?? (() => undefined),
    createChildPage: environment?.createChildPage ?? (() => Promise.resolve(null)),
    ...(environment?.verifyPageAccess === undefined
      ? {}
      : { verifyPageAccess: environment.verifyPageAccess }),
  };
  const mentionStateRef = useRef<MentionState | null>(null);
  if (mentionStateRef.current === null) mentionStateRef.current = new MentionState(mentionSurface);
  const mentions = mentionStateRef.current;
  useEffect(() => {
    mentions.update(mentionSurface);
  }, [
    mentions,
    workspaceId,
    subject,
    pageId,
    mentionSurface.databaseId,
    mentionSurface.pages,
    mentionSurface.pagesStatus,
    mentionSurface.recentPageIds,
    mentionSurface.openPage,
    mentionSurface.createChildPage,
    mentionSurface.verifyPageAccess,
  ]);
  useEditorChanges(pageEditor);
  const comment = useCommentSurface(pageEditor, fragmentRef, comments);
  useEffect(() => {
    onEditorChange?.(pageEditor);
    return () => onEditorChange?.(null);
  }, [pageEditor, onEditorChange]);
  const exportSource = logRead ? (newerPage?.fragment ?? pageEditor) : null;
  useEffect(() => {
    onExportSourceChange?.(exportSource);
    return () => onExportSourceChange?.(null);
  }, [exportSource, onExportSourceChange]);

  useEffect(() => {
    let cancelled = false;
    let editor: Editor | undefined;
    let session: CollabSession | undefined;
    let allowSaveTimer: ReturnType<typeof setTimeout> | undefined;
    /** The stored log is known, or waiting for it has ended. */
    let maySend = false;
    setNewerPage(null);
    setLogRead(false);
    const ydoc = createDoc();
    // Declared before the stored updates are applied: items that a broken update detached would
    // otherwise keep the untyped root as parent, and every later save would fail.
    const fragment = ydoc.getXmlFragment(CONTENT_FIELD);
    fragmentRef.current = fragment;
    const target = { workspaceId, pageId, subject };
    const files = new PageFileAccess({
      target,
      client: createFileClient({ workspaceId, subject }),
      uploads: fileUploads,
    });
    // The editor deletes what its schema does not know, so it is closed before it sees that.
    const guard = new SchemaGuard(ydoc, (reason) => {
      editor?.destroy();
      editor = undefined;
      if (cancelled) return;
      setPageEditor(null);
      setNewerPage({ reason, fragment, files });
    });
    const exit = createPageExit();
    const client = createPageUpdatesClient({
      workspaceId,
      pageId,
      subject,
      fetchImpl: exit.fetch,
    });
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
    const saves = new PageSaves({ doc: ydoc, target, client, outbox: contentSaveOutbox });
    /** The editor shows the whole stored page, not only text that was queued in this tab. */
    let contentRead = false;
    let hasEdited = false;
    const searchTextClient = createSearchTextClient({ workspaceId, subject });
    const searchText = new SearchTextSync({
      target,
      read: () =>
        editor === undefined ||
        !contentRead ||
        pageDeleted ||
        access.level !== 'edit' ||
        tracker.hasUnsavedEdits
          ? null
          : searchTextOf(editor.getJSON()),
      send: (text, signal) => searchTextClient.send(pageId, text, signal),
    });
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
        // New edits on top of a save that keeps failing are not on their way.
        if (!cancelled && next === 'dirty' && !saving && autosave.isStuck) setStatus('error');
        else if (!cancelled) setStatus(next === 'dirty' && saving ? 'saving' : next);
        else if (!saving) unsubscribeDiscard();
        if (!saving) autosave.resume();
        if (next === 'saved') searchText.changed();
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
      if (type !== 'queued') autosave.resume();
    });
    const sendNow = (): Promise<unknown> => {
      const revision = tracker.currentRevision;
      const pending = captureSave();
      return recoverFailedContentSave({
        save: () => tracker.saveNow(pending),
        outbox: contentSaveOutbox,
        pending,
        isAlreadyQueued: () => pageDeleted || (cancelled && tracker.isQueued(revision)),
      });
    };
    const autosave = new Autosave({
      target,
      tracker,
      outbox: contentSaveOutbox,
      canSave: () =>
        !cancelled && !pageDeleted && maySend && access.level === 'edit' && navigator.onLine,
      confirmLive: () => (session?.isLive === true ? session.confirmEdits() : null),
      save: sendNow,
      onStuck: () => {
        if (!cancelled) setStatus('error');
      },
    });
    saveRef.current = () => autosave.saveNow();
    const unregisterFlush = registerContentFlush(target, async () => {
      // A save that is already running does not contain the latest edits, hence the second round.
      for (let round = 0; round < 2 && tracker.hasUnsavedEdits; round += 1) {
        if (cancelled || access.level !== 'edit' || !navigator.onLine) return;
        const revision = tracker.currentRevision;
        if (session?.isLive === true && (await session.confirmEdits())) {
          tracker.markQueueSaved(revision);
        } else await sendNow();
      }
    });
    /** The live server has stored everything, which also ends saves that had failed before. */
    const onConfirmed = (): void => {
      if (cancelled) return;
      if (contentSaveOutbox.getPending(target).length > 0) {
        const input = captureSave();
        saves.confirm(input);
        contentSaveOutbox.settleReplaced(input);
      }
      if (tracker.hasUnsavedEdits) tracker.markQueueSaved(tracker.currentRevision);
    };
    let editorOnlyChange = false;
    const onDocUpdate = (_update: Uint8Array, origin: unknown): void => {
      if (!editorOnlyChange && isLocalEditOrigin(origin)) {
        exit.stay();
        hasEdited = true;
        tracker.markDirty();
        autosave.edited();
        onLocalEditRef.current?.(pageId);
      } else if (hasEdited) {
        // Each of two people who type may send a text without the last words of the other one.
        searchText.changed();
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
        contentRead = true;
        searchText.changed();
        if (!cancelled) setLogRead(true);
      });
      const onLoadError = (error: unknown): void => {
        if (cancelled) return;
        setStatus('error');
        if (isAccessDenied(error)) access.readDenied();
      };
      const allowSave = (): void => {
        clearTimeout(allowSaveTimer);
        maySend = true;
        autosave.resume();
      };
      if (restored) {
        // Before the log is read, a save has to send everything. That is better than no save at all,
        // so a request that hangs does not hold back saving for long.
        allowSaveTimer = setTimeout(allowSave, APPEND_TIMEOUT_MS);
        void loading.catch(onLoadError).then(allowSave);
      } else {
        try {
          await loading;
        } catch (error) {
          onLoadError(error);
          return;
        }
        allowSave();
      }
      if (cancelled || hostRef.current === null) return;
      if (guard.incompatibility === null) {
        const editable = access.level === 'edit';
        editor = createPageEditor({
          element: hostRef.current,
          doc: ydoc,
          editable,
          files,
          mentions,
          onExitStart: () => onExitStartRef.current?.(),
        });
        const instance = editor;
        rememberEditorScope(instance, `${workspaceId}:${pageId}:${subject}`);
        rememberEditorDoc(instance, ydoc);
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
            onConfirmed,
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
    const onOnline = (): void => {
      session?.retryNow();
      autosave.resume();
    };
    window.addEventListener('online', onOnline);
    const unlisten = exit.listen(
      () => autosave.flush(),
      () => autosave.saveNow(),
    );
    access.start();
    void mount();
    return () => {
      cancelled = true;
      searchText.stop();
      unregisterFlush();
      autosave.stop();
      unlisten();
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
      files.close();
      ydoc.destroy();
    };
  }, [workspaceId, pageId, subject, collabTarget]);
  const contentStatus = (
    <PageContentStatus
      status={status}
      collabState={collabTarget === null ? null : collabState}
      readOnly={readOnly}
      isOnline={isOnline}
      isLoaded={loaded}
      onRetry={() => saveRef.current?.()}
    />
  );
  return (
    <>
      {statusSlot === null ? contentStatus : createPortal(contentStatus, statusSlot)}
      {readOnly !== null ? <ReadOnlyNotice readOnly={readOnly} /> : null}
      <style>{EDITOR_CSS}</style>
      {newerPage !== null ? <PageReader {...newerPage} mentions={mentions} /> : null}
      <div className="nn-editor-area" ref={areaRef} hidden={newerPage !== null}>
        <div data-testid="content-editor" ref={hostRef} />
        {pageEditor !== null ? (
          <EditorTools editor={pageEditor} area={areaRef} onComment={comment} mentions={mentions} />
        ) : null}
        {pageEditor !== null && !pageEditor.isEditable && comment !== undefined ? (
          <SelectionCommentButton editor={pageEditor} onComment={comment} />
        ) : null}
      </div>
    </>
  );
}
