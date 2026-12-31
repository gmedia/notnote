import { useSyncExternalStore } from 'react';
import type { ReactElement, RefObject } from 'react';
import type { PageComments } from '../../comments/page-comments.js';
import { Icon } from '../icons.js';

export interface CommentsButtonProps {
  readonly comments: PageComments;
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
  readonly isOpen: boolean;
  readonly onToggle: () => void;
}

/** Opens the comments of the page and shows how many threads are open. */
export function CommentsButton(props: CommentsButtonProps): ReactElement {
  const { comments } = props;
  const state = useSyncExternalStore(comments.subscribe, comments.getState, comments.getState);
  const open = state.threads?.filter((thread) => thread.resolvedAt === null).length ?? 0;
  const label = open === 0 ? 'Comments' : `Comments, ${open} open`;
  return (
    <button
      ref={props.buttonRef}
      type="button"
      className="nn-icon-button nn-comments-trigger"
      aria-label={label}
      title={label}
      aria-expanded={props.isOpen}
      aria-controls={props.isOpen ? 'nn-comments' : undefined}
      onClick={props.onToggle}
    >
      <Icon name="comment" />
      {open === 0 ? null : (
        <span className="nn-count" aria-hidden="true">
          {open > 99 ? '99+' : open}
        </span>
      )}
    </button>
  );
}
