import { useEffect, useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import { contentSaveOutbox } from '../content-save-outbox.js';
import type { ContentSaveOutbox } from '../content-save-outbox.js';
import { contentUnloadGuard } from '../unload-guard.js';

interface PendingContentSaveAlertProps {
  readonly outbox?: ContentSaveOutbox;
}

export function PendingContentSaveAlert({
  outbox = contentSaveOutbox,
}: PendingContentSaveAlertProps): ReactElement | null {
  const failed = useSyncExternalStore(outbox.subscribe, outbox.getFailed, outbox.getFailed);

  useEffect(() => contentUnloadGuard.watchOutbox(outbox), [outbox]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onOnline = (): void => {
      void outbox.retryAllowed();
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [outbox]);

  if (failed.length === 0) return null;
  const first = failed[0];
  return (
    <div role="alert" data-testid="pending-content-save-alert" data-state="pending-save-error">
      <p>
        {failed.length === 1
          ? 'A content save could not be confirmed. Your changes are kept in memory for retry.'
          : `${failed.length} content saves could not be confirmed. Your changes are kept in memory for retry.`}
        {first !== undefined ? ` Last error: ${first.message}` : ''}
      </p>
      <button type="button" onClick={() => void outbox.retryAll()}>
        Retry content saves
      </button>
    </div>
  );
}
