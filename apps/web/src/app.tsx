import { useSyncExternalStore } from 'react';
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
import { PageSharingPanel } from './components/page-sharing-panel.js';
import { ImportPanel } from './components/import-panel.js';
import { PageSearchPanel } from './components/page-search-panel.js';

export function App({ store }: { readonly store: ShellStore }) {
  const state = useSyncExternalStore(
    (callback) => store.subscribe(callback),
    () => store.getState(),
    () => store.getState(),
  );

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
        <PendingContentSaveAlert />
        <section aria-label="Pages">
          {state.mutationError !== null ? (
            <div role="alert" data-state="mutation-error">
              {state.mutationError}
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
              <button
                type="button"
                onClick={() => void store.selectWorkspace(state.selectedWorkspaceId)}
              >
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
            onImported={() => {
              const workspaceId = state.selectedWorkspaceId;
              if (workspaceId !== null) void store.selectWorkspace(workspaceId);
            }}
          />
        ) : null}
        {state.selectedWorkspaceId !== null && state.selectedId !== null ? (
          <section aria-label="Page content">
            <PageContentEditor
              key={`${state.selectedWorkspaceId}:${state.selectedId}:${state.subject}`}
              workspaceId={state.selectedWorkspaceId}
              pageId={state.selectedId}
              subject={state.subject}
            />
          </section>
        ) : null}
        {state.selectedWorkspaceId !== null && state.selectedId !== null ? (
          <section aria-label="Page sharing">
            <PageSharingPanel
              key={`${state.selectedWorkspaceId}:${state.selectedId}:${state.subject}`}
              workspaceId={state.selectedWorkspaceId}
              pageId={state.selectedId}
              subject={state.subject}
            />
          </section>
        ) : null}
        {state.selectedWorkspaceId !== null ? (
          <DatabasePanel
            key={'database:' + state.selectedWorkspaceId + ':' + state.subject}
            workspaceId={state.selectedWorkspaceId}
            subject={state.subject}
          />
        ) : null}
      </main>
    </div>
  );
}
