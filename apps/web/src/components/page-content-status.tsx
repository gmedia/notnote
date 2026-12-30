import type { ReactElement } from 'react';
import type { CollabStatus } from '../collab-client.js';

export type ContentStatus = 'loading' | 'ready' | 'dirty' | 'saving' | 'saved' | 'error';

export interface ReadOnlyState {
  /** Text that the server has not confirmed. The editor still shows it. */
  readonly hasUnsentEdits: boolean;
}

export interface PageContentStatusProps {
  readonly status: ContentStatus;
  /** Null when the page is not collaborative. */
  readonly collabState: CollabStatus | null;
  readonly readOnly: ReadOnlyState | null;
  readonly isOnline: boolean;
  /** False while the text of the page could not be shown. */
  readonly isLoaded: boolean;
  readonly onRetry: () => void;
}

export const OFFLINE_LABEL = 'Offline - changes are kept in this tab';

const COLLAB_LABELS: Readonly<Record<CollabStatus, string>> = {
  connecting: 'Connecting...',
  open: 'Live sync',
  closed: 'Sync offline',
  error: 'Sync offline',
};

/** One short text about what has happened to the edits of the user. */
export function contentStatusLabel({
  status,
  readOnly,
  isOnline,
  isLoaded,
}: Pick<PageContentStatusProps, 'status' | 'readOnly' | 'isOnline' | 'isLoaded'>): string {
  if (status === 'loading') return 'Loading...';
  if (readOnly !== null) return readOnly.hasUnsentEdits ? 'Not saved' : 'Read only';
  if (status === 'ready' || status === 'saved') return 'Saved';
  if (!isLoaded && status === 'error') return "Couldn't load";
  if (!isOnline) return OFFLINE_LABEL;
  return status === 'error' ? "Couldn't save" : 'Saving...';
}

export function PageContentStatus(props: PageContentStatusProps): ReactElement {
  const { status, collabState, readOnly, isOnline, isLoaded } = props;
  const canRetry = status === 'error' && isLoaded && isOnline && readOnly === null;
  return (
    <div className="nn-save-status">
      <div data-testid="content-status" role="status" data-state={status}>
        {contentStatusLabel(props)}
      </div>
      {canRetry ? (
        <button type="button" className="nn-status-retry" onClick={props.onRetry}>
          Retry
        </button>
      ) : null}
      {collabState !== null ? (
        <div
          data-testid="collab-status"
          role="status"
          data-state={collabState}
          title={COLLAB_LABELS[collabState]}
        >
          <span className="nn-visually-hidden">{COLLAB_LABELS[collabState]}</span>
        </div>
      ) : null}
    </div>
  );
}

export function ReadOnlyNotice({ readOnly }: { readonly readOnly: ReadOnlyState }): ReactElement {
  return (
    <div data-testid="content-read-only" role="alert">
      You can read this page, but you cannot edit it.
      {readOnly.hasUnsentEdits
        ? ' Your last changes may not have been saved. Copy them before you leave this page.'
        : ''}
    </div>
  );
}
