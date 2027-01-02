import { useEffect, useRef, useState } from 'react';
import { restoreLostFocus } from './restore-focus.js';

export interface Action {
  readonly isPending: boolean;
  readonly error: string | null;
  readonly setError: (message: string | null) => void;
  /** Does nothing while an earlier run is pending, so that a double submit sends one request. */
  readonly run: (action: () => Promise<void>) => Promise<void>;
}

/**
 * One change at a time, with its error. A control that is disabled meanwhile loses the focus, so it
 * goes to the first of `focusSelectors` afterwards.
 */
export function useAction(
  describeError: (error: unknown) => string,
  ...focusSelectors: readonly string[]
): Action {
  const [isPending, setIsPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isBusyRef = useRef(false);
  const hasRunRef = useRef(false);

  useEffect(() => {
    if (!isPending && hasRunRef.current) restoreLostFocus(...focusSelectors);
  }, [isPending]);

  const run = async (action: () => Promise<void>): Promise<void> => {
    if (isBusyRef.current) return;
    isBusyRef.current = true;
    hasRunRef.current = true;
    setIsPending(true);
    setError(null);
    try {
      await action();
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      isBusyRef.current = false;
      setIsPending(false);
    }
  };

  return { isPending, error, setError, run };
}
