import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import type { DocumentComparison, EditorDocument } from '@notnote/editor';
import { ApiClientError } from '../api.js';
import { formatFileSize } from '../file-client.js';
import {
  diffDocuments,
  documentFromSnapshot,
  editorDocOf,
  restoreVersion,
  snapshotOfDoc,
} from '../page-history.js';
import { createPageVersionsClient } from '../page-versions-client.js';
import type {
  CreatePageVersionsClient,
  PageVersionItem,
  PageVersionsClient,
} from '../page-versions-client.js';
import { useAction } from '../use-action.js';
import { useLoadedList } from '../use-loaded-list.js';
import { ConfirmButton } from './confirm-button.js';
import { useEditorChanges } from './editor/use-editor.js';
import { Icon } from './icons.js';
import { Modal } from './modal.js';
import { VersionDiff } from './version-diff.js';

const TITLE_ID = 'nn-versions-title';
const SAVE_ID = 'nn-versions-save';
const NO_EDITOR = 'The text of this page is not open';

export interface PageHistoryDialogProps {
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
  /** The editor of this page, or `null` while its text is not shown. */
  readonly editor: Editor | null;
  readonly createClient?: CreatePageVersionsClient;
}

type Diff =
  | { readonly id: string; readonly status: 'loading' }
  | { readonly id: string; readonly status: 'error'; readonly message: string }
  | {
      readonly id: string;
      readonly status: 'ready';
      readonly document: EditorDocument;
      readonly comparison: DocumentComparison;
    };

function historyErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    // The API sends `forbidden` without a text.
    if (error.code === 'forbidden') return 'You can no longer edit this page.';
    // The snapshot itself is always well-formed, so only its size can be refused.
    if (error.code === 'invalid_body') return 'This page is too large to be saved as a version.';
  }
  return error instanceof Error ? error.message : 'Request failed';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function versionTime(iso: string): string {
  return new Date(iso).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' });
}

function VersionRow(props: {
  readonly item: PageVersionItem;
  readonly diff: Diff | null;
  readonly canView: boolean;
  readonly canRestore: boolean;
  readonly isBusy: boolean;
  readonly isConfirming: boolean;
  readonly onView: () => void;
  readonly onAsk: () => void;
  readonly onCancel: () => void;
  readonly onRestore: () => void;
}): ReactElement {
  const { item, diff, isConfirming } = props;
  const { version, createdAt, createdBy } = item;
  const hintId = `nn-version-hint-${item.id}`;
  const cancelRef = useRef<HTMLButtonElement>(null);
  const restoreRef = useRef<HTMLButtonElement>(null);
  const wasConfirmingRef = useRef(false);

  // The focus follows the buttons that take each other's place.
  useEffect(() => {
    if (isConfirming) cancelRef.current?.focus();
    else if (wasConfirmingRef.current) restoreRef.current?.focus();
    wasConfirmingRef.current = isConfirming;
  }, [isConfirming]);

  return (
    <li className="nn-version" data-testid="version-row" data-version-id={item.id}>
      <div className="nn-version-head">
        <div className="nn-version-text">
          <span
            className="nn-version-name"
            data-testid="version-number"
          >{`Version ${version}`}</span>
          <span className="nn-version-meta">
            <time dateTime={createdAt}>{versionTime(createdAt)}</time>
            {` · ${formatFileSize(item.byteSize)}`}
            {createdBy === null ? null : (
              <>
                {' · '}
                <span title={createdBy} data-testid="version-author">
                  {`by ${UUID.test(createdBy) ? `user ${createdBy.slice(0, 8)}` : createdBy}`}
                </span>
              </>
            )}
          </span>
        </div>
        {isConfirming ? (
          <div className="nn-version-actions">
            <button
              ref={cancelRef}
              type="button"
              className="nn-button"
              aria-describedby={hintId}
              disabled={props.isBusy}
              onClick={props.onCancel}
            >
              Cancel
            </button>
            <ConfirmButton
              className="nn-button nn-button-primary"
              label={`Confirm restore version ${version}`}
              isDisabled={props.isBusy || !props.canRestore}
              onConfirm={props.onRestore}
            >
              Confirm restore
            </ConfirmButton>
          </div>
        ) : (
          <div className="nn-version-actions">
            <button
              type="button"
              className="nn-quiet-button"
              aria-label={`View changes in version ${version}`}
              aria-expanded={diff !== null}
              disabled={props.isBusy || !props.canView}
              onClick={props.onView}
            >
              View changes
            </button>
            <button
              ref={restoreRef}
              type="button"
              className="nn-quiet-button"
              aria-label={`Restore version ${version}`}
              disabled={props.isBusy || !props.canRestore}
              onClick={props.onAsk}
            >
              Restore
            </button>
          </div>
        )}
      </div>
      {isConfirming ? (
        <p id={hintId} className="nn-version-hint">
          The page becomes what it was in this version, for everyone who can open it. Save a version
          first if you want to come back to the current text.
        </p>
      ) : null}
      {diff?.status === 'loading' ? (
        <p role="status" className="nn-version-hint" data-testid="version-diff-loading">
          Comparing…
        </p>
      ) : null}
      {diff?.status === 'error' ? (
        <div role="alert" data-testid="version-diff-error">
          {diff.message}
        </div>
      ) : null}
      {diff?.status === 'ready' ? (
        <VersionDiff version={version} comparison={diff.comparison} />
      ) : null}
    </li>
  );
}

function PageHistory(props: PageHistoryDialogProps): ReactElement {
  const { workspaceId, pageId, subject, editor } = props;
  useEditorChanges(editor);
  const openEditor = editor !== null && !editor.isDestroyed ? editor : null;
  const canEdit = openEditor !== null && openEditor.isEditable && editorDocOf(openEditor) !== null;
  const openClient = (): PageVersionsClient =>
    (props.createClient ?? createPageVersionsClient)({ workspaceId, pageId, subject });

  const [hasMore, setHasMore] = useState(false);
  const list = useLoadedList(true, async () => {
    const answer = await openClient().list();
    setHasMore(answer.hasMore);
    return answer.versions;
  });
  const change = useAction(historyErrorMessage, `#${SAVE_ID}`, `#${TITLE_ID}`);
  const [saveStatus, setSaveStatus] = useState('');
  const [restoreStatus, setRestoreStatus] = useState('');
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [diff, setDiff] = useState<Diff | null>(null);
  const diffRequestRef = useRef(0);
  const isMountedRef = useRef(false);
  /** The page can become read-only, or get another editor, while an answer is on its way. */
  const editorRef = useRef(openEditor);
  editorRef.current = openEditor;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      diffRequestRef.current += 1;
    };
  }, []);

  const closeDiff = (): void => {
    diffRequestRef.current += 1;
    setDiff(null);
  };

  const view = async ({ id }: PageVersionItem): Promise<void> => {
    const wasShown = diff?.id === id && diff.status !== 'error';
    closeDiff();
    if (wasShown) return;
    const request = diffRequestRef.current;
    setDiff({ id, status: 'loading' });
    try {
      const { snapshot } = await openClient().get(id);
      if (request !== diffRequestRef.current) return;
      const current = editorRef.current;
      if (current === null) throw new Error(NO_EDITOR);
      const document = documentFromSnapshot(snapshot);
      const comparison = diffDocuments(current.getJSON(), document);
      setDiff({ id, status: 'ready', document, comparison });
    } catch (error) {
      if (request !== diffRequestRef.current) return;
      setDiff({ id, status: 'error', message: historyErrorMessage(error) });
    }
  };

  const clearStatus = (): void => {
    setSaveStatus('');
    setRestoreStatus('');
  };

  const save = (): void => {
    const doc = openEditor === null ? null : editorDocOf(openEditor);
    if (doc === null || change.isPending) return;
    clearStatus();
    void change.run(async () => {
      const { version, created } = await openClient().create(snapshotOfDoc(doc));
      if (!isMountedRef.current) return;
      setSaveStatus(
        created ? `Saved version ${version.version}` : 'No changes since the latest version',
      );
      await list.reload();
    });
  };

  const restore = (item: PageVersionItem): void => {
    clearStatus();
    void change.run(async () => {
      const client = openClient();
      const target =
        diff?.id === item.id && diff.status === 'ready'
          ? diff.document
          : documentFromSnapshot((await client.get(item.id)).snapshot);
      // Whoever has closed the dialog or the page meanwhile does not expect a change anymore.
      if (!isMountedRef.current) return;
      const current = editorRef.current;
      const doc = current === null ? null : editorDocOf(current);
      if (current === null || doc === null) throw new Error(NO_EDITOR);
      restoreVersion(current, doc, target);
      setConfirmingId(null);
      closeDiff();
      setRestoreStatus(`Restored version ${item.version}`);
      try {
        await client.create(snapshotOfDoc(doc));
      } catch (error) {
        throw new Error(
          `The page was restored, but not saved as a new version. ${historyErrorMessage(error)}`,
        );
      }
      await list.reload();
    });
  };

  const versions = list.items ?? [];

  return (
    <>
      <div className="nn-modal-header">
        <h2 id={TITLE_ID} tabIndex={-1} data-autofocus="">
          Version history
        </h2>
        <button
          type="button"
          className="nn-icon-button"
          aria-label="Close version history"
          onClick={props.onClose}
        >
          <Icon name="close" />
        </button>
      </div>
      <div className="nn-versions-save">
        <p className="nn-muted">
          While the page is open and being edited, a version is saved every 5 minutes.
        </p>
        <button
          id={SAVE_ID}
          type="button"
          className="nn-button"
          data-testid="save-version"
          disabled={!canEdit || change.isPending}
          onClick={save}
        >
          Save version now
        </button>
      </div>
      {canEdit ? null : (
        <p className="nn-versions-notice" data-testid="page-history-readonly">
          This page is read-only, so versions can be viewed but not saved or restored.
        </p>
      )}
      <p role="status" className="nn-versions-status" data-testid="page-history-save-status">
        {saveStatus}
      </p>
      <p role="status" className="nn-versions-status" data-testid="page-history-restore-status">
        {restoreStatus}
      </p>
      {change.error === null ? null : (
        <div role="alert" data-testid="page-history-action-error">
          {change.error}
        </div>
      )}
      <p
        role="status"
        className="nn-muted nn-versions-loading"
        data-testid="page-history-status"
        data-state={list.status}
      >
        {list.status === 'loading' && list.items === null ? 'Loading versions…' : ''}
      </p>
      {list.status === 'error' ? (
        <div className="nn-admin-failure">
          <div role="alert" data-testid="page-history-error">
            {list.error}
          </div>
          <button type="button" className="nn-button" onClick={() => void list.reload()}>
            Retry
          </button>
        </div>
      ) : null}
      {list.status === 'ready' && versions.length === 0 ? (
        <p className="nn-muted" data-testid="page-history-empty">
          No versions yet
        </p>
      ) : null}
      <ul className="nn-version-list" aria-label="Versions" data-testid="version-list">
        {versions.map((item) => (
          <VersionRow
            key={item.id}
            item={item}
            diff={diff?.id === item.id ? diff : null}
            canView={openEditor !== null}
            canRestore={canEdit}
            isBusy={change.isPending}
            isConfirming={confirmingId === item.id}
            onView={() => void view(item)}
            onAsk={() => {
              change.setError(null);
              setConfirmingId(item.id);
            }}
            onCancel={() => setConfirmingId(null)}
            onRestore={() => restore(item)}
          />
        ))}
      </ul>
      {hasMore && versions.length > 0 ? (
        <p className="nn-muted" data-testid="page-history-more">
          {`Only the newest ${versions.length} versions are shown.`}
        </p>
      ) : null}
    </>
  );
}

/** The stored versions of the open page: save one, compare it with the page, and bring it back. */
export function PageHistoryDialog(props: PageHistoryDialogProps): ReactElement {
  return (
    <Modal
      isOpen={props.isOpen}
      labelledBy={TITLE_ID}
      className="nn-versions"
      onClose={props.onClose}
    >
      {props.isOpen ? (
        <PageHistory key={`${props.workspaceId}:${props.pageId}:${props.subject}`} {...props} />
      ) : null}
    </Modal>
  );
}
