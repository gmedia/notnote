import { useEffect, useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import { contentSaveOutbox } from '../content-save-outbox.js';
import type { ContentSaveOutbox } from '../content-save-outbox.js';
import { contentUnloadGuard } from '../unload-guard.js';

interface PendingContentSaveAlertProps {
  /** The current user. Saves of other users stay in the outbox until they return. */
  readonly subject: string;
  readonly outbox?: ContentSaveOutbox;
}

export function PendingContentSaveAlert({
  subject,
  outbox = contentSaveOutbox,
}: PendingContentSaveAlertProps): ReactElement | null {
  const allFailed = useSyncExternalStore(outbox.subscribe, outbox.getFailed, outbox.getFailed);
  const failed = allFailed.filter((failure) => failure.subject === subject);

  useEffect(() => contentUnloadGuard.watchOutbox(outbox), [outbox]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onOnline = (): void => {
      void outbox.retryAllowed(subject);
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [outbox, subject]);

  if (failed.length === 0) return null;
  const first = failed[0];
  return (
    <div role="alert" data-testid="pending-content-save-alert" data-state="pending-save-error">
      <p>
        {failed.length === 1
          ? 'A content save could not be confirmed. Your changes are kept in memory.'
          : `${failed.length} content saves could not be confirmed. Your changes are kept in memory.`}
        {first !== undefined ? ` Last error: ${first.message}` : ''}
      </p>
      {failed.some(({ tooLarge }) => !tooLarge) ? (
        <button type="button" onClick={() => void outbox.retryAll(subject)}>
          Retry content saves
        </button>
      ) : null}
    </div>
  );
}
