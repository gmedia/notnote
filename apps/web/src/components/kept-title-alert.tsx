import { useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import { titleDrafts } from '../title-drafts.js';
import { pageDisplayTitle } from '../tree-model.js';

export interface KeptTitleAlertProps {
  readonly subject: string;
  readonly workspaceId: string | null;
}

/** Unsaved titles of pages that are not in this page list, for example pages in the trash. */
export function KeptTitleAlert({ subject, workspaceId }: KeptTitleAlertProps): ReactElement {
  const kept = useSyncExternalStore(
    titleDrafts.subscribe,
    titleDrafts.getKept,
    titleDrafts.getKept,
  );
  return (
    <>
      {kept
        .filter((title) => title.subject === subject && title.workspaceId === workspaceId)
        .map(({ key, text }) => (
          <div key={key} role="alert" data-testid="title-kept">
            <p>
              The title “{pageDisplayTitle(text)}” is not saved. Its page is in the trash or closed
              to you. The title is kept in this tab and can be saved once the page is back.
            </p>
            <button type="button" className="nn-button" onClick={() => titleDrafts.discard(key)}>
              Discard title
            </button>
          </div>
        ))}
    </>
  );
}
