import { useEffect, useState } from 'react';
import { createDatabaseClient } from './database-client.js';
import { locateRow } from './open-row-model.js';
import type { LocatedRow, RowHost } from './open-row-model.js';
import type { ShellStore } from './shell-store.js';
import type { ShellState } from './shell-state.js';
import type { DatabaseNav } from './use-database-nav.js';

export interface RowPageOptions {
  readonly state: ShellState;
  readonly store: ShellStore;
  /** Names the database panel. A row that was found for another one is not used. */
  readonly scope: string;
  readonly databases: DatabaseNav;
  readonly isPageView: boolean;
  readonly onShowPage: (pageId: string) => void;
  readonly onAccessEnded: (pageId: string) => void;
}

/** Connects the open page with the database panel when that page is a row of a database. */
export function useRowPage(options: RowPageOptions) {
  const { state, store, scope, databases, isPageView } = options;
  const { selectedWorkspaceId: workspaceId, selectedId, subject } = state;
  const page = state.pages.find(({ id }) => id === selectedId);
  const isRow = page?.kind === 'database_row';
  const [found, setFound] = useState<(LocatedRow & { readonly scope: string }) | null>(null);
  const [notFoundKey, setNotFoundKey] = useState<string | null>(null);
  const [readOnlyId, setReadOnlyId] = useState<string | null>(null);
  const [headSlot, setHeadSlot] = useState<HTMLDivElement | null>(null);
  const [sideSlot, setSideSlot] = useState<HTMLDivElement | null>(null);
  const located = found?.scope === scope && found.row.pageId === selectedId ? found : null;
  const database = databases.choices.find((item) => item.dataSourceId === located?.dataSourceId);
  const title = page?.title ?? '';
  const searchKey = JSON.stringify([scope, selectedId, title]);
  const isMissing = isRow && isPageView && located === null;

  useEffect(() => setReadOnlyId(null), [selectedId, scope, isPageView]);

  useEffect(() => {
    if (!isMissing || workspaceId === null || selectedId === null) return;
    let isCurrent = true;
    const client = createDatabaseClient({ workspaceId, subject });
    const search = async (): Promise<void> => {
      const row = await locateRow(client, { id: selectedId, title }, () => isCurrent);
      if (!isCurrent) return;
      if (row !== null) return setFound({ ...row, scope });
      // The table may have changed the title since the page list was read.
      await store.refreshPages({ workspaceId, subject });
      if (isCurrent) setNotFoundKey(searchKey);
    };
    search().catch(() => {
      // The page still works without its columns, and its breadcrumb leads to all databases.
      if (isCurrent) setNotFoundKey(searchKey);
    });
    return () => void (isCurrent = false);
  }, [isMissing, searchKey]);

  const hasPage = (pageId: string): boolean =>
    store.getState().pages.some((item) => item.id === pageId);

  const host: RowHost = {
    sideSlot: isPageView ? null : sideSlot,
    page:
      isPageView && located !== null && database !== undefined
        ? { ...located, slot: headSlot, isReadOnly: readOnlyId === selectedId }
        : null,
    onOpenPage: async (row, isWanted) => {
      const { pageId } = row.row;
      if (workspaceId === null) return false;
      // A row that was added after the page list was read is not in it.
      if (!hasPage(pageId)) await store.refreshPages({ workspaceId, subject });
      if (!isWanted() || !hasPage(pageId)) return false;
      setFound({ ...row, scope });
      options.onShowPage(pageId);
      return true;
    },
    onAccessEnded: options.onAccessEnded,
    onTitle: (pageId, saved) => {
      const known = store.getState().pages.find(({ id }) => id === pageId);
      if (workspaceId === null || known === undefined || known.title === saved) return;
      void store.refreshPages({ workspaceId, subject });
    },
  };

  return {
    host,
    isRow,
    /** Null until the row and its database are known. */
    dataSourceId: database?.dataSourceId ?? null,
    databaseTitle: database?.title ?? 'Databases',
    headSlotRef: host.page === null ? null : setHeadSlot,
    sideSlotRef: setSideSlot,
    /** The title field makes room for the row soon, so nothing may be typed in it. */
    isLocating: isMissing && notFoundKey !== searchKey,
    denyEdits: () => setReadOnlyId(selectedId),
  };
}
