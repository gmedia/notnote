import { useEffect, useRef, useState } from 'react';
import { formatRequestError, isAccessDenied } from './api.js';

interface ListState<T> {
  readonly status: 'loading' | 'ready' | 'error';
  /** `null` before the first answer and after a refusal. Kept while the list loads again. */
  readonly items: readonly T[] | null;
  readonly error: string | null;
}

export interface LoadedList<T> extends ListState<T> {
  /** Never rejects. Only the newest answer counts. */
  readonly reload: () => Promise<void>;
  /** For a change that is stored already, so that it shows even if loading again fails. */
  readonly patch: (change: (items: readonly T[]) => readonly T[]) => void;
  /** Drops answers that are still on their way, and the items if the error is a refusal. */
  readonly fail: (error: unknown) => void;
}

/**
 * Loads a list whenever its surface opens. It belongs to one workspace, page and user: the component
 * needs a key of these, so that an answer for the old ones never reaches the new ones.
 */
export function useLoadedList<T>(
  isOpen: boolean,
  fetchItems: () => Promise<readonly T[]>,
): LoadedList<T> {
  const [state, setState] = useState<ListState<T>>({ status: 'loading', items: null, error: null });
  const requestRef = useRef(0);
  const isMountedRef = useRef(false);

  const fail = (error: unknown): void => {
    requestRef.current += 1;
    setState((current) => ({
      status: 'error',
      items: isAccessDenied(error) ? null : current.items,
      error: formatRequestError(error),
    }));
  };

  const reload = async (): Promise<void> => {
    if (!isMountedRef.current) return;
    requestRef.current += 1;
    const request = requestRef.current;
    setState((current) => ({ ...current, status: 'loading', error: null }));
    try {
      const items = await fetchItems();
      if (request === requestRef.current) setState({ status: 'ready', items, error: null });
    } catch (error) {
      if (request === requestRef.current) fail(error);
    }
  };

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      requestRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (isOpen) void reload();
  }, [isOpen]);

  return {
    ...state,
    reload,
    patch: (change) =>
      setState((current) => ({
        ...current,
        items: current.items === null ? null : change(current.items),
      })),
    fail,
  };
}
