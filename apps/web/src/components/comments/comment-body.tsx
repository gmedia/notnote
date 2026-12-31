import type { ReactElement } from 'react';
import { UNKNOWN_NAME } from '../../comments/mention-text.js';
import type { Comment } from '../../comments/types.js';
import { formatWhen } from '../../comments/when.js';

/** The text of a comment. It is only ever shown as text, never as HTML. */
export function CommentParts({ comment }: { readonly comment: Comment }): ReactElement {
  return (
    <p className="nn-comment-text">
      {comment.parts.map((part, index) =>
        part.type === 'text' ? (
          <span key={index}>{part.text}</span>
        ) : (
          <span key={index} className="nn-comment-mention">
            @{part.displayName ?? UNKNOWN_NAME}
          </span>
        ),
      )}
    </p>
  );
}

export function authorName(comment: Comment): string {
  return comment.author?.displayName ?? UNKNOWN_NAME;
}

export function Avatar({ name }: { readonly name: string }): ReactElement {
  return (
    <span className="nn-avatar" aria-hidden="true">
      {[...name.trim()][0]?.toUpperCase() ?? '?'}
    </span>
  );
}

export function When({ iso }: { readonly iso: string }): ReactElement {
  return (
    <time dateTime={iso} title={new Date(iso).toLocaleString()}>
      {formatWhen(iso)}
    </time>
  );
}
