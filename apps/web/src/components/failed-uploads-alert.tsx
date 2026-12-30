import { useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import type { FileUploads } from '../file-uploads.js';
import { fileUploads } from '../page-uploads.js';

interface FailedUploadsAlertProps {
  /** The current user. Uploads of other users wait until they return. */
  readonly subject: string;
  readonly uploads?: FileUploads;
}

/** Uploads that failed after the user had left their page, where a block would show the failure. */
export function FailedUploadsAlert({
  subject,
  uploads = fileUploads,
}: FailedUploadsAlertProps): ReactElement | null {
  const all = useSyncExternalStore(uploads.subscribe, uploads.getFailed, uploads.getFailed);
  const failed = all.filter(({ target }) => target.subject === subject);
  if (failed.length === 0) return null;
  return (
    <div role="alert" className="nn-alert" data-testid="failed-uploads-alert">
      {failed.map(({ id, name, message, canRetry, mayBeInPage }) => (
        <p key={id}>
          {`“${name}” ${mayBeInPage ? 'may be missing from' : 'was not added to'} the page that you left. ${message} `}
          {canRetry ? (
            <button type="button" onClick={() => uploads.retry(id)}>
              Try again
            </button>
          ) : null}
          <button type="button" onClick={() => uploads.cancel(id)}>
            Discard
          </button>
        </p>
      ))}
    </div>
  );
}
