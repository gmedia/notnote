import { useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import {
  commentDrafts,
  draftKey,
  hasDraftUnderOtherFilter,
  strandedDrafts,
} from '../../comments/drafts.js';
import type { DraftScope, ThreadFilter } from '../../comments/drafts.js';
import type { CommentThread } from '../../comments/types.js';
import { restoreLostFocus } from '../../restore-focus.js';

export interface StrandedCommentsProps {
  readonly scope: DraftScope;
  readonly threads: readonly CommentThread[];
  readonly canWrite: boolean;
  readonly filter: ThreadFilter;
  readonly onFilter: (filter: ThreadFilter) => void;
}

/**
 * Reports typed text that is not on screen: under the other filter, or without a field any more.
 * The latter is shown, so that it can be copied or given up.
 */
export function StrandedComments(props: StrandedCommentsProps): ReactElement {
  const { scope } = props;
  const all = useSyncExternalStore(
    commentDrafts.subscribe,
    commentDrafts.getAll,
    commentDrafts.getAll,
  );
  const own = all.filter(
    ({ scope: other }) =>
      other.subject === scope.subject &&
      other.workspaceId === scope.workspaceId &&
      other.pageId === scope.pageId,
  );
  const other = props.filter === 'open' ? 'resolved' : 'open';
  return (
    <>
      {hasDraftUnderOtherFilter(own, props.threads, props.canWrite, props.filter) ? (
        <div className="nn-stranded" data-testid="filtered-draft" role="status">
          <p>Text that is not sent is under {other === 'open' ? 'Open' : 'Resolved'}.</p>
          <button
            type="button"
            className="nn-button"
            onClick={() => {
              props.onFilter(other);
              restoreLostFocus('[data-comments-heading]');
            }}
          >
            Show it
          </button>
        </div>
      ) : null}
      {strandedDrafts(own, props.threads, props.canWrite).map(({ draft, reason }) => {
        const key = draftKey(draft.scope, draft.target);
        return (
          <div key={key} className="nn-stranded" data-testid="stranded-comment" role="status">
            <p>Not sent. {reason} Your text is kept here:</p>
            <p className="nn-comment-text">{draft.value.text}</p>
            <button type="button" className="nn-button" onClick={() => commentDrafts.discard(key)}>
              Discard text
            </button>
          </div>
        );
      })}
    </>
  );
}
