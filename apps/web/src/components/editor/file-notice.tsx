import { useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import type { PageFileAccess } from '../../page-file-access.js';

/** Says what happened to files that have no block in the page. */
export function FileNotice({ files }: { readonly files: PageFileAccess }): ReactElement | null {
  const text = useSyncExternalStore(files.subscribe, files.getNotice, files.getNotice);
  if (text === '') return null;
  return (
    <div role="alert" className="nn-notice nn-file-notice" data-testid="file-notice">
      <span>{text}</span>
      <button type="button" onClick={() => files.notify('')}>
        Dismiss
      </button>
    </div>
  );
}
