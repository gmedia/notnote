import { useEffect, useState, useSyncExternalStore } from 'react';
import { themeCss } from '@notnote/ui';
import { SHELL_CSS } from './shell-styles.js';
import type { ShellStore } from './shell-store.js';
import { PageTree } from './components/page-tree.js';
import {
  CreatePageForm,
  DeletePageForm,
  MoveForm,
  RenamePageForm,
} from './components/page-actions.js';
import { WorkspaceSwitcher } from './components/workspace-switcher.js';
import { PageContentEditor } from './components/page-content-editor.js';
import { PendingContentSaveAlert } from './components/pending-content-save-alert.js';
import { DatabasePanel } from './components/database-panel.js';
import { LostDatabaseChangeAlert } from './components/lost-database-change-alert.js';
import { PageSharingPanel } from './components/page-sharing-panel.js';
import { ImportPanel } from './components/import-panel.js';
import { PageSearchPanel } from './components/page-search-panel.js';
import { PageBreadcrumbs } from './components/page-breadcrumbs.js';
import { createBreadcrumbsClient } from './breadcrumbs-client.js';
import type { BreadcrumbItem } from './breadcrumbs-client.js';

interface BreadcrumbsState {
  readonly key: string;
  readonly status: 'loading' | 'ready' | 'error';
  readonly items: readonly BreadcrumbItem[];
  readonly error: string | null;
}

export function App({ store }: { readonly store: ShellStore }) {
  const state = useSyncExternalStore(
    (callback) => store.subscribe(callback),
    () => store.getState(),
    () => store.getState(),
  );
  const selectedWorkspaceId = state.selectedWorkspaceId;
  const selectedPageId = state.selectedId;
  const subject = state.subject;
  const selectedPage = state.pages.find((page) => page.id === selectedPageId);
  const scopeKey =
    selectedWorkspaceId !== null && selectedPageId !== null
      ? `${selectedWorkspaceId}:${selectedPageId}:${subject}:${selectedPage?.parentId ?? ''}`
      : null;
  const [breadcrumbsState, setBreadcrumbsState] = useState<BreadcrumbsState | null>(null);
  const [editDenials, setEditDenials] = useState(0);

  useEffect(() => {
    if (selectedWorkspaceId === null || selectedPageId === null || scopeKey === null) return;
    let cancelled = false;
    const client = createBreadcrumbsClient({ workspaceId: selectedWorkspaceId, subject });
    void client.listBreadcrumbs(selectedPageId).then(
      (items) => {
        if (cancelled) return;
        setBreadcrumbsState({ key: scopeKey, status: 'ready', items, error: null });
      },
      (error: unknown) => {
        if (cancelled) return;
        setBreadcrumbsState({
          key: scopeKey,
          status: 'error',
          items: [],
          error: error instanceof Error && error.message !== '' ? error.message : 'Request failed',
        });
      },
    );
    return () => {
      cancelled = true;
      setBreadcrumbsState(null);
    };
  }, [selectedWorkspaceId, selectedPageId, subject, scopeKey]);

  const breadcrumbs: BreadcrumbsState =
    scopeKey !== null && breadcrumbsState !== null && breadcrumbsState.key === scopeKey
      ? breadcrumbsState
      : { key: scopeKey ?? '', status: 'loading', items: [], error: null };

  const refreshPages = (): void => {
    if (selectedWorkspaceId === null) return;
    void store.refreshPages({ workspaceId: selectedWorkspaceId, subject });
  };

  const closePage = (pageId: string): void => {
    if (selectedWorkspaceId === null) return;
    void store.endPageAccess({ workspaceId: selectedWorkspaceId, pageId, subject });
  };

  return (
    <div className="nn-shell">
      <style>{themeCss() + SHELL_CSS}</style>
      <header>
        <h1>NotNote</h1>
      </header>
      <aside>
        <WorkspaceSwitcher state={state} store={store} />
      </aside>
      <main>
        <PendingContentSaveAlert subject={state.subject} />
        <section aria-label="Pages">
          {state.mutationError !== null ? (
            <div role="alert" data-state="mutation-error">
              {state.mutationError}
            </div>
          ) : null}
          {state.accessEndedNotice ? (
            <div role="alert" data-state="page-access-ended">
              The page you had open was closed. It was deleted, or you no longer have access to it.
            </div>
          ) : null}
          {state.selectedWorkspaceId === null ? (
            state.workspacesStatus === 'ready' ? (
              <p data-state="no-workspace">Select a workspace to see its pages</p>
            ) : null
          ) : null}
          {state.selectedWorkspaceId !== null && state.pagesStatus === 'loading' ? (
            <div role="status" data-state="pages-loading">
              Loading pages...
            </div>
          ) : null}
          {state.selectedWorkspaceId !== null && state.pagesStatus === 'error' ? (
            <div>
              <div role="alert" data-state="pages-error">
                {state.pagesError}
              </div>
              <button type="button" onClick={refreshPages}>
                Retry pages
              </button>
            </div>
          ) : null}
          {state.selectedWorkspaceId !== null && state.pagesStatus === 'idle' ? (
            <p data-state="no-workspace">Select a workspace to see its pages</p>
          ) : null}
          {state.selectedWorkspaceId !== null && state.pagesStatus === 'ready' ? (
            <div>
              {state.pages.length === 0 ? (
                <p data-state="pages-empty">No pages in this workspace</p>
              ) : (
                <PageTree
                  pages={state.pages}
                  expandedIds={state.expandedIds}
                  focusedId={state.focusedId}
                  selectedId={state.selectedId}
                  onKeyEvent={(key) => store.send({ type: 'tree/key', key })}
                  onSelectNode={(pageId) => store.send({ type: 'node/selected', pageId })}
                  onToggleNode={(pageId) => store.send({ type: 'node/toggled', pageId })}
                  onFocusNode={(pageId) => store.send({ type: 'node/focused', pageId })}
                />
              )}
              <CreatePageForm
                title={state.createDraftTitle}
                parentId={state.createParentId}
                pages={state.pages}
                disabled={state.mutationStatus === 'pending'}
                onTitleChange={(title) => store.send({ type: 'create/title-changed', title })}
                onParentChange={(parentId) =>
                  store.send({ type: 'create/parent-changed', parentId })
                }
                onCreate={() =>
                  void store.createPage({
                    title: state.createDraftTitle,
                    parentId: state.createParentId,
                  })
                }
              />
              {state.selectedId !== null ? (
                <RenamePageForm
                  title={state.renameDraft}
                  disabled={state.mutationStatus === 'pending'}
                  onTitleChange={(title) => store.send({ type: 'rename/draft-changed', title })}
                  onRename={() => void store.renamePage(state.selectedId ?? '', state.renameDraft)}
                />
              ) : null}
              {state.selectedId !== null ? (
                <MoveForm
                  key={`move:${state.selectedId}`}
                  pages={state.pages}
                  movingPageId={state.selectedId}
                  disabled={state.mutationStatus === 'pending'}
                  onMove={(parentId) => void store.movePage(state.selectedId ?? '', parentId)}
                />
              ) : null}
              {state.selectedId !== null ? (
                <DeletePageForm
                  key={state.selectedId}
                  disabled={state.mutationStatus === 'pending'}
                  onDelete={() => void store.deletePage(state.selectedId ?? '')}
                />
              ) : null}
            </div>
          ) : null}
        </section>
        {state.selectedWorkspaceId !== null ? (
          <PageSearchPanel
            key={`search:${state.accessEndings}`}
            workspaceId={state.selectedWorkspaceId}
            subject={state.subject}
            onSelectPage={(pageId) => store.send({ type: 'node/selected', pageId })}
          />
        ) : null}
        {state.selectedWorkspaceId !== null ? (
          <ImportPanel
            key={`import:${state.selectedWorkspaceId}:${state.subject}`}
            workspaceId={state.selectedWorkspaceId}
            subject={state.subject}
            onImported={refreshPages}
          />
        ) : null}
        {state.selectedWorkspaceId !== null && state.selectedId !== null ? (
          <section aria-label="Page content">
            <PageBreadcrumbs
              ancestors={breadcrumbs.items}
              currentTitle={selectedPage?.title ?? ''}
              status={breadcrumbs.status}
              errorMessage={breadcrumbs.error}
              onSelectAncestor={(pageId) => store.send({ type: 'node/selected', pageId })}
            />
            <PageContentEditor
              key={`${state.selectedWorkspaceId}:${state.selectedId}:${state.subject}`}
              workspaceId={state.selectedWorkspaceId}
              pageId={state.selectedId}
              subject={state.subject}
              title={selectedPage?.title ?? ''}
              onLocalEdit={(pageId) => store.send({ type: 'page/edited', pageId })}
              onReadDenied={closePage}
              onEditDenied={() => setEditDenials((count) => count + 1)}
            />
          </section>
        ) : null}
        {state.selectedWorkspaceId !== null && state.selectedId !== null ? (
          <section aria-label="Page sharing">
            <PageSharingPanel
              key={`${state.selectedWorkspaceId}:${state.selectedId}:${state.subject}:${editDenials}`}
              workspaceId={state.selectedWorkspaceId}
              pageId={state.selectedId}
              subject={state.subject}
            />
          </section>
        ) : null}
        {state.selectedWorkspaceId !== null ? (
          <LostDatabaseChangeAlert
            key={`lost-change:${state.selectedWorkspaceId}:${state.subject}`}
            workspaceId={state.selectedWorkspaceId}
            subject={state.subject}
            panelRestarts={state.accessEndings}
          />
        ) : null}
        {state.selectedWorkspaceId !== null ? (
          <DatabasePanel
            key={`database:${state.selectedWorkspaceId}:${state.subject}:${state.accessEndings}`}
            workspaceId={state.selectedWorkspaceId}
            subject={state.subject}
          />
        ) : null}
      </main>
    </div>
  );
}
