import { useEffect, useState } from 'react';
import { createBreadcrumbsClient } from './breadcrumbs-client.js';
import type { BreadcrumbItem } from './breadcrumbs-client.js';
import type { ShellState } from './shell-state.js';

export interface BreadcrumbsState {
  readonly key: string;
  readonly status: 'loading' | 'ready' | 'error';
  readonly items: readonly BreadcrumbItem[];
  readonly error: string | null;
}

export function useBreadcrumbs(state: ShellState): BreadcrumbsState {
  const workspaceId = state.selectedWorkspaceId;
  const pageId = state.selectedId;
  const subject = state.subject;
  const parentId = state.pages.find((page) => page.id === pageId)?.parentId ?? '';
  const scopeKey =
    workspaceId !== null && pageId !== null
      ? `${workspaceId}:${pageId}:${subject}:${parentId}`
      : null;
  const [loaded, setLoaded] = useState<BreadcrumbsState | null>(null);

  useEffect(() => {
    if (workspaceId === null || pageId === null || scopeKey === null) return;
    let cancelled = false;
    const client = createBreadcrumbsClient({ workspaceId, subject });
    void client.listBreadcrumbs(pageId).then(
      (items) => {
        if (cancelled) return;
        setLoaded({ key: scopeKey, status: 'ready', items, error: null });
      },
      (error: unknown) => {
        if (cancelled) return;
        setLoaded({
          key: scopeKey,
          status: 'error',
          items: [],
          error: error instanceof Error && error.message !== '' ? error.message : 'Request failed',
        });
      },
    );
    return () => {
      cancelled = true;
      setLoaded(null);
    };
  }, [workspaceId, pageId, subject, scopeKey]);

  if (scopeKey !== null && loaded !== null && loaded.key === scopeKey) {
    // The tree may know a newer title and icon of an ancestor than this answer.
    const items = loaded.items.map((item) => {
      const page = state.pages.find((candidate) => candidate.id === item.id);
      return page === undefined ? item : { ...item, title: page.title, icon: page.icon ?? null };
    });
    return { ...loaded, items };
  }
  return { key: scopeKey ?? '', status: 'loading', items: [], error: null };
}
