import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Editor } from '@tiptap/core';
import { themeCss } from '@notnote/ui';
import type { SessionProfile } from './auth-client.js';
import { CommentsButton } from './components/comments/comments-button.js';
import { CommentsPanel } from './components/comments/comments-panel.js';
import { UnsentComments } from './components/comments/unsent-comments.js';
import { DatabaseList } from './components/database-list.js';
import { DatabaseView } from './components/database-view.js';
import type { DatabaseRequest } from './components/database-view.js';
import { useCompactScreen } from './components/editor/use-compact-screen.js';
import { MentionEnvironmentContext } from './components/editor/mention-context.js';
import { EmptyMain } from './components/empty-main.js';
import { InboxDialog } from './components/inbox-dialog.js';
import { LostDatabaseChangeAlert } from './components/lost-database-change-alert.js';
import { MarkdownImportPanel } from './components/markdown-import-panel.js';
import type { MarkdownImportStartRequest } from './components/markdown-import-panel.js';
import { PageBreadcrumbs } from './components/page-breadcrumbs.js';
import { PageDialogs } from './components/page-dialogs.js';
import { PageHistoryDialog } from './components/page-history-dialog.js';
import { PageOutline } from './components/page-outline.js';
import { PageSharingPanel } from './components/page-sharing-panel.js';
import { PageView } from './components/page-view.js';
import { PendingContentSaveAlert } from './components/pending-content-save-alert.js';
import { KeptTitleAlert } from './components/kept-title-alert.js';
import { SearchDialog } from './components/search-dialog.js';
import { SettingsDialog } from './components/settings-dialog.js';
import { SharePopover } from './components/share-popover.js';
import { ShellAlerts } from './components/shell-alerts.js';
import { SidebarPages } from './components/sidebar-pages.js';
import { Sidebar } from './components/sidebar.js';
import { TopBar } from './components/top-bar.js';
import { TrashDialog } from './components/trash-dialog.js';
import { TrashToast } from './components/trash-toast.js';
import { WorkspaceSwitcher } from './components/workspace-switcher.js';
import type { WorkspaceDialog } from './components/workspace-switcher.js';
import { placeDatabases } from './database-placement.js';
import { ancestorPages, pagePath } from './destinations.js';
import { editorScopeOf } from './editor-scope.js';
import { hasMarkdownFile, markdownFilesFromTransfer } from './import/markdown-input.js';
import { watchInputModality } from './input-modality.js';
import type { PageExportSource } from './page-export.js';
import { createMentionAccessClient } from './page-mention-access.js';
import { mentionRecents } from './page-mentions.js';
import { SHELL_CSS } from './shell-styles.js';
import type { ShellStore } from './shell-store.js';
import { titleDrafts } from './title-drafts.js';
import type { PageDto } from './types.js';
import { useBreadcrumbs } from './use-breadcrumbs.js';
import { useDatabaseNav } from './use-database-nav.js';
import { useDocumentTitle } from './use-document-title.js';
import { useInbox } from './use-inbox.js';
import { usePageCommands } from './use-page-commands.js';
import { usePageComments } from './use-page-comments.js';
import { useRowPage } from './use-row-page.js';
import { useSearchShortcut } from './use-search-shortcut.js';
import { useSidebar } from './use-sidebar.js';
import { useTrash } from './use-trash.js';
import { useView } from './use-view.js';

export interface AppProps {
  readonly store: ShellStore;
  /** Who is signed in. Without one, the user is the stub subject of the store. */
  readonly sessionUser?: SessionProfile | null;
  readonly onSignOut?: () => Promise<void>;
  readonly showStubLogin?: boolean;
}

export function App({ store, sessionUser = null, onSignOut, showStubLogin = true }: AppProps) {
  const state = useSyncExternalStore(
    (callback) => store.subscribe(callback),
    () => store.getState(),
    () => store.getState(),
  );
  const { selectedWorkspaceId: workspaceId, selectedId, subject } = state;
  const selectedPage = state.pages.find((page) => page.id === selectedId);
  const breadcrumbs = useBreadcrumbs(state);
  const sidebar = useSidebar();
  const [view, setView] = useView();
  const [editDenials, setEditDenials] = useState(0);
  const [isSearching, setIsSearching] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isSharing, setIsSharing] = useState(false);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [workspaceDialog, setWorkspaceDialog] = useState<WorkspaceDialog | null>(null);
  const [databaseRequest, setDatabaseRequest] = useState<DatabaseRequest | null>(null);
  const databaseRef = useRef<HTMLDivElement>(null);
  const [statusSlot, setStatusSlot] = useState<HTMLDivElement | null>(null);
  const [pageEditor, setPageEditor] = useState<Editor | null>(null);
  const [exportSource, setExportSource] = useState<PageExportSource | null>(null);
  const [isTrashOpen, setIsTrashOpen] = useState(false);
  const [isMarkdownImportOpen, setIsMarkdownImportOpen] = useState(false);
  const [markdownImportStart, setMarkdownImportStart] = useState<MarkdownImportStartRequest | null>(
    null,
  );
  const markdownImportRequestRef = useRef(0);
  const shareRef = useRef<HTMLButtonElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const navigationRef = useRef(0);
  const navigationKeyRef = useRef<string | null>(null);

  const closeDrawer = (): void => {
    if (!sidebar.isDrawer || !sidebar.isVisible) return;
    sidebar.closeDrawer();
    requestAnimationFrame(() => {
      const focused = document.activeElement;
      // A title field that asked for the focus keeps it.
      if (focused === document.body || focused?.closest('.nn-sidebar') != null) {
        toggleRef.current?.focus();
      }
    });
  };

  const showPage = (): void => {
    setView('page');
    closeDrawer();
  };
  const commands = usePageCommands(store, showPage);
  const isPageView = view === 'page';
  const hasPage = workspaceId !== null && selectedId !== null;
  const pageScopeKey = hasPage ? `${workspaceId}:${selectedId}:${subject}` : null;
  const panelScope = `database:${workspaceId}:${subject}:${state.accessEndings}`;
  const databases = useDatabaseNav(databaseRef, panelScope);
  const placed = placeDatabases(
    databases.choices,
    // The sidebar shows no tree after a failed load, so the list of databases has all of them then.
    state.pagesStatus === 'error' ? [] : state.pages,
    state.pagesStatus === 'loading',
  );
  const isDrawerOpen = sidebar.isDrawer && sidebar.isVisible;
  const isNarrow = useCompactScreen();
  const inbox = useInbox(workspaceId, subject, state.accessEndings);
  const { page: comments, showOn: showCommentsOn } = usePageComments({
    workspaceId,
    pageId: selectedId,
    subject,
    parentIds:
      selectedId === null
        ? []
        : ancestorPages(state.pages, selectedId)
            .map((page) => page.id)
            .reverse(),
    accessEndings: state.accessEndings,
    isNarrow,
  });
  const panel = isPageView && comments?.isOpen === true ? comments : null;
  /** On a narrow screen the comments cover the page, which is inert then. */
  const isCovered = isDrawerOpen || (isNarrow && panel !== null);
  const navigationKey = `${workspaceId ?? ''}\u0000${subject}\u0000${selectedId ?? ''}\u0000${view}`;
  if (navigationKeyRef.current !== navigationKey) {
    navigationKeyRef.current = navigationKey;
    navigationRef.current += 1;
  }
  const advanceNavigation = (): number => {
    navigationRef.current += 1;
    return navigationRef.current;
  };

  const expandPages = (pages: readonly PageDto[]): void => {
    for (const { id: pageId } of pages) {
      if (!store.getState().expandedIds.includes(pageId)) {
        store.send({ type: 'node/toggled', pageId });
      }
    }
  };

  const openDatabase = (dataSourceId: string): void => {
    advanceNavigation();
    const parentId = placed.inPages.find((item) => item.dataSourceId === dataSourceId)?.parentId;
    if (parentId !== undefined) expandPages(pagePath(store.getState().pages, parentId));
    setDatabaseRequest({ scope: panelScope, dataSourceId });
    setView('database');
    closeDrawer();
  };

  /** Shows the form for a new database. The new one appears in the tree inside the open branch. */
  const addDatabaseTo = ({ id, title }: PageDto): void => {
    advanceNavigation();
    expandPages(pagePath(store.getState().pages, id));
    setDatabaseRequest({ scope: panelScope, dataSourceId: '', parent: { id, title } });
    setView('database');
    closeDrawer();
  };

  const showKnownPage = (pageId: string): void => {
    advanceNavigation();
    expandPages(ancestorPages(store.getState().pages, pageId));
    store.send({ type: 'node/selected', pageId });
    showPage();
  };

  const openPage = (pageId: string): void => {
    const navigation = advanceNavigation();
    const current = store.getState();
    const isListed = current.pages.some((page) => page.id === pageId);
    if (isListed || current.selectedWorkspaceId === null) {
      showKnownPage(pageId);
      return;
    }
    // Search can find a row that was added after the page list was read.
    const { selectedWorkspaceId, subject: openedSubject, selectedId: openedSelectedId } = current;
    void store
      .refreshPages({ workspaceId: selectedWorkspaceId, subject: openedSubject })
      .then(() => {
        const latest = store.getState();
        if (
          navigationRef.current !== navigation ||
          latest.selectedWorkspaceId !== selectedWorkspaceId ||
          latest.subject !== openedSubject ||
          latest.selectedId !== openedSelectedId
        ) {
          return;
        }
        showKnownPage(pageId);
      });
  };

  const mentionAccess = useMemo(
    () => (workspaceId === null ? null : createMentionAccessClient({ workspaceId, subject })),
    [workspaceId, subject],
  );
  const verifyPageAccess = useMemo(
    () =>
      mentionAccess === null
        ? undefined
        : (pageId: string) => mentionAccess.verifyPageAccess(pageId),
    [mentionAccess],
  );
  const recentKey =
    workspaceId === null || selectedId === null
      ? null
      : `${workspaceId}\u0000${subject}\u0000${selectedId}`;
  const recordedRecentRef = useRef<string | null>(null);
  if (recentKey !== null && recordedRecentRef.current !== recentKey) {
    recordedRecentRef.current = recentKey;
    mentionRecents.record({ workspaceId: workspaceId ?? '', subject }, selectedId ?? '');
  }

  const refreshPages = (): void => {
    if (workspaceId === null) return;
    void store.refreshPages({ workspaceId, subject });
  };

  const closeMarkdownImport = (): void => {
    setIsMarkdownImportOpen(false);
    setMarkdownImportStart(null);
  };

  const openMarkdownImport = (files?: readonly File[]): void => {
    if (workspaceId === null) return;
    if (files === undefined) {
      setMarkdownImportStart(null);
    } else {
      markdownImportRequestRef.current += 1;
      setMarkdownImportStart({ id: markdownImportRequestRef.current, files });
    }
    setIsMarkdownImportOpen(true);
  };

  const closePage = (pageId: string): void => {
    if (workspaceId === null) return;
    void store.endPageAccess({ workspaceId, pageId, subject });
  };

  const rowPage = useRowPage({
    state,
    store,
    scope: panelScope,
    databases,
    isPageView,
    onShowPage: showKnownPage,
    onAccessEnded: closePage,
  });
  const mentionDatabaseId = isPageView
    ? rowPage.isRow
      ? (rowPage.dataSourceId ?? '')
      : ''
    : databases.selectedId;
  const mentionEnvironment = {
    workspaceId: workspaceId ?? '',
    subject,
    databaseId: mentionDatabaseId,
    pages: state.pages,
    pagesStatus: state.pagesStatus,
    recentPageIds: workspaceId === null ? [] : mentionRecents.list({ workspaceId, subject }),
    openPage,
    createChildPage: (input: { readonly title: string; readonly parentId: string }) =>
      store.createChildPage(input),
    ...(verifyPageAccess === undefined ? {} : { verifyPageAccess }),
  };

  const trash = useTrash(store, state, {
    openPage,
    closeDrawer,
    openTrashDialog: () => setIsTrashOpen(true),
  });

  const isFavorite = (pageId: string): boolean => state.favoriteIds.includes(pageId);
  const toggleFavorite = (pageId: string): void => {
    void store.setFavorite(pageId, !store.getState().favoriteIds.includes(pageId));
  };

  useDocumentTitle(isPageView ? (selectedPage ?? null) : null);
  useEffect(() => watchInputModality(), []);
  useEffect(() => {
    setIsTrashOpen(false);
    setIsMarkdownImportOpen(false);
    setMarkdownImportStart(null);
  }, [workspaceId, subject]);

  useEffect(() => setIsHistoryOpen(false), [pageScopeKey, isPageView]);

  // A page that was opened by any way, also by creating it, is what the main area shows.
  useEffect(() => {
    setIsSharing(false);
    if (selectedId !== null) showPage();
  }, [selectedId]);

  const openedUrlPageRef = useRef<string | null>(null);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const pageParam = new URLSearchParams(window.location.search).get('page');
    if (pageParam === null || pageParam === '' || workspaceId === null) return;
    if (state.pagesStatus !== 'ready') return;
    const key = `${workspaceId}:${subject}:${pageParam}`;
    if (openedUrlPageRef.current === key) return;
    openedUrlPageRef.current = key;
    if (state.pages.some((page) => page.id === pageParam)) openPage(pageParam);
  }, [workspaceId, subject, state.pagesStatus, state.pages]);

  useEffect(() => {
    if (workspaceId === null || state.pagesStatus !== 'ready') return;
    titleDrafts.retain({ subject, workspaceId }, new Set(state.pages.map((page) => page.id)));
  }, [workspaceId, subject, state.pages, state.pagesStatus]);

  useSearchShortcut(() => setIsSearching((open) => !open), workspaceId !== null);

  const openDatabaseChoice = databases.choices.find(
    (choice) => choice.dataSourceId === databases.selectedId,
  );
  const openDatabaseTitle = openDatabaseChoice?.title;
  /** The way back from a database, or from the form for a new one, to its page. */
  const databasePath = pagePath(
    state.pages,
    openDatabaseChoice?.parentId ?? databases.newParentId ?? '',
  );
  const openPageForImport =
    workspaceId !== null && isPageView && selectedPage !== undefined
      ? { id: selectedPage.id, title: selectedPage.title }
      : null;

  return (
    <div className="nn-shell" data-sidebar={sidebar.isVisible ? 'open' : 'closed'}>
      <style>{themeCss() + SHELL_CSS}</style>
      <Sidebar
        isVisible={sidebar.isVisible}
        isDrawer={sidebar.isDrawer}
        onHide={() => {
          sidebar.hide();
          requestAnimationFrame(() => toggleRef.current?.focus());
        }}
        onSearch={workspaceId === null ? null : () => setIsSearching(true)}
        onSettings={() => setIsSettingsOpen(true)}
        onInbox={workspaceId === null ? null : inbox.open}
        unreadCount={inbox.unread}
        onTrash={workspaceId === null ? null : () => setIsTrashOpen(true)}
        switcher={
          <WorkspaceSwitcher
            state={state}
            store={store}
            dialog={workspaceDialog}
            onDialogChange={setWorkspaceDialog}
            onImportMarkdown={() => {
              closeDrawer();
              openMarkdownImport();
            }}
          />
        }
      >
        <SidebarPages
          state={state}
          store={store}
          openPageId={isPageView ? selectedId : null}
          databases={placed.inPages}
          openDatabaseId={isPageView ? null : databases.selectedId}
          onOpenDatabase={openDatabase}
          actions={{
            createChild: commands.create,
            rename: commands.rename,
            move: commands.askMove,
            trash: trash.moveToTrash,
            isFavorite,
            toggleFavorite,
          }}
          isCreating={commands.isCreating}
          onOpenPage={showPage}
          onOpenFavorite={showKnownPage}
          onNewPage={() => commands.create(null)}
          onRetry={refreshPages}
        />
        {workspaceId !== null ? (
          <DatabaseList
            nav={{ ...databases, choices: placed.atRoot }}
            openId={isPageView ? null : databases.selectedId}
            onOpen={openDatabase}
            onCreate={() => openDatabase('')}
          />
        ) : null}
      </Sidebar>
      <main>
        <TopBar
          isSidebarVisible={sidebar.isVisible}
          toggleRef={toggleRef}
          onShowSidebar={sidebar.show}
          isInert={isDrawerOpen}
          page={
            hasPage && isPageView
              ? {
                  shareRef,
                  isSharing,
                  onToggleShare: () => {
                    // The popover belongs to the page, which the comments cover on a narrow screen.
                    if (isNarrow && panel !== null) panel.hide();
                    setIsSharing((open) => !open);
                  },
                  comments:
                    comments === null ? null : (
                      <CommentsButton
                        comments={comments.comments}
                        buttonRef={comments.buttonRef}
                        isOpen={comments.isOpen}
                        onToggle={comments.toggle}
                      />
                    ),
                  onRename: () => commands.rename(selectedId),
                  onMove: () => commands.askMove(selectedId),
                  onAddDatabase:
                    selectedPage?.kind === 'page' ? () => addDatabaseTo(selectedPage) : null,
                  onOpenHistory: () => setIsHistoryOpen(true),
                  onTrash: () => trash.moveToTrash(selectedId),
                  isFavorite: isFavorite(selectedId),
                  onToggleFavorite: () => toggleFavorite(selectedId),
                  editor: pageEditor,
                  pageKey: `${workspaceId}:${selectedId}:${subject}`,
                  title: selectedPage?.title ?? '',
                  exportSource,
                }
              : null
          }
          statusSlotRef={setStatusSlot}
        >
          {hasPage && isPageView ? (
            <PageBreadcrumbs
              ancestors={breadcrumbs.items}
              currentTitle={selectedPage?.title ?? ''}
              currentIcon={selectedPage?.icon ?? null}
              status={breadcrumbs.status}
              errorMessage={breadcrumbs.error}
              onSelectAncestor={openPage}
              database={
                rowPage.isRow
                  ? {
                      title: rowPage.databaseTitle,
                      onOpen: () => {
                        if (rowPage.dataSourceId !== null) openDatabase(rowPage.dataSourceId);
                        else setView('database');
                      },
                    }
                  : null
              }
            />
          ) : null}
          {!isPageView && databasePath.length > 0 ? (
            <PageBreadcrumbs
              ancestors={databasePath}
              currentTitle={openDatabaseTitle ?? 'New database'}
              status="ready"
              errorMessage={null}
              onSelectAncestor={openPage}
            />
          ) : null}
          {!isPageView && databasePath.length === 0 ? (
            <span className="nn-crumb">
              Databases{openDatabaseTitle === undefined ? '' : ` / ${openDatabaseTitle}`}
            </span>
          ) : null}
        </TopBar>
        <div className="nn-stage">
          <div
            className="nn-scroll"
            {...(isCovered ? { inert: true } : {})}
            onDragOverCapture={(event) => {
              if (event.dataTransfer.types.includes('Files')) event.preventDefault();
            }}
            onDropCapture={(event) => {
              const hasFiles =
                event.dataTransfer.types.includes('Files') || event.dataTransfer.files.length > 0;
              if (!hasFiles) return;
              const files = markdownFilesFromTransfer(event.dataTransfer);
              if (files !== null && workspaceId !== null && hasMarkdownFile(files)) {
                event.preventDefault();
                event.stopPropagation();
                openMarkdownImport(files);
                return;
              }
              const target = event.target;
              const editable =
                target instanceof Element &&
                target.closest('.ProseMirror[contenteditable="true"]') !== null;
              if (editable) return;
              event.preventDefault();
              if (files === null || workspaceId === null) return;
              event.stopPropagation();
              openMarkdownImport(files);
            }}
          >
            <PendingContentSaveAlert subject={subject} />
            <KeptTitleAlert subject={subject} workspaceId={workspaceId} />
            <ShellAlerts state={state} isErrorInDialog={workspaceDialog !== null} />
            <LostDatabaseChangeAlert panelKey={panelScope} />
            <UnsentComments
              subject={subject}
              workspaceId={workspaceId}
              shownPageId={panel === null ? null : selectedId}
              pages={state.pages}
              onShow={(pageId) => {
                if (pageId !== selectedId || !isPageView) openPage(pageId);
                showCommentsOn(pageId, null);
              }}
            />
            {hasPage && (isPageView || !rowPage.isRow) ? (
              <MentionEnvironmentContext.Provider value={mentionEnvironment}>
                <PageView
                  store={store}
                  workspaceId={workspaceId}
                  pageId={selectedId}
                  subject={subject}
                  title={selectedPage?.title ?? ''}
                  icon={selectedPage?.icon ?? null}
                  cover={selectedPage?.cover ?? null}
                  onExportSourceChange={setExportSource}
                  isHidden={!isPageView}
                  statusSlot={isPageView ? statusSlot : null}
                  onEditorChange={setPageEditor}
                  focusRequest={
                    commands.titleFocus?.pageId === selectedId ? commands.titleFocus.count : null
                  }
                  comments={comments?.surface}
                  onReadDenied={closePage}
                  onEditDenied={() => {
                    setEditDenials((count) => count + 1);
                    rowPage.denyEdits();
                  }}
                  headSlotRef={rowPage.headSlotRef}
                  isTitleLocked={rowPage.isLocating}
                  onImportMarkdown={() => openMarkdownImport()}
                  databases={placed.inPages.filter((item) => item.parentId === selectedId)}
                  onOpenDatabase={openDatabase}
                />
              </MentionEnvironmentContext.Provider>
            ) : isPageView ? (
              <EmptyMain
                state={state}
                isSidebarVisible={sidebar.isVisible}
                isCreating={commands.isCreating}
                onNewPage={() => commands.create(null)}
                onNewWorkspace={() => setWorkspaceDialog('create')}
                onImportMarkdown={() => openMarkdownImport()}
              />
            ) : null}
            {hasPage ? (
              <SharePopover
                isOpen={isSharing && isPageView}
                triggerRef={shareRef}
                onClose={() => setIsSharing(false)}
              >
                <PageSharingPanel
                  key={`${workspaceId}:${selectedId}:${subject}:${editDenials}`}
                  workspaceId={workspaceId}
                  pageId={selectedId}
                  subject={subject}
                  isOpen={isSharing && isPageView}
                />
              </SharePopover>
            ) : null}
            <MentionEnvironmentContext.Provider value={mentionEnvironment}>
              <DatabaseView
                rootRef={databaseRef}
                isHidden={isPageView}
                panel={workspaceId === null ? null : { scope: panelScope, workspaceId, subject }}
                request={databaseRequest}
                rowHost={rowPage.host}
                pageKey={isPageView ? `page:${selectedId ?? ''}` : 'database'}
              />
            </MentionEnvironmentContext.Provider>
          </div>
          <PageOutline
            editor={isPageView ? pageEditor : null}
            scopeKey={isPageView ? pageScopeKey : null}
          />
          {panel === null ? null : (
            <CommentsPanel
              key={JSON.stringify(panel.scope)}
              comments={panel.comments}
              scope={panel.scope}
              userId={panel.userId}
              activeThreadId={panel.activeThreadId}
              goneThreadIds={panel.goneThreadIds}
              focus={panel.focus}
              onActivate={panel.activate}
              onShowInPage={panel.showInPage}
              onClose={panel.close}
            />
          )}
        </div>
        {/* A row that is open beside its table. It hides itself with the table. */}
        <div ref={rowPage.sideSlotRef} {...(isDrawerOpen ? { inert: true } : {})} />
        <SearchDialog
          isOpen={isSearching}
          workspaceId={workspaceId}
          subject={subject}
          resetKey={state.accessEndings}
          onSelectPage={openPage}
          onClose={() => setIsSearching(false)}
        />
        <SettingsDialog
          isOpen={isSettingsOpen}
          workspaceId={workspaceId}
          subject={subject}
          sessionUser={sessionUser}
          {...(onSignOut === undefined ? {} : { onSignOut })}
          showStubLogin={showStubLogin}
          onSwitchUser={(next) => void store.changeSubject(next)}
          onImported={refreshPages}
          onClose={() => setIsSettingsOpen(false)}
        />
        <PageDialogs state={state} commands={commands} />
        {hasPage ? (
          <PageHistoryDialog
            key={pageScopeKey}
            isOpen={isHistoryOpen && isPageView}
            workspaceId={workspaceId}
            pageId={selectedId}
            subject={subject}
            editor={
              pageEditor !== null && editorScopeOf(pageEditor) === pageScopeKey ? pageEditor : null
            }
            onClose={() => setIsHistoryOpen(false)}
          />
        ) : null}
        {inbox.inbox === null ? null : (
          <InboxDialog
            key={`${workspaceId}:${subject}`}
            inbox={inbox.inbox}
            isOpen={inbox.isOpen}
            onOpenEntry={(entry) => {
              inbox.choose(entry);
              closeDrawer();
              openPage(entry.page.id);
              showCommentsOn(entry.page.id, entry.threadId);
            }}
            onClose={inbox.close}
          />
        )}
        <TrashDialog
          isOpen={isTrashOpen && workspaceId !== null}
          scopeKey={`${workspaceId}:${subject}`}
          load={store.listTrash}
          restore={store.restorePage}
          remove={store.deletePagePermanently}
          onRestored={(page) => openPage(page.id)}
          onClose={() => setIsTrashOpen(false)}
        />
        {isMarkdownImportOpen && workspaceId !== null ? (
          <MarkdownImportPanel
            key={`markdown-import:${workspaceId}:${subject}`}
            workspaceId={workspaceId}
            subject={subject}
            openPage={openPageForImport}
            startRequest={markdownImportStart}
            onImported={refreshPages}
            onClose={closeMarkdownImport}
          />
        ) : null}
      </main>
      <TrashToast flow={trash} />
    </div>
  );
}
