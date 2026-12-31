import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { isKeyboardUser } from './input-modality.js';
import { restoreLostFocus } from './restore-focus.js';
import type { ShellState } from './shell-state.js';
import type { ShellStore } from './shell-store.js';
import { pageDisplayTitle } from './tree-model.js';

export interface TrashNotice {
  /** A new number for every message, so that its time starts again. */
  readonly key: number;
  readonly scopeKey: string;
  readonly pageId: string;
  readonly title: string;
  /** The open page that went along, to open it again after an undo. */
  readonly reselectId: string | null;
  readonly error: string | null;
  readonly focusUndo: boolean;
}

export interface TrashFlow {
  /** `null` without a message for the workspace and user on screen. */
  readonly notice: TrashNotice | null;
  readonly moveToTrash: (pageId: string) => void;
  readonly undo: () => void;
  readonly dismiss: () => void;
  /** The time is up. Unlike `dismiss`, this leaves the focus wherever the user has put it. */
  readonly expire: () => void;
}

export interface TrashFlowOptions {
  readonly openPage: (pageId: string) => void;
  readonly closeDrawer: () => void;
  /** An undo that would change who can see the page goes through the dialog, which says so. */
  readonly openTrashDialog: () => void;
}

/** Where the focus goes when what had it is gone: the sidebar, or else the button that opens it. */
const SAFE_PLACES = ['[data-testid="new-page"]', '[aria-label="Open sidebar"]'] as const;

const scopeKeyOf = (state: ShellState): string => `${state.selectedWorkspaceId}:${state.subject}`;

export function useTrash(
  store: ShellStore,
  state: ShellState,
  options: TrashFlowOptions,
): TrashFlow {
  const [notice, setNotice] = useState<TrashNotice | null>(null);
  const countRef = useRef(0);
  /** Pages whose undo is running. */
  const undoingRef = useRef(new Set<string>());

  const isStill = (scopeKey: string): boolean => scopeKeyOf(store.getState()) === scopeKey;

  const moveToTrash = (pageId: string): void => {
    const before = store.getState();
    const scopeKey = scopeKeyOf(before);
    const title = before.pages.find((page) => page.id === pageId)?.title ?? '';
    const openId = before.selectedId;
    void store.trashPage(pageId).then((isTrashed) => {
      if (!isStill(scopeKey)) return;
      if (!isTrashed) {
        // The reason shows in the main area, which the drawer would cover.
        options.closeDrawer();
        restoreLostFocus(`#treeitem-${pageId}`, ...SAFE_PLACES);
        return;
      }
      const wasClosed =
        openId !== null && !store.getState().pages.some((page) => page.id === openId);
      countRef.current += 1;
      const focusUndo = isKeyboardUser();
      setNotice({
        key: countRef.current,
        scopeKey,
        pageId,
        title: pageDisplayTitle(title),
        reselectId: wasClosed ? openId : null,
        error: null,
        focusUndo,
      });
      if (!focusUndo) restoreLostFocus(...SAFE_PLACES);
    });
  };

  const restore = async (current: TrashNotice): Promise<void> => {
    // Another page may have been trashed meanwhile. Its message, with its own undo, stays.
    const clear = (): void => setNotice((now) => (now?.pageId === current.pageId ? null : now));
    const outcome = await store.restorePage(current.pageId, { onlyInPlace: true });
    if (!isStill(current.scopeKey)) return;
    if (!outcome.ok) {
      if (outcome.movesToRoot === true) {
        clear();
        options.openTrashDialog();
      } else if (countRef.current === current.key) {
        countRef.current += 1;
        const { message: error } = outcome;
        setNotice({ ...current, key: countRef.current, error, focusUndo: false });
      } else {
        const { selectedWorkspaceId, subject } = store.getState();
        if (selectedWorkspaceId === null) return;
        const message = `“${current.title}”: ${outcome.message}`;
        store.send({ type: 'action/failed', workspaceId: selectedWorkspaceId, subject, message });
      }
      return;
    }
    // The button with the focus has to be gone before the focus can be moved.
    flushSync(clear);
    if (current.reselectId !== null) options.openPage(current.reselectId);
    restoreLostFocus(`#treeitem-${current.pageId}`, ...SAFE_PLACES);
  };

  const visible = notice !== null && notice.scopeKey === scopeKeyOf(state) ? notice : null;

  return {
    notice: visible,
    moveToTrash,
    undo: () => {
      if (visible === null || undoingRef.current.has(visible.pageId)) return;
      const { pageId } = visible;
      undoingRef.current.add(pageId);
      void restore(visible).finally(() => undoingRef.current.delete(pageId));
    },
    dismiss: () => {
      setNotice(null);
      restoreLostFocus(...SAFE_PLACES);
    },
    expire: () => setNotice(null),
  };
}
