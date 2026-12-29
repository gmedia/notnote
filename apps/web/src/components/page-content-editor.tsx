import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { Collaboration, isChangeOrigin } from '@tiptap/extension-collaboration';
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
import { filterSlashCommands, parseSlashTrigger } from '../slash-menu.js';
import type { SlashCommandId, SlashTrigger } from '../slash-menu.js';
import { isToolbarActionActive, runToolbarAction } from '../format-toolbar.js';
import { FormatToolbar } from './format-toolbar.js';
import { PageContentStatus } from './page-content-status.js';
import type { ContentStatus, ReadOnlyState } from './page-content-status.js';

type Props = {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
  readonly collabUrl?: string;
  readonly onLocalEdit?: (pageId: string) => void;
  /** The user can no longer read this page, so its owner must remove it from the screen. */
  readonly onReadDenied?: (pageId: string) => void;
  /** The user can no longer edit this page. It stays open, but read-only. */
  readonly onEditDenied?: () => void;
};
type MenuState = { readonly query: string };

function readTrigger(editor: Editor): SlashTrigger {
  const { $from, empty } = editor.state.selection;
  if (!empty) return { active: false, query: '', triggerLength: 0 };
  const text = editor.state.doc.textBetween($from.start(), $from.pos, undefined, '\ufffc');
  return parseSlashTrigger(text);
}

function runSlashCommand(editor: Editor, id: SlashCommandId): void {
  const trig = readTrigger(editor);
  const { $from } = editor.state.selection;
  const cursorPos = $from.pos;
  const from = Math.max($from.start(), cursorPos - trig.triggerLength);
  const chain = trig.active
    ? editor.chain().focus().deleteRange({ from, to: cursorPos })
    : editor.chain().focus();
  switch (id) {
    case 'paragraph':
      chain.setParagraph().run();
      return;
    case 'heading1':
      chain.toggleHeading({ level: 1 }).run();
      return;
    case 'heading2':
      chain.toggleHeading({ level: 2 }).run();
      return;
    case 'heading3':
      chain.toggleHeading({ level: 3 }).run();
      return;
    case 'bulletList':
      chain.toggleBulletList().run();
      return;
    case 'orderedList':
      chain.toggleOrderedList().run();
      return;
    case 'blockquote':
      chain.toggleBlockquote().run();
      return;
    case 'codeBlock':
      chain.toggleCodeBlock().run();
      return;
    case 'horizontalRule':
      chain.setHorizontalRule().run();
      return;
  }
}

export function PageContentEditor({
  workspaceId,
  pageId,
  subject,
  collabUrl,
  onLocalEdit,
  onReadDenied,
  onEditDenied,
}: Props): ReactElement {
  const hostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<Editor | null>(null);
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
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [toolbarEditor, setToolbarEditor] = useState<Editor | null>(null);
  const [, setToolbarTick] = useState(0);
  const menuQuery = menu?.query;
  useEffect(() => {
    setActiveIndex(0);
  }, [menuQuery]);
  const filtered = menu === null ? [] : filterSlashCommands(menu.query);
  const menuOpen = menu !== null && filtered.length > 0;
  const currentIndex = menuOpen && activeIndex < filtered.length ? activeIndex : 0;
  const menuOpenRef = useRef(false);
  const activeIndexRef = useRef(0);
  menuOpenRef.current = menuOpen;
  activeIndexRef.current = currentIndex;

  const closeMenu = (): void => {
    menuOpenRef.current = false;
    setMenu(null);
  };
  const applyCommand = (id: SlashCommandId): void => {
    const ed = editorRef.current;
    if (ed === null || ed.isDestroyed) return;
    runSlashCommand(ed, id);
    closeMenu();
  };

  useEffect(() => {
    let cancelled = false;
    let editor: Editor | undefined;
    let session: CollabSession | undefined;
    let removeMenuListeners: (() => void) | undefined;
    let allowSaveTimer: ReturnType<typeof setTimeout> | undefined;
    let dismissedTrigger: { readonly from: number; readonly query: string } | null = null;
    setMenu(null);
    setActiveIndex(0);
    setReadingLog(false);
    const ydoc = createDoc();
    // Declared before the stored updates are applied: items that a broken update detached would
    // otherwise keep the untyped root as parent, and every later save would fail.
    ydoc.getXmlFragment(CONTENT_FIELD);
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
        closeMenu();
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
      const loading = saves.load(fetchPage);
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
      const collab = Collaboration.configure({ document: ydoc, field: CONTENT_FIELD });
      const extensions = [StarterKit.configure({ undoRedo: false }), collab];
      const editable = access.level === 'edit';
      editor = new Editor({ element: hostRef.current, extensions, editable });
      editorRef.current = editor;
      const instance = editor;
      const dom = instance.view.dom;
      const syncMenu = (): void => {
        if (cancelled || instance.isDestroyed) return;
        const trig = readTrigger(instance);
        if (!trig.active) {
          dismissedTrigger = null;
          setMenu(null);
          return;
        }
        const fromPos = instance.state.selection.from - trig.triggerLength;
        if (
          dismissedTrigger !== null &&
          dismissedTrigger.from === fromPos &&
          dismissedTrigger.query === trig.query
        ) {
          setMenu(null);
          return;
        }
        dismissedTrigger = null;
        setMenu((prev) =>
          prev !== null && prev.query === trig.query ? prev : { query: trig.query },
        );
      };
      const onKeyDown = (event: KeyboardEvent): void => {
        if (!menuOpenRef.current || instance.isDestroyed) return;
        if (event.key === 'Escape') {
          const trig = readTrigger(instance);
          if (trig.active) {
            dismissedTrigger = {
              from: instance.state.selection.from - trig.triggerLength,
              query: trig.query,
            };
          }
          event.preventDefault();
          event.stopPropagation();
          menuOpenRef.current = false;
          setMenu(null);
          return;
        }
        const trig = readTrigger(instance);
        const items = trig.active ? filterSlashCommands(trig.query) : [];
        if (items.length === 0) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          event.stopPropagation();
          const len = items.length;
          setActiveIndex((idx) =>
            event.key === 'ArrowDown' ? (idx + 1) % len : (idx - 1 + len) % len,
          );
          return;
        }
        if (event.key === 'Enter') {
          const idx = activeIndexRef.current < items.length ? activeIndexRef.current : 0;
          const item = items[idx];
          if (item === undefined) return;
          event.preventDefault();
          event.stopPropagation();
          runSlashCommand(instance, item.id);
          menuOpenRef.current = false;
          setMenu(null);
        }
      };
      instance.on('beforeTransaction', ({ transaction }) => {
        editorOnlyChange = !transaction.docChanged || isChangeOrigin(transaction);
      });
      instance.on('transaction', () => {
        editorOnlyChange = false;
      });
      instance.on('transaction', syncMenu);
      dom.addEventListener('keydown', onKeyDown, { capture: true });
      removeMenuListeners = () => {
        instance.off('transaction', syncMenu);
        dom.removeEventListener('keydown', onKeyDown, { capture: true });
      };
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
        setToolbarEditor(instance);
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
      editorRef.current = null;
      ydoc.off('update', onDocUpdate);
      removeMenuListeners?.();
      removeMenuListeners = undefined;
      setToolbarEditor(null);
      editor?.destroy();
      ydoc.destroy();
    };
  }, [workspaceId, pageId, subject, collabTarget]);
  useEffect(() => {
    if (toolbarEditor === null) return;
    const onTx = (): void => {
      setToolbarTick((n) => n + 1);
    };
    toolbarEditor.on('transaction', onTx);
    return () => {
      toolbarEditor.off('transaction', onTx);
    };
  }, [toolbarEditor]);
  const disabled =
    readOnly !== null ||
    readingLog ||
    status === 'loading' ||
    status === 'saving' ||
    (status === 'error' && !loaded);
  return (
    <>
      <PageContentStatus
        status={status}
        collabState={collabTarget === null ? null : collabState}
        readOnly={readOnly}
      />
      <div style={{ position: 'relative' }}>
        <FormatToolbar
          disabled={!loaded || toolbarEditor === null || readOnly !== null}
          isActionActive={(id) =>
            toolbarEditor === null ? false : isToolbarActionActive(toolbarEditor, id)
          }
          onRunAction={(id) => {
            if (toolbarEditor !== null) runToolbarAction(toolbarEditor, id);
          }}
        />
        <div data-testid="content-editor" ref={hostRef} />
        {menuOpen ? (
          <div
            data-testid="slash-menu"
            role="menu"
            aria-label="Insert block"
            style={{
              position: 'absolute',
              top: '100%',
              left: 0,
              zIndex: 20,
              minWidth: 200,
              background: 'var(--nn-surface, #ffffff)',
              border: '1px solid var(--nn-border, #cccccc)',
              borderRadius: 4,
            }}
          >
            {filtered.map((cmd, i) => (
              <button
                key={cmd.id}
                type="button"
                role="menuitem"
                data-command={cmd.id}
                data-highlighted={i === currentIndex ? 'true' : 'false'}
                style={{
                  display: 'block',
                  width: '100%',
                  margin: 0,
                  textAlign: 'left',
                  fontWeight: i === currentIndex ? 600 : 400,
                }}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => applyCommand(cmd.id)}
              >
                {cmd.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <button type="button" disabled={disabled} onClick={() => saveRef.current?.()}>
        Save content
      </button>
    </>
  );
}
