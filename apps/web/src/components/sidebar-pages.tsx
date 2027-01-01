import type { ReactElement } from 'react';
import type { ShellState } from '../shell-state.js';
import type { ShellStore } from '../shell-store.js';
import { treePages } from '../tree-model.js';
import type { PlacedDatabase } from '../tree-model.js';
import { FavoritesSection } from './favorites-section.js';
import { Icon } from './icons.js';
import type { PageRowActions } from './page-menu-items.js';
import { PageTree } from './page-tree.js';

export interface SidebarPagesProps {
  readonly state: ShellState;
  readonly store: ShellStore;
  /** `null` unless a page is what the main area shows. */
  readonly openPageId: string | null;
  /** The databases inside pages, which are in the tree with them. */
  readonly databases: readonly PlacedDatabase[];
  /** `null` unless a database is what the main area shows. */
  readonly openDatabaseId: string | null;
  readonly onOpenDatabase: (dataSourceId: string) => void;
  readonly actions: PageRowActions;
  readonly isCreating: boolean;
  readonly onOpenPage: () => void;
  readonly onOpenFavorite: (pageId: string) => void;
  readonly onNewPage: () => void;
  readonly onRetry: () => void;
}

export function SidebarPages(props: SidebarPagesProps): ReactElement {
  const { state, store } = props;
  const hasWorkspace = state.selectedWorkspaceId !== null;
  const hasPages = treePages(state.pages).length > 0;
  // Rows come from the page list, so a rename, move or deletion shows in both places at once.
  const favorites = state.favoriteIds.flatMap((id) => {
    const page = state.pages.find((candidate) => candidate.id === id);
    return page === undefined ? [] : [page];
  });
  return (
    <>
      <FavoritesSection
        key={`${state.selectedWorkspaceId}:${state.subject}`}
        pages={favorites}
        openPageId={props.openPageId}
        actions={props.actions}
        onOpen={props.onOpenFavorite}
        onReorder={(pageIds) => void store.orderFavorites(pageIds)}
      />
      {hasWorkspace && state.favoritesError !== null ? (
        <div className="nn-sidebar-note nn-sidebar-section">
          <div role="alert" data-state="favorites-error">
            Favorites could not be loaded. {state.favoritesError}
          </div>
          <button type="button" className="nn-button" onClick={props.onRetry}>
            Retry favorites
          </button>
        </div>
      ) : null}
      <section aria-label="Pages" className="nn-sidebar-section">
        <h2>Pages</h2>
        {hasWorkspace && state.pagesStatus === 'loading' ? (
          <div role="status" data-state="pages-loading" className="nn-muted nn-sidebar-note">
            Loading pages...
          </div>
        ) : null}
        {hasWorkspace && state.pagesStatus === 'error' ? (
          <div className="nn-sidebar-note">
            <div role="alert" data-state="pages-error">
              {state.pagesError}
            </div>
            <button type="button" className="nn-button" onClick={props.onRetry}>
              Retry pages
            </button>
          </div>
        ) : null}
        {hasWorkspace && state.pagesStatus === 'ready' ? (
          <>
            {!hasPages ? (
              <p data-state="pages-empty" className="nn-muted nn-sidebar-note">
                No pages in this workspace
              </p>
            ) : (
              <PageTree
                pages={state.pages}
                expandedIds={state.expandedIds}
                focusedId={state.focusedId}
                selectedId={props.openPageId ?? props.openDatabaseId}
                databases={props.databases}
                actions={props.actions}
                onKeyEvent={(key) => {
                  store.send({ type: 'tree/key', key, databases: props.databases });
                  if (key === 'Enter') props.onOpenPage();
                }}
                onSelectNode={(pageId) => {
                  store.send({ type: 'node/selected', pageId });
                  props.onOpenPage();
                }}
                onToggleNode={(pageId) => store.send({ type: 'node/toggled', pageId })}
                onFocusNode={(pageId) => store.send({ type: 'node/focused', pageId })}
                onOpenDatabase={props.onOpenDatabase}
                onFocusDatabase={(dataSourceId) =>
                  store.send({ type: 'database/focused', dataSourceId })
                }
              />
            )}
            <button
              type="button"
              className="nn-nav-row nn-nav-new"
              data-testid="new-page"
              disabled={props.isCreating}
              onClick={props.onNewPage}
            >
              <Icon name="plus" />
              New page
            </button>
          </>
        ) : null}
      </section>
    </>
  );
}
