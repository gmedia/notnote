import type { ReactElement } from 'react';
import type { CollabStatus } from '../collab-client.js';

export type ContentStatus = 'loading' | 'ready' | 'dirty' | 'saving' | 'saved' | 'error';

export interface ReadOnlyState {
  /** Text that the server has not confirmed. The editor still shows it. */
  readonly hasUnsentEdits: boolean;
}

interface PageContentStatusProps {
  readonly status: ContentStatus;
  /** Null when the page is not collaborative. */
  readonly collabState: CollabStatus | null;
  readonly readOnly: ReadOnlyState | null;
}

const CONTENT_LABELS: Readonly<Record<ContentStatus, string>> = {
  loading: 'Loading content...',
  ready: 'Ready',
  dirty: 'Unsaved changes',
  saving: 'Saving...',
  saved: 'Saved',
  error: 'Error',
};

const COLLAB_LABELS: Readonly<Record<CollabStatus, string>> = {
  connecting: 'Connecting...',
  open: 'Live sync',
  closed: 'Sync offline',
  error: 'Sync offline',
};

export function PageContentStatus({
  status,
  collabState,
  readOnly,
}: PageContentStatusProps): ReactElement {
  return (
    <>
      <div data-testid="content-status" role="status" data-state={status}>
        {CONTENT_LABELS[status]}
      </div>
      {collabState !== null ? (
        <div data-testid="collab-status" role="status" data-state={collabState}>
          {COLLAB_LABELS[collabState]}
        </div>
      ) : null}
      {readOnly !== null ? (
        <div data-testid="content-read-only" role="alert">
          You can read this page, but you cannot edit it.
          {readOnly.hasUnsentEdits
            ? ' Your last changes may not have been saved. Copy them before you leave this page.'
            : ''}
        </div>
      ) : null}
    </>
  );
}
