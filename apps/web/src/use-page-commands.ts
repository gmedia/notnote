import { useState } from 'react';
import { restoreLostFocus } from './restore-focus.js';
import type { ShellStore } from './shell-store.js';

export interface FocusRequest {
  readonly pageId: string;
  readonly count: number;
}

export interface PageCommands {
  readonly movingId: string | null;
  readonly isCreating: boolean;
  /** Asks the title field of a page to take the focus. */
  readonly titleFocus: FocusRequest | null;
  readonly create: (parentId: string | null) => void;
  readonly rename: (pageId: string) => void;
  readonly askMove: (pageId: string) => void;
  readonly move: (pageId: string, parentId: string | null) => void;
  readonly closeDialogs: () => void;
}

export function usePageCommands(store: ShellStore, showPage: () => void): PageCommands {
  const [movingId, setMovingId] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [titleFocus, setTitleFocus] = useState<FocusRequest | null>(null);

  const focusTitle = (pageId: string): void => {
    setTitleFocus((previous) => ({ pageId, count: (previous?.count ?? 0) + 1 }));
    showPage();
  };

  return {
    movingId,
    isCreating,
    titleFocus,
    create: (parentId) => {
      setIsCreating(true);
      void store.createPage({ title: '', parentId }).then((pageId) => {
        setIsCreating(false);
        // `null` means that the user went on to something else, which must keep the focus.
        if (pageId !== null) focusTitle(pageId);
      });
    },
    rename: (pageId) => {
      store.send({ type: 'node/selected', pageId });
      focusTitle(pageId);
    },
    askMove: setMovingId,
    move: (pageId, parentId) => {
      void store.movePage(pageId, parentId).then(() => restoreLostFocus(`#treeitem-${pageId}`));
    },
    closeDialogs: () => setMovingId(null),
  };
}
